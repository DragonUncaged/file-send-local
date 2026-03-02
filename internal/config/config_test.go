package config

import (
	"net/netip"
	"os"
	"reflect"
	"testing"
)

// isolate clears the config variables; t.Setenv restores them afterwards.
// Setenv cannot unset, so the variables that tell "empty" from "unset" are
// removed by hand.
func isolate(t *testing.T) {
	t.Helper()
	for _, k := range []string{"PORT", "LISTEN_NETWORK", "CLIENT_IP_HEADER", "TRUSTED_PROXIES", "ICE_SERVERS", "ALLOWED_ORIGINS"} {
		t.Setenv(k, "")
		os.Unsetenv(k)
	}
}

func TestLoadDefaults(t *testing.T) {
	isolate(t)

	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != "8080" || cfg.ListenNetwork != "tcp" || cfg.ClientIPHeader != "X-Forwarded-For" {
		t.Errorf("port %q, listener %q, client IP header %q", cfg.Port, cfg.ListenNetwork, cfg.ClientIPHeader)
	}
	if !reflect.DeepEqual(cfg.ICEServers, []string{"stun:stun.l.google.com:19302"}) {
		t.Errorf("ICE servers = %v", cfg.ICEServers)
	}

	if len(cfg.TrustedProxies) != 0 || len(cfg.AllowedOrigins) != 0 {
		t.Errorf("default proxy and origin lists = %v and %v, want empty", cfg.TrustedProxies, cfg.AllowedOrigins)
	}
}

func TestLoadOverrides(t *testing.T) {
	isolate(t)
	t.Setenv("PORT", "9000")
	t.Setenv("LISTEN_NETWORK", "tcp4")
	t.Setenv("CLIENT_IP_HEADER", "Fly-Client-IP")
	t.Setenv("TRUSTED_PROXIES", " 10.0.0.7 , 2001:db8::/32,0.0.0.0/0 ")
	t.Setenv("ICE_SERVERS", "stun:a.example:3478, stun:b.example:3478")

	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != "9000" || cfg.ListenNetwork != "tcp4" || cfg.ClientIPHeader != "Fly-Client-IP" {
		t.Errorf("cfg = %+v", cfg)
	}
	want := []netip.Prefix{
		netip.MustParsePrefix("10.0.0.7/32"),
		netip.MustParsePrefix("2001:db8::/32"),
		netip.MustParsePrefix("0.0.0.0/0"),
	}
	if !reflect.DeepEqual(cfg.TrustedProxies, want) {
		t.Errorf("trusted proxies = %v, want %v", cfg.TrustedProxies, want)
	}
	if !reflect.DeepEqual(cfg.ICEServers, []string{"stun:a.example:3478", "stun:b.example:3478"}) {
		t.Errorf("ICE servers = %v", cfg.ICEServers)
	}
}

func TestEmptyListsMeanNone(t *testing.T) {
	isolate(t)
	t.Setenv("TRUSTED_PROXIES", "")
	t.Setenv("ICE_SERVERS", "")

	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.TrustedProxies) != 0 || len(cfg.ICEServers) != 0 {
		t.Errorf("cfg = %+v, want no trusted proxies and no ICE servers", cfg)
	}
}

func TestLoadRejectsBadTrustedProxies(t *testing.T) {
	for _, value := range []string{"proxy.example.com", "10.0.0.0/33", "10.0.0.0/x"} {
		isolate(t)
		t.Setenv("TRUSTED_PROXIES", value)
		if _, err := Load(); err == nil {
			t.Errorf("Load accepted TRUSTED_PROXIES=%q", value)
		}
	}
}
