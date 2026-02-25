package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/coder/websocket"
	"golang.org/x/time/rate"

	"file-send-local/internal/hub"
)

const (
	// maxMessageBytes bounds one handshake message. A WebRTC offer for a
	// single data channel is a few kilobytes.
	maxMessageBytes = 64 << 10
	// pingInterval keeps the connection busy enough that reverse proxies
	// with an idle timeout leave it open, and finds devices that vanished.
	pingInterval = 25 * time.Second
	writeWait    = 10 * time.Second
	// A handshake is one offer, one answer and a burst of ICE candidates
	// each way; this is far above that and far below a flood.
	messagesPerSecond = 30
	messageBurst      = 120
)

// clientMessage is every device-to-server message.
type clientMessage struct {
	Type string          `json:"type"`
	To   string          `json:"to"`
	Name string          `json:"name"`
	Data json.RawMessage `json:"data"`
}

// handleWS connects one device: it joins the room of its network, hears who
// else is there, and can pass handshake messages to them.
func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	// Accept refuses pages from other sites: they could otherwise connect
	// from a visitor's browser and list the devices on that visitor's
	// network. Behind a proxy that rewrites Host, the original is honoured.
	opts := &websocket.AcceptOptions{}
	if host := s.forwardedHost(r); host != "" {
		opts.OriginPatterns = []string{host}
	}
	conn, err := websocket.Accept(w, r, opts)
	if err != nil {
		return // Accept has already answered
	}
	defer conn.CloseNow()
	conn.SetReadLimit(maxMessageBytes)

	query := r.URL.Query()
	client, err := s.hub.Join(hub.RoomKey(s.clientIP(r)), query.Get("name"), query.Get("kind"))
	if err != nil {
		conn.Close(websocket.StatusTryAgainLater, "too many devices on this network")
		return
	}
	defer s.hub.Leave(client)

	// The request context ends with the upgrade, so the connection gets its
	// own; either loop ending cancels it and stops the other.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go writeLoop(ctx, cancel, conn, client)
	s.readLoop(ctx, conn, client)
}

func (s *Server) readLoop(ctx context.Context, conn *websocket.Conn, client *hub.Client) {
	limiter := rate.NewLimiter(messagesPerSecond, messageBurst)
	for {
		kind, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		if !limiter.Allow() {
			conn.Close(websocket.StatusPolicyViolation, "too many messages")
			return
		}
		var msg clientMessage
		if kind != websocket.MessageText || json.Unmarshal(data, &msg) != nil {
			continue
		}
		switch msg.Type {
		case "signal":
			s.hub.Signal(client, msg.To, msg.Data)
		case "rename":
			s.hub.Rename(client, msg.Name)
		}
	}
}

func writeLoop(ctx context.Context, cancel context.CancelFunc, conn *websocket.Conn, client *hub.Client) {
	defer cancel()
	ping := time.NewTicker(pingInterval)
	defer ping.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case data, ok := <-client.Outbox():
			if !ok {
				if ctx.Err() == nil { // dropped by the hub, not a normal leave
					conn.Close(websocket.StatusPolicyViolation, "connection too slow")
				}
				return
			}
			if within(ctx, func(ctx context.Context) error {
				return conn.Write(ctx, websocket.MessageText, data)
			}) != nil {
				return
			}
		case <-ping.C:
			if within(ctx, conn.Ping) != nil {
				return
			}
		}
	}
}

// within runs one write with a deadline, so a device that stopped reading
// cannot hold its goroutine forever.
func within(ctx context.Context, write func(context.Context) error) error {
	ctx, cancel := context.WithTimeout(ctx, writeWait)
	defer cancel()
	return write(ctx)
}
