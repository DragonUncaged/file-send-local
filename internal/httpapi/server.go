// Package httpapi wires the HTTP surface: the device-discovery WebSocket and
// a health check under /api, and the embedded web UI for everything else.
package httpapi

import (
	"encoding/json"
	"io/fs"
	"net/http"
	"path"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"file-send-local/internal/config"
	"file-send-local/internal/hub"
)

type Server struct {
	cfg *config.Config
	hub *hub.Hub
	web fs.FS
}

func New(cfg *config.Config, h *hub.Hub, web fs.FS) *Server {
	return &Server{cfg: cfg, hub: h, web: web}
}

func (s *Server) Handler() http.Handler {
	r := chi.NewRouter()
	r.Use(middleware.Recoverer)
	r.Use(secureHeaders)

	// The WebSocket lives as long as the page is open, so it sits outside
	// the request timeout the other routes get.
	r.Get("/api/ws", s.handleWS)

	r.Group(func(r chi.Router) {
		r.Use(middleware.Timeout(30 * time.Second))
		r.Get("/api/healthz", s.handleHealth)
		r.NotFound(s.handleStatic)
	})
	return r
}

// secureHeaders keeps other sites from framing the UI (a framed page could
// be used to trick someone into accepting a transfer) and browsers from
// guessing content types.
func secureHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// handleStatic serves the embedded web UI. The app is a single page, so a
// path that matches no file is a plain 404 rather than a fallback to it.
func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	name := strings.Trim(path.Clean(r.URL.Path), "/")
	if name == "" {
		name = "index.html"
	}
	info, err := fs.Stat(s.web, name)
	if err != nil || info.IsDir() {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	if strings.HasPrefix(name, "assets/") {
		// Content-hashed by the web build, so they never change.
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		// The page and the service worker must be current after a deploy.
		w.Header().Set("Cache-Control", "no-cache")
	}
	http.ServeFileFS(w, r, s.web, name)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}
