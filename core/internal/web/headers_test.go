package web_test

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/ChristopherJMiller/luma/core/internal/web"
)

func wrapped(t *testing.T, publicURL string) http.Handler {
	t.Helper()
	h, err := web.Headers(publicURL)
	if err != nil {
		t.Fatal(err)
	}
	return h(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) }))
}

func TestCSPExact(t *testing.T) {
	rec := httptest.NewRecorder()
	wrapped(t, "https://luma.example.test").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	const want = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
		"connect-src 'self' wss://luma.example.test; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; " +
		"form-action 'self'; manifest-src 'self'; worker-src 'self'"
	if got := rec.Header().Get("Content-Security-Policy"); got != want {
		t.Errorf("CSP =\n%s\nwant\n%s", got, want)
	}
	for k, v := range map[string]string{
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy":        "no-referrer",
		"Permissions-Policy":     "camera=(), microphone=(), geolocation=()",
	} {
		if got := rec.Header().Get(k); got != v {
			t.Errorf("%s = %q, want %q", k, got, v)
		}
	}

	// A plain-http dev URL with a port: its WebSockets are ws://, to that host:port.
	rec = httptest.NewRecorder()
	wrapped(t, "http://localhost:8080").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	const dev = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
		"connect-src 'self' ws://localhost:8080; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; " +
		"form-action 'self'; manifest-src 'self'; worker-src 'self'"
	if got := rec.Header().Get("Content-Security-Policy"); got != dev {
		t.Errorf("dev CSP =\n%s\nwant\n%s", got, dev)
	}
}

func TestHSTSFollowsPublicURL(t *testing.T) {
	// The request is plain http (Traefik terminated TLS); the public URL decides.
	rec := httptest.NewRecorder()
	wrapped(t, "https://luma.example.test").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://luma.example.test/", nil))
	if got := rec.Header().Get("Strict-Transport-Security"); got != "max-age=31536000" {
		t.Errorf("https public URL: HSTS = %q, want max-age=31536000", got)
	}
	rec = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "https://localhost:8080/", nil) // r.TLS is set: ignored
	wrapped(t, "http://localhost:8080").ServeHTTP(rec, req)
	if got := rec.Header().Get("Strict-Transport-Security"); got != "" {
		t.Errorf("http public URL: HSTS = %q, want none", got)
	}
}

func TestNoStoreOnAPIAndAuth(t *testing.T) {
	for path, want := range map[string]string{
		"/v1":            "no-store",
		"/v1/me":         "no-store",
		"/auth/login":    "no-store",
		"/auth":          "no-store",
		"/v1x":           "",
		"/authorize":     "",
		"/assets/app.js": "",
		"/":              "",
	} {
		rec := httptest.NewRecorder()
		wrapped(t, "https://luma.example.test").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if got := rec.Header().Get("Cache-Control"); got != want {
			t.Errorf("%s: Cache-Control = %q, want %q", path, got, want)
		}
	}
}

func TestHeadersRefuseBadPublicURL(t *testing.T) {
	for _, u := range []string{"", "luma.example.test", "ftp://luma.example.test"} {
		if _, err := web.Headers(u); err == nil {
			t.Errorf("Headers(%q) accepted it", u)
		}
	}
}
