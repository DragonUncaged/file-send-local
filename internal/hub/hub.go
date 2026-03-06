// Package hub is the device-discovery state: which devices are connected,
// grouped into rooms by network, and the relay that lets two devices in one
// room exchange the WebRTC handshake. It holds no files and nothing outlives
// a connection; the transfer itself goes directly between the browsers.
package hub

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/netip"
	"strings"
	"sync"
	"unicode"
)

const (
	// outboxSize is how many messages may wait for one device. A device that
	// falls further behind is disconnected rather than left with a stale
	// view of the room; it reconnects and gets a fresh one. It is well above
	// the burst one device may send (messageBurst in httpapi), so a device
	// spending its whole allowance at once cannot push another one out.
	outboxSize = 256
	maxNameLen = 40
)

var ErrRoomFull = errors.New("room is full")

// Peer is what devices in a room learn about each other.
type Peer struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Kind string `json:"kind"`
}

// Client is one connected device.
type Client struct {
	peer Peer
	room string
	send chan []byte
}

// Outbox yields the messages to write to the device. It is closed when the
// device leaves or is dropped for falling behind.
func (c *Client) Outbox() <-chan []byte { return c.send }

func (c *Client) ID() string { return c.peer.ID }

type Hub struct {
	maxRoomPeers int
	iceServers   []string

	mu    sync.Mutex
	rooms map[string]map[string]*Client
}

func New(maxRoomPeers int, iceServers []string) *Hub {
	if iceServers == nil {
		iceServers = []string{}
	}
	return &Hub{
		maxRoomPeers: maxRoomPeers,
		iceServers:   iceServers,
		rooms:        map[string]map[string]*Client{},
	}
}

// RoomKey names the room for a client address. Devices behind one public
// IPv4 address, or in one IPv6 /64, share a network. Loopback and private
// addresses reach the server without crossing the internet, so they are on
// the server's own network and share the "local" room.
func RoomKey(ip netip.Addr) string {
	ip = ip.Unmap().WithZone("")
	switch {
	case !ip.IsValid(), ip.IsLoopback(), ip.IsPrivate(), ip.IsLinkLocalUnicast():
		return "local"
	case ip.Is4():
		return ip.String()
	}
	prefix, _ := ip.Prefix(64)
	return prefix.String()
}

// Join adds a device to a room, tells it who is there and tells the others
// about it.
func (h *Hub) Join(room, name, kind string) (*Client, error) {
	c := &Client{
		peer: Peer{ID: newID(), Name: cleanName(name), Kind: cleanKind(kind)},
		room: room,
		send: make(chan []byte, outboxSize),
	}

	h.mu.Lock()
	defer h.mu.Unlock()

	members := h.rooms[room]
	if len(members) >= h.maxRoomPeers {
		return nil, ErrRoomFull
	}
	if members == nil {
		members = map[string]*Client{}
		h.rooms[room] = members
	}

	// Announce first: that can drop a member that fell behind, and the
	// newcomer must not be told about a device that is already gone.
	members[c.peer.ID] = c
	h.broadcast(members, c, message{Type: "join", Peer: &c.peer})

	peers := make([]Peer, 0, len(members)-1)
	for _, m := range members {
		if m != c {
			peers = append(peers, m.peer)
		}
	}
	h.deliver(c, message{Type: "hello", Self: &c.peer, Peers: &peers, Network: room, ICEServers: &h.iceServers})
	return c, nil
}

// Leave removes a device and tells the rest of its room. It is safe to call
// for a device the hub already dropped.
func (h *Hub) Leave(c *Client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.remove(c)
}

// Rename changes a device's display name and tells the rest of its room.
func (h *Hub) Rename(c *Client, name string) {
	h.mu.Lock()
	defer h.mu.Unlock()

	members := h.rooms[c.room]
	if members[c.peer.ID] != c {
		return
	}
	name = cleanName(name)
	if name == c.peer.Name {
		return // nothing changed, so there is nothing to tell the room
	}
	c.peer.Name = name
	peer := c.peer
	h.broadcast(members, c, message{Type: "update", Peer: &peer})
}

// Signal relays handshake data to another device in the sender's room and
// reports whether that device was there. Rooms are the privacy boundary: a
// device can never reach one outside its own.
func (h *Hub) Signal(from *Client, to string, data json.RawMessage) bool {
	h.mu.Lock()
	defer h.mu.Unlock()

	members := h.rooms[from.room]
	target := members[to]
	if members[from.peer.ID] != from || target == nil || target == from {
		return false
	}
	h.deliver(target, message{Type: "signal", From: from.peer.ID, Data: data})
	return true
}

// message is every server-to-device message; unused fields are omitted.
type message struct {
	Type       string          `json:"type"`
	Self       *Peer           `json:"self,omitempty"`
	Peers      *[]Peer         `json:"peers,omitempty"`
	Network    string          `json:"network,omitempty"`
	ICEServers *[]string       `json:"iceServers,omitempty"`
	Peer       *Peer           `json:"peer,omitempty"`
	ID         string          `json:"id,omitempty"`
	From       string          `json:"from,omitempty"`
	Data       json.RawMessage `json:"data,omitempty"`
}

// The helpers below require h.mu.

func (h *Hub) broadcast(members map[string]*Client, except *Client, msg message) {
	for _, m := range members {
		if m != except {
			h.deliver(m, msg)
		}
	}
}

// deliver queues a message without blocking: one stalled connection must not
// hold up the room, so a device whose outbox is full is dropped.
func (h *Hub) deliver(c *Client, msg message) {
	data, err := json.Marshal(msg)
	if err != nil {
		return // only possible for relayed data that is not valid JSON
	}
	select {
	case c.send <- data:
	default:
		h.remove(c)
	}
}

func (h *Hub) remove(c *Client) {
	members := h.rooms[c.room]
	if members[c.peer.ID] != c {
		return
	}
	delete(members, c.peer.ID)
	close(c.send)
	if len(members) == 0 {
		delete(h.rooms, c.room)
		return
	}
	h.broadcast(members, nil, message{Type: "leave", ID: c.peer.ID})
}

func newID() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		panic(err) // the system's random source is gone; nothing sensible left to do
	}
	return hex.EncodeToString(b)
}

// cleanName makes a device-chosen name safe to show to others: printable,
// single-spaced and short.
func cleanName(name string) string {
	name = strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return ' '
		}
		if !unicode.IsPrint(r) {
			return -1
		}
		return r
	}, name)
	name = strings.Join(strings.Fields(name), " ")
	if runes := []rune(name); len(runes) > maxNameLen {
		name = strings.TrimSpace(string(runes[:maxNameLen]))
	}
	if name == "" {
		return "Unnamed device"
	}
	return name
}

func cleanKind(kind string) string {
	switch kind {
	case "phone", "tablet":
		return kind
	}
	return "desktop"
}
