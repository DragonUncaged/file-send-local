package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/coder/websocket"

	"file-send-local/internal/config"
	"file-send-local/internal/hub"
)

// The test server explicitly trusts loopback, so tests can place devices on
// different networks using X-Forwarded-For.
const (
	homeA = "203.0.113.7"
	homeB = "198.51.100.9"
)

func testConfig() *config.Config {
	return &config.Config{
		Port:           "8080",
		ClientIPHeader: "X-Forwarded-For",
		ICEServers:     []string{"stun:stun.example:3478"},
		TrustedProxies: []netip.Prefix{
			netip.MustParsePrefix("127.0.0.0/8"),
			netip.MustParsePrefix("::1/128"),
			netip.MustParsePrefix("10.0.0.0/8"),
		},
	}
}

func newServer(t *testing.T, cfg *config.Config, maxRoomPeers int) *httptest.Server {
	t.Helper()
	web := fstest.MapFS{
		"index.html":           {Data: []byte("<title>home</title>")},
		"sw.js":                {Data: []byte("// worker")},
		"assets/index-abc1.js": {Data: []byte("console.log(1)")},
	}
	srv := httptest.NewServer(New(cfg, hub.New(maxRoomPeers, cfg.ICEServers), web).Handler())
	t.Cleanup(srv.Close)
	return srv
}

// serverMessage mirrors what the hub sends to a device.
type serverMessage struct {
	Type       string          `json:"type"`
	Self       hub.Peer        `json:"self"`
	Peers      []hub.Peer      `json:"peers"`
	Network    string          `json:"network"`
	ICEServers []string        `json:"iceServers"`
	Peer       hub.Peer        `json:"peer"`
	ID         string          `json:"id"`
	From       string          `json:"from"`
	Data       json.RawMessage `json:"data"`
}

type device struct {
	t    *testing.T
	conn *websocket.Conn
	self hub.Peer
	// hello is the first message: this device, and who was already there.
	hello serverMessage
}

func tryConnect(t *testing.T, srv *httptest.Server, name string, header http.Header) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/ws?kind=desktop&name=" + name
	return websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: header})
}

// connect joins a device from the given network and reads its hello.
func connect(t *testing.T, srv *httptest.Server, name, network string) *device {
	t.Helper()
	conn, _, err := tryConnect(t, srv, name, http.Header{"X-Forwarded-For": {network}})
	if err != nil {
		t.Fatalf("connecting %s: %v", name, err)
	}
	t.Cleanup(func() { conn.CloseNow() })
	d := &device{t: t, conn: conn}
	d.hello = d.next()
	if d.hello.Type != "hello" {
		t.Fatalf("%s got %+v first, want hello", name, d.hello)
	}
	d.self = d.hello.Self
	return d
}

func (d *device) next() serverMessage {
	d.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, data, err := d.conn.Read(ctx)
	if err != nil {
		d.t.Fatalf("reading: %v", err)
	}
	var m serverMessage
	if err := json.Unmarshal(data, &m); err != nil {
		d.t.Fatalf("bad message %s: %v", data, err)
	}
	return m
}

func (d *device) send(v any) {
	d.t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		d.t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := d.conn.Write(ctx, websocket.MessageText, data); err != nil {
		d.t.Fatalf("writing: %v", err)
	}
}

// closeStatus reads until the server closes the connection.
func (d *device) closeStatus() websocket.StatusCode {
	d.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		if _, _, err := d.conn.Read(ctx); err != nil {
			return websocket.CloseStatus(err)
		}
	}
}

