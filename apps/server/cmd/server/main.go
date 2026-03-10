// file-send-local: share files and whole folders between devices on the same
// network, from the browser. One binary serves the embedded web UI and the
// WebSocket that lets devices find each other; the files themselves travel
// directly between the browsers and never touch this server.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"file-send-local/internal/config"
	"file-send-local/internal/httpapi"
	"file-send-local/internal/hub"
	"file-send-local/internal/webui"
)

// maxRoomPeers caps the devices on one network. It bounds what a single
// address can hold open, and a real home or office room stays far below it.
const maxRoomPeers = 32

func main() {
	if err := run(); err != nil {
		slog.Error("fatal", "err", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	srv := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           httpapi.New(cfg, hub.New(maxRoomPeers, cfg.ICEServers), webui.FS()).Handler(),
		ReadHeaderTimeout: 5 * time.Second,
	}

	listener, err := net.Listen(cfg.ListenNetwork, srv.Addr)
	if err != nil {
		return err
	}

	errc := make(chan error, 1)
	go func() {
		slog.Info("listening", "addr", listener.Addr(), "network", cfg.ListenNetwork, "client_ip_header", cfg.ClientIPHeader, "trusted_proxies", len(cfg.TrustedProxies))
		errc <- srv.Serve(listener)
	}()

	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}

	// Open WebSockets end with the process; devices reconnect on their own
	// and running transfers do not pass through here, so they carry on.
	slog.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil && !errors.Is(err, context.DeadlineExceeded) {
		slog.Warn("shutdown", "err", err)
	}
	return nil
}
