package web_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ChristopherJMiller/luma/core/internal/web"
)

const indexHTML = `<!doctype html><title>Luma</title>`

// pwa writes a small synthetic build and returns a Static over it, with a
// secret file beside (not inside) the build.
func pwa(t *testing.T) *web.Static {
	t.Helper()
	top := t.TempDir()
	dir := filepath.Join(top, "web")
	for name, body := range map[string]string{
		"index.html":           indexHTML,
		"sw.js":                "self.addEventListener('fetch', () => {});",
		"manifest.webmanifest": `{"name":"Luma"}`,
		"assets/app-3f9a.js":   "console.log('app');",
		"assets/app-3f9a.css":  "body{}",
		".env":                 "SYNTHETIC_DOTFILE=1",
		"assets/.hidden.js":    "hidden",
	} {
		p := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(top, "outside.txt"), []byte("OUTSIDE-THE-ROOT"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(top, "outside.txt"), filepath.Join(dir, "escape.txt")); err != nil {
		t.Fatal(err)
	}
	s := web.NewStatic(dir)
	t.Cleanup(func() { _ = s.Close() })
	return s
}

type got struct {
	status int
	header http.Header
	body   string
}

func get(t *testing.T, h http.Handler, method, path string) got {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
	b, _ := io.ReadAll(rec.Result().Body)
	return got{rec.Code, rec.Header(), string(b)}
}

func TestAssetsImmutableSWNoCache(t *testing.T) {
	s := pwa(t)
	cases := []struct {
		path, cache, ctype, body string
	}{
		{"/assets/app-3f9a.js", "public, max-age=31536000, immutable", "text/javascript; charset=utf-8", "console.log('app');"},
		{"/assets/app-3f9a.css", "public, max-age=31536000, immutable", "text/css; charset=utf-8", "body{}"},
		{"/sw.js", "no-cache", "text/javascript; charset=utf-8", "self.addEventListener('fetch', () => {});"},
		{"/index.html", "no-cache", "text/html; charset=utf-8", indexHTML},
		{"/", "no-cache", "text/html; charset=utf-8", indexHTML},
		{"/manifest.webmanifest", "no-cache", "application/manifest+json", `{"name":"Luma"}`},
	}
	for _, c := range cases {
		r := get(t, s, "GET", c.path)
		if r.status != http.StatusOK || r.body != c.body {
			t.Errorf("%s: %d %q, want 200 %q", c.path, r.status, r.body, c.body)
		}
		if got := r.header.Get("Cache-Control"); got != c.cache {
			t.Errorf("%s: Cache-Control = %q, want %q", c.path, got, c.cache)
		}
		if got := r.header.Get("Content-Type"); got != c.ctype {
			t.Errorf("%s: Content-Type = %q, want %q", c.path, got, c.ctype)
		}
	}
	// A missing hashed asset is a 404, never index.html (and never immutable).
	r := get(t, s, "GET", "/assets/app-0000.js")
	if r.status != http.StatusNotFound || strings.Contains(r.body, "<title>") {
		t.Errorf("missing asset: %d %q, want a plain 404", r.status, r.body)
	}
	if got := r.header.Get("Cache-Control"); got == "public, max-age=31536000, immutable" {
		t.Errorf("missing asset is cached as immutable")
	}
	if r := get(t, s, "HEAD", "/sw.js"); r.status != http.StatusOK || r.body != "" {
		t.Errorf("HEAD /sw.js: %d %q", r.status, r.body)
	}
}

func TestSPAFallbackNotForAPI(t *testing.T) {
	s := pwa(t)
	r := get(t, s, "GET", "/v1/nope")
	if r.status != http.StatusNotFound || r.header.Get("Content-Type") != "application/json" {
		t.Fatalf("/v1/nope: %d %s, want a 404 JSON", r.status, r.header.Get("Content-Type"))
	}
	var e struct{ Code, Message string }
	if err := json.Unmarshal([]byte(r.body), &e); err != nil {
		t.Fatal(err)
	}
	if e.Code != "not_found" || e.Message != "Luma can't find that. It may have been deleted." {
		t.Errorf("/v1/nope body = %+v", e)
	}
	for _, p := range []string{"/v1", "/auth/nope", "/auth", "/internal/v1/conductor", "/assets/", "/assets"} {
		if r := get(t, s, "GET", p); r.status != http.StatusNotFound || strings.Contains(r.body, "<title>") {
			t.Errorf("%s: %d %q, want a 404 that is not the app", p, r.status, r.body)
		}
	}
	// Client routes, and an unknown POST under /v1, the latter as JSON.
	for _, p := range []string{"/c/ses_01HXYZ", "/settings/profile", "/v1x", "/authorize"} {
		if r := get(t, s, "GET", p); r.status != http.StatusOK || r.body != indexHTML || r.header.Get("Cache-Control") != "no-cache" {
			t.Errorf("%s: %d %q (%s), want index.html, no-cache", p, r.status, r.body, r.header.Get("Cache-Control"))
		}
	}
	if r := get(t, s, "POST", "/v1/nope"); r.status != http.StatusNotFound || r.header.Get("Content-Type") != "application/json" {
		t.Errorf("POST /v1/nope: %d %s, want a 404 JSON", r.status, r.header.Get("Content-Type"))
	}
	if r := get(t, s, "POST", "/"); r.status != http.StatusMethodNotAllowed {
		t.Errorf("POST /: %d, want 405", r.status)
	}
}

func TestStaticRefusesDotfilesAndEscapes(t *testing.T) {
	s := pwa(t)
	for _, p := range []string{"/.env", "/assets/.hidden.js", "/escape.txt", "/../outside.txt", "/assets/../../outside.txt"} {
		r := get(t, s, "GET", p)
		if strings.Contains(r.body, "SYNTHETIC_DOTFILE") || strings.Contains(r.body, "hidden") || strings.Contains(r.body, "OUTSIDE-THE-ROOT") {
			t.Errorf("%s served a file it must not: %d %q", p, r.status, r.body)
		}
	}
}

func TestStaticWithoutBuild(t *testing.T) {
	s := web.NewStatic(filepath.Join(t.TempDir(), "missing"))
	defer func() { _ = s.Close() }()
	if r := get(t, s, "GET", "/"); r.status != http.StatusNotFound {
		t.Errorf("/ without a build: %d, want 404", r.status)
	}
	if r := get(t, s, "GET", "/v1/nope"); r.status != http.StatusNotFound || r.header.Get("Content-Type") != "application/json" {
		t.Errorf("/v1/nope without a build: %d %s", r.status, r.header.Get("Content-Type"))
	}
}
