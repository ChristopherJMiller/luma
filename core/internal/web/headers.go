// Package web is Core's public HTTP surface besides auth and the API
// packages: the security headers on every response, the static PWA with its
// SPA fallback, and /v1/me and /v1/agents (Task 15).
package web

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
)

// HSTS is the Strict-Transport-Security value for an https public URL.
const HSTS = "max-age=31536000"

// CSP returns the Content-Security-Policy for a public URL: WebSockets may
// reach only Core's own host, over wss for https (ws for a plain-http dev
// URL).
func CSP(publicURL string) (string, error) {
	u, err := parsePublic(publicURL)
	if err != nil {
		return "", err
	}
	ws := "wss://"
	if u.Scheme == "http" {
		ws = "ws://"
	}
	return "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
		"connect-src 'self' " + ws + u.Host + "; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; " +
		"form-action 'self'; manifest-src 'self'; worker-src 'self'", nil
}

func parsePublic(publicURL string) (*url.URL, error) {
	u, err := url.Parse(publicURL)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return nil, errors.New("web: the public URL must be http(s)://host[:port]")
	}
	return u, nil
}

// Headers wraps the public handler. Every response gets the CSP, nosniff,
// no-referrer and the Permissions-Policy; HSTS goes on when the public URL is
// https, whatever the request's own scheme (Traefik terminates TLS, so Core
// sees plain http; D19); /v1 and /auth responses are not stored. The headers
// are set before next runs.
func Headers(publicURL string) (func(http.Handler) http.Handler, error) {
	csp, err := CSP(publicURL)
	if err != nil {
		return nil, err
	}
	u, _ := parsePublic(publicURL)
	hsts := u.Scheme == "https"
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			h := w.Header()
			h.Set("Content-Security-Policy", csp)
			h.Set("X-Content-Type-Options", "nosniff")
			h.Set("Referrer-Policy", "no-referrer")
			h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
			if hsts {
				h.Set("Strict-Transport-Security", HSTS)
			}
			if underPrefix(r.URL.Path, "/v1") || underPrefix(r.URL.Path, "/auth") {
				h.Set("Cache-Control", "no-store")
			}
			next.ServeHTTP(w, r)
		})
	}, nil
}

// underPrefix reports whether path is prefix itself or below it.
func underPrefix(path, prefix string) bool {
	return path == prefix || strings.HasPrefix(path, prefix+"/")
}
