package hub

import (
	"encoding/json"
	"net/netip"
	"strings"
	"testing"
)

// received drains what is waiting in a device's outbox.
func received(t *testing.T, c *Client) []message {
	t.Helper()
	var out []message
	for {
		select {
		case data, ok := <-c.send:
			if !ok {
				return out
			}
			var m message
			if err := json.Unmarshal(data, &m); err != nil {
				t.Fatalf("bad message %s: %v", data, err)
			}
			out = append(out, m)
		default:
			return out
		}
	}
}

func join(t *testing.T, h *Hub, room, name string) *Client {
	t.Helper()
	c, err := h.Join(room, name, "desktop")
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestRoomKey(t *testing.T) {
	cases := []struct {
		ip, want string
	}{
		{"203.0.113.7", "203.0.113.7"},
		{"::ffff:203.0.113.7", "203.0.113.7"}, // IPv4 seen through a dual-stack listener
		{"2001:db8:1:2:aaaa:bbbb:cccc:dddd", "2001:db8:1:2::/64"},
		{"2001:db8:1:2::1", "2001:db8:1:2::/64"},
		{"2001:db8:1:3::1", "2001:db8:1:3::/64"},
		{"127.0.0.1", "local"},
		{"::1", "local"},
		{"192.168.1.20", "local"},
		{"10.4.5.6", "local"},
		{"172.20.0.3", "local"},
		{"::ffff:192.168.1.20", "local"},
		{"fd12:3456::1", "local"},
		{"fe80::1%en0", "local"},
		{"169.254.10.1", "local"},
	}
	for _, tc := range cases {
		if got := RoomKey(netip.MustParseAddr(tc.ip)); got != tc.want {
			t.Errorf("RoomKey(%s) = %q, want %q", tc.ip, got, tc.want)
		}
	}
	if got := RoomKey(netip.Addr{}); got != "local" {
		t.Errorf("RoomKey(invalid) = %q, want local", got)
	}
}

func TestJoinIntroducesDevicesInTheSameRoom(t *testing.T) {
	h := New(8, []string{"stun:stun.example:3478"})

	a := join(t, h, "203.0.113.7", "Laptop")
	hello := received(t, a)
	if len(hello) != 1 || hello[0].Type != "hello" {
		t.Fatalf("first device got %+v, want one hello", hello)
	}
	if hello[0].Self.ID != a.ID() || hello[0].Self.Name != "Laptop" || len(*hello[0].Peers) != 0 {
		t.Errorf("hello = %+v", hello[0])
	}
	if hello[0].Network != "203.0.113.7" || (*hello[0].ICEServers)[0] != "stun:stun.example:3478" {
		t.Errorf("hello network %q, ICE servers %v", hello[0].Network, *hello[0].ICEServers)
	}

	b, err := h.Join("203.0.113.7", "Phone", "phone")
	if err != nil {
		t.Fatal(err)
	}
	hello = received(t, b)
	if len(hello) != 1 || len(*hello[0].Peers) != 1 || (*hello[0].Peers)[0] != (Peer{ID: a.ID(), Name: "Laptop", Kind: "desktop"}) {
		t.Fatalf("second device got %+v, want a hello listing the first", hello)
	}
	joined := received(t, a)
	if len(joined) != 1 || joined[0].Type != "join" || *joined[0].Peer != (Peer{ID: b.ID(), Name: "Phone", Kind: "phone"}) {
		t.Errorf("first device got %+v, want a join for the second", joined)
	}
}

func TestRoomsAreIsolated(t *testing.T) {
	h := New(8, nil)
	a := join(t, h, "203.0.113.7", "A")
	b := join(t, h, "198.51.100.9", "B")
	received(t, a)

	if peers := *received(t, b)[0].Peers; len(peers) != 0 {
		t.Errorf("device in another room was told about %v", peers)
	}
	if got := received(t, a); len(got) != 0 {
		t.Errorf("device was told about a join in another room: %+v", got)
	}
	if h.Signal(a, b.ID(), json.RawMessage(`{"sdp":"x"}`)) {
		t.Error("signal crossed rooms")
	}
	if got := received(t, b); len(got) != 0 {
		t.Errorf("device got a signal from another room: %+v", got)
	}
}

func TestSignalRelaysWithinARoom(t *testing.T) {
	h := New(8, nil)
	a := join(t, h, "local", "A")
	b := join(t, h, "local", "B")
	received(t, a)
	received(t, b)

	if !h.Signal(a, b.ID(), json.RawMessage(`{"sid":"s1","candidate":{"x":1}}`)) {
		t.Fatal("signal to a device in the room was refused")
	}
	got := received(t, b)
	if len(got) != 1 || got[0].Type != "signal" || got[0].From != a.ID() || string(got[0].Data) != `{"sid":"s1","candidate":{"x":1}}` {
		t.Errorf("target got %+v", got)
	}
	if got := received(t, a); len(got) != 0 {
		t.Errorf("sender got its own signal back: %+v", got)
	}

	if h.Signal(a, "nobody", json.RawMessage(`{}`)) {
		t.Error("signal to an unknown device reported success")
	}
	if h.Signal(a, a.ID(), json.RawMessage(`{}`)) {
		t.Error("signal to self reported success")
	}
}

func TestLeaveTellsTheRoomAndFreesIt(t *testing.T) {
	h := New(8, nil)
	a := join(t, h, "local", "A")
	b := join(t, h, "local", "B")
	received(t, a)
	received(t, b)

	h.Leave(a)
	if _, open := <-a.Outbox(); open {
		t.Error("outbox of a device that left is still open")
	}
	got := received(t, b)
	if len(got) != 1 || got[0].Type != "leave" || got[0].ID != a.ID() {
		t.Errorf("remaining device got %+v, want a leave", got)
	}
	if h.Signal(a, b.ID(), json.RawMessage(`{}`)) {
		t.Error("a device that left could still signal")
	}

	h.Leave(a) // a second call must be harmless
	h.Leave(b)
	if len(h.rooms) != 0 {
		t.Errorf("empty rooms were kept: %v", h.rooms)
	}
}

func TestRenameUpdatesTheRoom(t *testing.T) {
	h := New(8, nil)
	a := join(t, h, "local", "A")
	b := join(t, h, "local", "B")
	received(t, a)
	received(t, b)

	h.Rename(a, "  Kitchen\n iPad  ")
	got := received(t, b)
	if len(got) != 1 || got[0].Type != "update" || *got[0].Peer != (Peer{ID: a.ID(), Name: "Kitchen iPad", Kind: "desktop"}) {
		t.Errorf("other device got %+v, want an update", got)
	}
	if got := received(t, a); len(got) != 0 {
		t.Errorf("renamed device was told about itself: %+v", got)
	}

	h.Rename(a, "Kitchen iPad")
	if got := received(t, b); len(got) != 0 {
		t.Errorf("a rename to the same name was announced: %+v", got)
	}

	c := join(t, h, "local", "C")
	for _, p := range *received(t, c)[0].Peers {
		if p.ID == a.ID() && p.Name != "Kitchen iPad" {
			t.Errorf("newcomer saw the old name %q", p.Name)
		}
	}
}

func TestRoomLimit(t *testing.T) {
	h := New(2, nil)
	join(t, h, "local", "A")
	b := join(t, h, "local", "B")

	if _, err := h.Join("local", "C", "desktop"); err != ErrRoomFull {
		t.Fatalf("third join error = %v, want ErrRoomFull", err)
	}
	join(t, h, "203.0.113.7", "D") // other rooms are unaffected

	h.Leave(b)
	if _, err := h.Join("local", "C", "desktop"); err != nil {
		t.Errorf("join after a device left: %v", err)
	}
}

func TestSlowDeviceIsDropped(t *testing.T) {
	h := New(8, nil)
	slow := join(t, h, "local", "Slow")
	fast := join(t, h, "local", "Fast")
	received(t, fast)

	// The slow device never reads: its outbox already holds the hello and
	// one join, and overflows on the signal after it is full.
	sent := 0
	for h.Signal(fast, slow.ID(), json.RawMessage(`{}`)) {
		if sent++; sent > outboxSize+1 {
			t.Fatal("a device that never reads was not dropped")
		}
	}

	queued := 0
	for range slow.Outbox() { // closed, so this ends
		queued++
	}
	if queued != outboxSize {
		t.Errorf("slow device had %d messages queued, want %d", queued, outboxSize)
	}
	got := received(t, fast)
	if len(got) != 1 || got[0].Type != "leave" || got[0].ID != slow.ID() {
		t.Errorf("room got %+v, want a leave for the dropped device", got)
	}
}

func TestNamesAndKindsAreCleaned(t *testing.T) {
	names := []struct {
		in, want string
	}{
		{"Laptop", "Laptop"},
		{"  spaced \t out\n", "spaced out"},
		{"", "Unnamed device"},
		{"\x00\x1b[31m", "[31m"},
		{"\u202eevil", "evil"}, // direction override is not printable
		{strings.Repeat("é", 60), strings.Repeat("é", 40)},
	}
	for _, tc := range names {
		if got := cleanName(tc.in); got != tc.want {
			t.Errorf("cleanName(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	for in, want := range map[string]string{"phone": "phone", "tablet": "tablet", "desktop": "desktop", "": "desktop", "<b>": "desktop"} {
		if got := cleanKind(in); got != want {
			t.Errorf("cleanKind(%q) = %q, want %q", in, got, want)
		}
	}
}
