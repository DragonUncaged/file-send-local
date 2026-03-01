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
		if values := r.Header.Values(s.cfg.ClientIPHeader); len(values) == 1 {
			if ip, ok := parseIP(values[0]); ok {
				return ip
			}
		}
		return peer
	}

	values := r.Header.Values("X-Forwarded-For")
	if len(values) > 0 {
		last := values[len(values)-1]
		if ip, ok := parseIP(last[strings.LastIndexByte(last, ',')+1:]); ok {
			return ip
		}
	}
	return peer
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
