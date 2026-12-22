package web

import (
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path"
	"strings"

	"github.com/ChristopherJMiller/luma/core/internal/protocol"
)

// Cache-Control values for the PWA's files.
const (
	CacheImmutable = "public, max-age=31536000, immutable" // /assets/*: content-hashed names
	CacheNoCache   = "no-cache"                            // everything else, index.html and sw.js above all
)

// contentTypes fills in what Go's built-in table lacks; the image has no
// /etc/mime.types.
var contentTypes = map[string]string{
	".webmanifest": "application/manifest+json",
	".ico":         "image/x-icon",
	".txt":         "text/plain; charset=utf-8",
	".woff2":       "font/woff2",
}

// Static serves the built PWA from dir, the handler for every public path no
// other route takes. A GET or HEAD for a file serves it; /assets/* is
// immutable, the rest no-cache. Any other unknown GET falls back to
// index.html (client routing), except under /v1/ (a JSON not_found), /auth/,
// /internal/ and /assets/ (a plain 404: a missing hashed asset must never be
// answered with HTML, let alone cached as immutable). Dot-files are never
// served. The directory is opened as an os.Root, so a symlink cannot reach
// outside it.
type Static struct {
	root *os.Root
}

// NewStatic opens dir. A missing dir is not an error: the server runs (its
// API still works) and every static GET is a 404 until an image ships one.
func NewStatic(dir string) *Static {
	root, err := os.OpenRoot(dir)
	if err != nil {
		slog.Warn("web: the PWA directory cannot be opened; static files will 404", "dir", dir, "err", err)
		return &Static{}
	}
	return &Static{root: root}
}

// Close releases the directory.
func (s *Static) Close() error {
	if s.root == nil {
		return nil
	}
	return s.root.Close()
}

func (s *Static) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p := path.Clean("/" + r.URL.Path)
	switch {
	case underPrefix(p, "/v1"):
		WriteError(w, http.StatusNotFound, protocol.CodeNotFound)
		return
	case underPrefix(p, "/auth"), underPrefix(p, "/internal"):
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	name := strings.TrimPrefix(p, "/")
	if name == "" {
		name = "index.html"
	}
	if s.serveFile(w, r, name) {
		return
	}
	if underPrefix(p, "/assets") || !s.serveFile(w, r, "index.html") {
		http.NotFound(w, r)
	}
}

// serveFile serves one regular, non-dot file under the root, reporting
// whether it did.
func (s *Static) serveFile(w http.ResponseWriter, r *http.Request, name string) bool {
	if s.root == nil {
		return false
	}
	for _, seg := range strings.Split(name, "/") {
		if strings.HasPrefix(seg, ".") {
			return false
		}
	}
	f, err := s.root.Open(name)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			slog.Warn("web: opening a static file failed", "err", err)
		}
		return false
	}
	defer func() { _ = f.Close() }()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		return false
	}
	h := w.Header()
	if strings.HasPrefix(name, "assets/") {
		h.Set("Cache-Control", CacheImmutable)
	} else {
		h.Set("Cache-Control", CacheNoCache)
	}
	if ct, ok := contentTypes[path.Ext(name)]; ok {
		h.Set("Content-Type", ct)
	}
	http.ServeContent(w, r, name, st.ModTime(), f)
	return true
}

// WriteError writes a C3 error body.
func WriteError(w http.ResponseWriter, status int, code protocol.ErrorCode) {
	writeJSON(w, status, protocol.ErrorInfo{Code: code, Message: protocol.ErrorCopy[code]})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		slog.Debug("web: writing a response failed", "err", err)
	}
}
