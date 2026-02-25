package httpapi

import (
	"net/http"
	"net/netip"
	"strings"
)

// clientIP is the address of the device behind any trusted reverse proxies.
// Devices are grouped into rooms by this address, and forwarded headers can
// be set by anyone, so they are only read when the connection itself comes
// from a trusted proxy.
func (s *Server) clientIP(r *http.Request) netip.Addr {
	peer := remoteIP(r)
	if !s.trusted(peer) {
		return peer
	}

	if !strings.EqualFold(s.cfg.ClientIPHeader, "X-Forwarded-For") {
		// A header the proxy sets to exactly the client address.
		if ip, ok := parseIP(r.Header.Get(s.cfg.ClientIPHeader)); ok {
			return ip
		}
		return peer
	}

	// Every proxy appends the address it received the request from, so walk
	// the chain backwards from the connection and stop at the first address
	// that is not a trusted proxy. Anything left of it was written by the
	// client and is ignored.
	client := peer
	chain := strings.Split(strings.Join(r.Header.Values("X-Forwarded-For"), ","), ",")
	for i := len(chain) - 1; i >= 0; i-- {
		ip, ok := parseIP(chain[i])
		if !ok {
			break
		}
		client = ip
		if !s.trusted(ip) {
			break
		}
	}
	return client
}

// forwardedHost is the host the browser asked for when a trusted proxy
// rewrote the Host header on the way in.
func (s *Server) forwardedHost(r *http.Request) string {
	if !s.trusted(remoteIP(r)) {
		return ""
	}
	return strings.TrimSpace(r.Header.Get("X-Forwarded-Host"))
}

func (s *Server) trusted(ip netip.Addr) bool {
	for _, prefix := range s.cfg.TrustedProxies {
		if prefix.Contains(ip) {
			return true
		}
	}
	return false
}

func remoteIP(r *http.Request) netip.Addr {
	if ap, err := netip.ParseAddrPort(r.RemoteAddr); err == nil {
		return ap.Addr().Unmap().WithZone("")
	}
	ip, _ := parseIP(r.RemoteAddr)
	return ip
}

// parseIP reads one address. Some proxies append the port.
func parseIP(s string) (netip.Addr, bool) {
	s = strings.TrimSpace(s)
	if ip, err := netip.ParseAddr(s); err == nil {
		return ip.Unmap().WithZone(""), true
	}
	if ap, err := netip.ParseAddrPort(s); err == nil {
		return ap.Addr().Unmap().WithZone(""), true
	}
	return netip.Addr{}, false
}