func TestDevicesOnOneNetworkFindEachOtherAndHandshake(t *testing.T) {
	srv := newServer(t, testConfig(), 8)

	laptop := connect(t, srv, "Laptop", homeA)
	if len(laptop.hello.Peers) != 0 || laptop.hello.Network != homeA || laptop.self.Name != "Laptop" {
		t.Errorf("first hello = %+v", laptop.hello)
	}
	if len(laptop.hello.ICEServers) != 1 || laptop.hello.ICEServers[0] != "stun:stun.example:3478" {
		t.Errorf("ICE servers = %v", laptop.hello.ICEServers)
	}

	phone := connect(t, srv, "Phone", homeA)
	if len(phone.hello.Peers) != 1 || phone.hello.Peers[0] != laptop.self {
		t.Fatalf("second hello lists %+v, want the laptop", phone.hello.Peers)
	}
	if m := laptop.next(); m.Type != "join" || m.Peer != phone.self {
		t.Fatalf("laptop got %+v, want a join for the phone", m)
	}

	// The WebRTC handshake: offer one way, answer back, both relayed as is.
	laptop.send(map[string]any{"type": "signal", "to": phone.self.ID, "data": map[string]any{"sid": "s1", "sdp": "offer"}})
	if m := phone.next(); m.Type != "signal" || m.From != laptop.self.ID || string(m.Data) != `{"sdp":"offer","sid":"s1"}` {
		t.Fatalf("phone got %+v, want the offer", m)
	}
	phone.send(map[string]any{"type": "signal", "to": laptop.self.ID, "data": map[string]any{"sid": "s1", "sdp": "answer"}})
	if m := laptop.next(); m.Type != "signal" || m.From != phone.self.ID || string(m.Data) != `{"sdp":"answer","sid":"s1"}` {
		t.Fatalf("laptop got %+v, want the answer", m)
	}

	phone.send(map[string]any{"type": "rename", "name": "Pixel"})
	if m := laptop.next(); m.Type != "update" || m.Peer.ID != phone.self.ID || m.Peer.Name != "Pixel" {
		t.Fatalf("laptop got %+v, want the rename", m)
	}

	phone.conn.Close(websocket.StatusNormalClosure, "")
	if m := laptop.next(); m.Type != "leave" || m.ID != phone.self.ID {
		t.Fatalf("laptop got %+v, want a leave for the phone", m)
	}
}

func TestDevicesOnDifferentNetworksStayApart(t *testing.T) {
	srv := newServer(t, testConfig(), 8)

	a := connect(t, srv, "A", homeA)
	b := connect(t, srv, "B", homeB)
	if len(b.hello.Peers) != 0 {
		t.Fatalf("device on another network was told about %+v", b.hello.Peers)
	}

	// A signal aimed across networks goes nowhere. The next thing each
	// device hears is a neighbour joining its own network.
	a.send(map[string]any{"type": "signal", "to": b.self.ID, "data": map[string]any{"sdp": "x"}})
	a2 := connect(t, srv, "A2", homeA)
	b2 := connect(t, srv, "B2", homeB)
	if m := b.next(); m.Type != "join" || m.Peer != b2.self {
		t.Errorf("B got %+v, want only the join of its own neighbour", m)
	}
	if m := a.next(); m.Type != "join" || m.Peer != a2.self {
		t.Errorf("A got %+v, want only the join of its own neighbour", m)
	}
}

func TestClientIP(t *testing.T) {
	cases := []struct {
		name       string
		header     string // CLIENT_IP_HEADER, default X-Forwarded-For
		remoteAddr string
		headers    map[string][]string
		want       string
	}{
		{name: "direct connection", remoteAddr: "203.0.113.7:4000", want: "203.0.113.7"},
		{
			// The attack this guards against: claiming a victim's address
			// to join the room of their network.
			name:       "forged header from an untrusted peer is ignored",
			remoteAddr: "203.0.113.7:4000",
			headers:    map[string][]string{"X-Forwarded-For": {"198.51.100.9"}},
			want:       "203.0.113.7",
		},
		{
			name:       "trusted proxy forwards the client",
			remoteAddr: "127.0.0.1:4000",
			headers:    map[string][]string{"X-Forwarded-For": {"198.51.100.9"}},
			want:       "198.51.100.9",
		},
		{
			name:       "entries the client wrote in front are ignored",
			remoteAddr: "127.0.0.1:4000",
			headers:    map[string][]string{"X-Forwarded-For": {"192.0.2.1, 198.51.100.9"}},
			want:       "198.51.100.9",
		},
		{
			name:       "the last address is used even when it is trusted",
			remoteAddr: "10.0.0.2:4000",
			headers:    map[string][]string{"X-Forwarded-For": {"192.0.2.1", "198.51.100.9, 10.0.0.3"}},
			want:       "10.0.0.3",
		},
		{
			name:       "invalid last address falls back to the peer",
			remoteAddr: "127.0.0.1:4000",
			headers:    map[string][]string{"X-Forwarded-For": {"198.51.100.9, unknown"}},
			want:       "127.0.0.1",
		},
		{
			name:       "entries with a port",
			remoteAddr: "127.0.0.1:4000",
			headers:    map[string][]string{"X-Forwarded-For": {"[2001:db8::1]:5000"}},
			want:       "2001:db8::1",
		},
		{
			name:       "IPv4-mapped peer counts as its IPv4 address",
			remoteAddr: "[::ffff:127.0.0.1]:4000",
			headers:    map[string][]string{"X-Forwarded-For": {"198.51.100.9"}},
			want:       "198.51.100.9",
		},
		{name: "trusted peer without a header", remoteAddr: "127.0.0.1:4000", want: "127.0.0.1"},
		{
			name:       "single-address header from a trusted proxy",
			header:     "Fly-Client-IP",
			remoteAddr: "10.0.0.2:4000",
			headers:    map[string][]string{"Fly-Client-Ip": {"198.51.100.9"}, "X-Forwarded-For": {"192.0.2.1, 203.0.113.50"}},
			want:       "198.51.100.9",
		},
		{
			name:       "single-address header from an untrusted peer is ignored",
			header:     "Fly-Client-IP",
			remoteAddr: "203.0.113.7:4000",
			headers:    map[string][]string{"Fly-Client-Ip": {"198.51.100.9"}},
			want:       "203.0.113.7",
		},
		{
			name:       "single-address header missing falls back to the peer",
			header:     "Fly-Client-IP",
			remoteAddr: "10.0.0.2:4000",
			headers:    map[string][]string{"X-Forwarded-For": {"198.51.100.9"}},
			want:       "10.0.0.2",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := testConfig()
			if tc.header != "" {
				cfg.ClientIPHeader = tc.header
			}
			s := New(cfg, hub.New(8, nil), fstest.MapFS{})
			r := httptest.NewRequest(http.MethodGet, "/api/ws", nil)
			r.RemoteAddr = tc.remoteAddr
			r.Header = tc.headers
			if got := s.clientIP(r).String(); got != tc.want {
				t.Errorf("clientIP = %s, want %s", got, tc.want)
			}
		})
	}
}

