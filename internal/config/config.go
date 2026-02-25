// Package config loads server configuration from the environment. There are
// no secrets and nothing is required: the defaults suit running on a laptop.
package config

import (
	"fmt"
	"net/netip"
	"os"
	"strings"
)

// defaultTrustedProxies covers a reverse proxy on the same host, in a
// neighbouring container or on the private network of a hosting platform.
// A client on the public internet never has one of these addresses, so it
// cannot use a forwarded header to claim someone else's.
const defaultTrustedProxies = "127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7"

// defaultICEServers is one public STUN server. Devices on one network mostly
// connect without it; it helps when the network hides local addresses.
const defaultICEServers = "stun:stun.l.google.com:19302"

type Config struct {
	Port string
	// TrustedProxies are the reverse proxies whose forwarded headers are
	// believed. Devices are grouped by client address, so a header anyone
	// could set must not decide it.
	TrustedProxies []netip.Prefix
	// ClientIPHeader names the header a trusted proxy puts the client address
	// in. X-Forwarded-For is read as a chain; any other name (Fly-Client-IP,
	// CF-Connecting-IP) as a single address.
	ClientIPHeader string
	// ICEServers are handed to browsers for WebRTC connection setup.
	ICEServers []string
}

func Load() (*Config, error) {
	cfg := &Config{
		Port:           getenv("PORT", "8080"),
		ClientIPHeader: getenv("CLIENT_IP_HEADER", "X-Forwarded-For"),
		ICEServers:     splitList(lookup("ICE_SERVERS", defaultICEServers)),
	}
	for _, entry := range splitList(lookup("TRUSTED_PROXIES", defaultTrustedProxies)) {
		prefix, err := parsePrefix(entry)
		if err != nil {
			return nil, fmt.Errorf("TRUSTED_PROXIES: %w", err)
		}
		cfg.TrustedProxies = append(cfg.TrustedProxies, prefix)
	}
	return cfg, nil
}

// parsePrefix accepts a CIDR range or a single address.
func parsePrefix(s string) (netip.Prefix, error) {
	if !strings.Contains(s, "/") {
		addr, err := netip.ParseAddr(s)
		if err != nil {
			return netip.Prefix{}, err
		}
		addr = addr.Unmap()
		return netip.PrefixFrom(addr, addr.BitLen()), nil
	}
	prefix, err := netip.ParsePrefix(s)
	if err != nil {
		return netip.Prefix{}, err
	}
	return prefix.Masked(), nil
}

func getenv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// lookup differs from getenv for a variable that is set but empty: that is a
// deliberate "none" (trust no proxy, use no STUN server), not a request for
// the default.
func lookup(key, fallback string) string {
	if v, ok := os.LookupEnv(key); ok {
		return v
	}
	return fallback
}

func splitList(s string) []string {
	var out []string
	for _, part := range strings.Split(s, ",") {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return out
}
