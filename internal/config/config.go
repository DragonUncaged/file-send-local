// Package config loads server configuration from the environment. There are
// no secrets and nothing is required: the defaults suit running on a laptop.
package config

import (
	"fmt"
	"net/netip"
	"os"
	"strings"
)

// defaultICEServers is one public STUN server. Devices on one network mostly
// connect without it; it helps when the network hides local addresses.
const defaultICEServers = "stun:stun.l.google.com:19302"

type Config struct {
	Port          string
	ListenNetwork string
	// TrustedProxies are the reverse proxies whose forwarded headers are
	// believed. Devices are grouped by client address, so a header anyone
	// could set must not decide it.
	TrustedProxies []netip.Prefix
	// ClientIPHeader names the header a trusted proxy puts the client address
	// in. X-Forwarded-For uses the rightmost address; any other name (Fly-Client-IP,
	// CF-Connecting-IP) as a single address.
	ClientIPHeader string
	// ICEServers are handed to browsers for WebRTC connection setup.
	ICEServers     []string
	AllowedOrigins []string
}

func Load() (*Config, error) {
	cfg := &Config{
		Port:           getenv("PORT", "8080"),
		ListenNetwork:  getenv("LISTEN_NETWORK", "tcp"),
		ClientIPHeader: getenv("CLIENT_IP_HEADER", "X-Forwarded-For"),
		ICEServers:     splitList(lookup("ICE_SERVERS", defaultICEServers)),
		AllowedOrigins: splitList(os.Getenv("ALLOWED_ORIGINS")),
	}
	switch cfg.ListenNetwork {
	case "tcp", "tcp4", "tcp6":
	default:
		return nil, fmt.Errorf("LISTEN_NETWORK: unsupported network %q", cfg.ListenNetwork)
	}
	for _, entry := range splitList(os.Getenv("TRUSTED_PROXIES")) {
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
// deliberate "none" (use no STUN server), not a request for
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