func TestNoTrustedProxiesMeansHeadersAreNeverRead(t *testing.T) {
	cfg := testConfig()
	cfg.TrustedProxies = nil
	srv := newServer(t, cfg, 8)

	// Both arrive over loopback, so both are on the server's own network
	// whatever they claim.
	a := connect(t, srv, "A", homeA)
	b := connect(t, srv, "B", homeB)
	if a.hello.Network != "local" || len(b.hello.Peers) != 1 || b.hello.Peers[0] != a.self {
		t.Errorf("network %q, peers %+v: want both in the local room", a.hello.Network, b.hello.Peers)
	}
}

func TestOtherSitesCannotConnect(t *testing.T) {
	cfg := testConfig()
	cfg.AllowedOrigins = []string{"https://send.example.com"}
	srv := newServer(t, cfg, 8)
	host := strings.TrimPrefix(srv.URL, "http://")

	cases := []struct {
		name   string
		header http.Header
		wantOK bool
	}{
		{"same origin", http.Header{"Origin": {"http://" + host}}, true},
		{"no origin (not a browser)", http.Header{}, true},
		{"another site", http.Header{"Origin": {"https://evil.example"}}, false},
		{
			"explicitly allowed public origin",
			http.Header{"Origin": {"https://send.example.com"}},
			true,
		},
		{
			"forwarded host cannot add an origin",
			http.Header{"Origin": {"https://evil.example"}, "X-Forwarded-Host": {"evil.example"}},
			false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			conn, resp, err := tryConnect(t, srv, "X", tc.header)
			if conn != nil {
				defer conn.CloseNow()
			}
			if tc.wantOK && err != nil {
				t.Fatalf("connection refused: %v", err)
			}
			if !tc.wantOK && (err == nil || resp == nil || resp.StatusCode != http.StatusForbidden) {
				t.Fatalf("err = %v, response = %v: want 403", err, resp)
			}
		})
	}
}

func TestForwardedHostFromAnUntrustedPeerIsIgnored(t *testing.T) {
	cfg := testConfig()
	cfg.TrustedProxies = nil
	srv := newServer(t, cfg, 8)

	conn, resp, err := tryConnect(t, srv, "X", http.Header{
		"Origin":           {"https://evil.example"},
		"X-Forwarded-Host": {"evil.example"},
	})
	if conn != nil {
		conn.CloseNow()
	}
	if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("err = %v, response = %v: want 403", err, resp)
	}
}

func TestFullRoomTurnsDevicesAway(t *testing.T) {
	srv := newServer(t, testConfig(), 2)
	connect(t, srv, "A", homeA)
	connect(t, srv, "B", homeA)

	conn, _, err := tryConnect(t, srv, "C", http.Header{"X-Forwarded-For": {homeA}})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	third := &device{t: t, conn: conn}
	if got := third.closeStatus(); got != websocket.StatusTryAgainLater {
		t.Errorf("close status = %v, want %v", got, websocket.StatusTryAgainLater)
	}

	connect(t, srv, "D", homeB) // another network still has room
}

func TestMisbehavingDevicesAreDisconnected(t *testing.T) {
	t.Run("oversized message", func(t *testing.T) {
		srv := newServer(t, testConfig(), 8)
		a := connect(t, srv, "A", homeA)
		a.send(map[string]any{"type": "signal", "to": "x", "data": strings.Repeat("x", maxMessageBytes)})
		if got := a.closeStatus(); got != websocket.StatusMessageTooBig {
			t.Errorf("close status = %v, want %v", got, websocket.StatusMessageTooBig)
		}
	})

	t.Run("message flood", func(t *testing.T) {
		srv := newServer(t, testConfig(), 8)
		a := connect(t, srv, "A", homeA)
		b := connect(t, srv, "B", homeA)
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			for i := 0; i < messageBurst*3; i++ {
				if a.conn.Write(ctx, websocket.MessageText, []byte(`{"type":"rename","name":"x"}`)) != nil {
					return
				}
			}
		}()
		if got := a.closeStatus(); got != websocket.StatusPolicyViolation {
			t.Errorf("close status = %v, want %v", got, websocket.StatusPolicyViolation)
		}
		// The room hears the flooder leave.
		for {
			if m := b.next(); m.Type == "leave" {
				if m.ID != a.self.ID {
					t.Errorf("leave for %q, want the flooder", m.ID)
				}
				break
			}
		}
	})

	t.Run("a full burst to one device does not disconnect it", func(t *testing.T) {
		srv := newServer(t, testConfig(), 8)
		a := connect(t, srv, "A", homeA)
		b := connect(t, srv, "B", homeA)
		a.next() // B joined

		// B reads nothing while A spends its whole allowance on it.
		for i := 0; i < messageBurst; i++ {
			a.send(map[string]any{"type": "signal", "to": b.self.ID, "data": i})
		}
		for i := 0; i < messageBurst; i++ {
			if m := b.next(); m.Type != "signal" || string(m.Data) != strconv.Itoa(i) {
				t.Fatalf("message %d to the receiver was %+v, want signal %d", i, m, i)
			}
		}
	})

	t.Run("garbage is ignored", func(t *testing.T) {
		srv := newServer(t, testConfig(), 8)
		a := connect(t, srv, "A", homeA)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for _, raw := range []string{"", "not json", `{"type":"unknown"}`, `[1,2]`} {
			if err := a.conn.Write(ctx, websocket.MessageText, []byte(raw)); err != nil {
				t.Fatal(err)
			}
		}
		b := connect(t, srv, "B", homeA)
		if m := a.next(); m.Type != "join" || m.Peer != b.self {
			t.Errorf("after garbage the device got %+v, want it still connected", m)
		}
	})
}

func TestHealthAndStaticFiles(t *testing.T) {
	srv := newServer(t, testConfig(), 8)

	cases := []struct {
		method, path string
		wantStatus   int
		wantBody     string
		wantCache    string
	}{
		{"GET", "/api/healthz", 200, `{"status":"ok"}`, ""},
		{"GET", "/", 200, "<title>home</title>", "no-cache"},
		{"GET", "/index.html", 200, "<title>home</title>", "no-cache"},
		{"GET", "/sw.js", 200, "// worker", "no-cache"},
		{"GET", "/assets/index-abc1.js", 200, "console.log(1)", "public, max-age=31536000, immutable"},
		{"GET", "/assets", 404, "not found", ""},
		{"GET", "/missing", 404, "not found", ""},
		{"GET", "/_dl/abc", 404, "not found", ""}, // only the service worker answers downloads
		{"GET", "/../../etc/passwd", 404, "not found", ""},
		{"POST", "/", 405, "method not allowed", ""},
		{"GET", "/api/ws", 426, "", ""}, // a plain request is not a WebSocket upgrade
	}
	for _, tc := range cases {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			req, err := http.NewRequest(tc.method, srv.URL+tc.path, nil)
			if err != nil {
				t.Fatal(err)
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			body, err := io.ReadAll(resp.Body)
			if err != nil {
				t.Fatal(err)
			}
			if resp.StatusCode != tc.wantStatus || !strings.Contains(string(body), tc.wantBody) {
				t.Errorf("status %d, body %q: want %d containing %q", resp.StatusCode, body, tc.wantStatus, tc.wantBody)
			}
			if got := resp.Header.Get("Cache-Control"); got != tc.wantCache {
				t.Errorf("Cache-Control = %q, want %q", got, tc.wantCache)
			}
			if resp.Header.Get("X-Frame-Options") != "DENY" || resp.Header.Get("X-Content-Type-Options") != "nosniff" {
				t.Errorf("security headers missing: %v", resp.Header)
			}
		})
	}
}
