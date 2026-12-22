package reconcile

import (
	"bytes"
	"context"
	"log/slog"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

var bg = context.Background()

const fakeKey = "sk-ant-admin01-FAKE-TEST-KEY-not-real"

func near(a, b float64) bool { return math.Abs(a-b) < 1e-9 }

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func keyFile(t *testing.T, content string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "key")
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

// fakeAdmin serves the hand-written fixtures and records the requests. It
// wants the fake key and API version 2026-10-21 everywhere, and the analytics
// beta on the cost endpoint.
type fakeAdmin struct {
	t    *testing.T
	mu   sync.Mutex
	reqs []*http.Request
}

func (f *fakeAdmin) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.reqs = append(f.reqs, r.Clone(bg))
	f.mu.Unlock()
	if r.Header.Get("x-api-key") != fakeKey || r.Header.Get("anthropic-version") != "2026-10-21" {
		http.Error(w, "bad auth; your key was "+r.Header.Get("x-api-key"), http.StatusUnauthorized)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	switch r.URL.Path {
	case "/v1/organizations/api_keys":
		_, _ = w.Write(fixture(f.t, "api_keys.json"))
	case "/v1/organizations/analytics/cost":
		if r.Header.Get("anthropic-beta") != "analytics-usage-cost-2026-08-24" {
			http.NotFound(w, r) // what the docs say a call without the beta gets
			return
		}
		if r.URL.Query().Get("page") == "page_abc123" {
			_, _ = w.Write(fixture(f.t, "cost_page2.json"))
			return
		}
		_, _ = w.Write(fixture(f.t, "cost_page1.json"))
	default:
		http.NotFound(w, r)
	}
}

func newAdmin(t *testing.T) (*AdminClient, *fakeAdmin) {
	t.Helper()
	f := &fakeAdmin{t: t}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	return &AdminClient{BaseURL: srv.URL, KeyFile: keyFile(t, fakeKey+"\n"), HTTP: srv.Client()}, f
}

// serve answers every request with body (status 200).
func serve(t *testing.T, body string) *AdminClient {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(body)) }))
	t.Cleanup(srv.Close)
	return &AdminClient{BaseURL: srv.URL, KeyFile: keyFile(t, fakeKey), HTTP: srv.Client()}
}

var day14 = time.Date(2026, 10, 14, 0, 0, 0, 0, time.UTC)

func TestKeyNamesResolved(t *testing.T) {
	c, f := newAdmin(t)
	// The archived key that shares luma-gateway's name is not a second match.
	ids, err := c.KeyIDs(bg, []string{"luma-gateway-interactive", "luma-gateway-ci", "luma-gateway"})
	if err != nil {
		t.Fatal(err)
	}
	if len(ids) != 3 || ids["luma-gateway-interactive"] != "apikey_01Interactive" ||
		ids["luma-gateway-ci"] != "apikey_01GatewayCi" || ids["luma-gateway"] != "apikey_01Gateway" {
		t.Errorf("ids = %v", ids)
	}
	q := f.reqs[0].URL.Query()
	if q.Get("status") != "active" || q.Get("limit") != "1000" || f.reqs[0].Header.Get("anthropic-beta") != "" {
		t.Errorf("api keys request: query %v, beta %q", q, f.reqs[0].Header.Get("anthropic-beta"))
	}
}

func TestMissingKeyIsError(t *testing.T) {
	c, _ := newAdmin(t)
	_, err := c.KeyIDs(bg, []string{"luma-gateway", "luma-ghost"})
	if err == nil || !strings.Contains(err.Error(), "luma-ghost") {
		t.Fatalf("err = %v, want one naming luma-ghost", err)
	}
}

func TestTwoActiveKeysWithOneNameIsError(t *testing.T) {
	c := serve(t, `{"data":[{"id":"apikey_1","name":"luma-gateway","status":"active"},
		{"id":"apikey_2","name":"luma-gateway","status":"active"}],"has_more":false,"last_id":"apikey_2"}`)
	_, err := c.KeyIDs(bg, []string{"luma-gateway"})
	if err == nil || !strings.Contains(err.Error(), "two active API keys") {
		t.Fatalf("err = %v, want two active API keys", err)
	}
}

func TestKeysPaged(t *testing.T) {
	var calls []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.URL.Query().Get("after_id"))
		if r.URL.Query().Get("after_id") == "" {
			_, _ = w.Write([]byte(`{"data":[{"id":"apikey_1","name":"luma-gateway-ci","status":"active"}],"has_more":true,"last_id":"apikey_1"}`))
			return
		}
		_, _ = w.Write([]byte(`{"data":[{"id":"apikey_2","name":"luma-gateway-interactive","status":"active"}],"has_more":false,"last_id":"apikey_2"}`))
	}))
	defer srv.Close()
	c := &AdminClient{BaseURL: srv.URL, KeyFile: keyFile(t, fakeKey), HTTP: srv.Client()}
	ids, err := c.KeyIDs(bg, []string{"luma-gateway-interactive", "luma-gateway-ci"})
	if err != nil || ids["luma-gateway-ci"] != "apikey_1" || ids["luma-gateway-interactive"] != "apikey_2" {
		t.Fatalf("ids = %v, err = %v", ids, err)
	}
	if len(calls) != 2 || calls[1] != "apikey_1" {
		t.Errorf("after_id sequence = %q", calls)
	}
}

func TestCostPagedAndSummed(t *testing.T) {
	c, f := newAdmin(t)
	ids := map[string]string{"luma-gateway-interactive": "apikey_01Interactive", "luma-gateway-ci": "apikey_01GatewayCi"}
	got, err := c.DailyCost(bg, time.Date(2026, 10, 14, 17, 30, 0, 0, time.UTC), ids)
	if err != nil {
		t.Fatal(err)
	}
	// 1384.75 cents (interactive, page 1); 250 cents (ci, page 2). The
	// laptop key, the null-key row and luma-gateway are not asked for.
	if !near(got["luma-gateway-interactive"], 13.8475) || !near(got["luma-gateway-ci"], 2.5) || len(got) != 2 {
		t.Errorf("costs = %v, want interactive 13.8475, ci 2.5", got)
	}
	if len(f.reqs) != 2 {
		t.Fatalf("%d requests, want 2 pages", len(f.reqs))
	}
	q := f.reqs[0].URL.Query()
	if q.Get("starting_at") != "2026-10-14T00:00:00Z" || q.Get("ending_at") != "2026-10-15T00:00:00Z" ||
		q.Get("time_bucket_width") != "1d" || q.Get("group_by[]") != "api_key_id" || q.Get("limit") != "1000" ||
		strings.Join(q["api_key_ids[]"], ",") != "apikey_01GatewayCi,apikey_01Interactive" || q.Get("page") != "" {
		t.Errorf("page 1 query = %v", q)
	}
	if f.reqs[1].URL.Query().Get("page") != "page_abc123" {
		t.Errorf("page 2 query = %v", f.reqs[1].URL.Query())
	}
}

// Amounts are cents as decimal strings (the docs: "fractional cents (minor
// units)"); "250.000000" is $2.50, not $250. A key with no row costs 0.
func TestCostUnitsConvertedToUSD(t *testing.T) {
	c := serve(t, `{"data":[{"starting_at":"2026-10-14T00:00:00Z","ending_at":"2026-10-15T00:00:00Z",
		"group":{"api_key_id":"apikey_c"},"cost":{"currency":"USD","amount":"250.500000"}}],
		"data_refreshed_at":"2026-10-15T04:00:00Z","has_more":false,"next_page":null}`)
	got, err := c.DailyCost(bg, day14, map[string]string{"ci": "apikey_c", "interactive": "apikey_i"})
	if err != nil {
		t.Fatal(err)
	}
	if !near(got["ci"], 2.505) || got["interactive"] != 0 {
		t.Errorf("costs = %v, want ci 2.505 and interactive 0", got)
	}
}

// A day the export does not yet cover is an error, never a low figure.
func TestCostDayMustBeComplete(t *testing.T) {
	for refreshed, want := range map[string]string{
		`null`:                        "has landed yet",
		`"2026-10-14T23:59:59Z"`:      "complete only to 2026-10-14T23:59:59Z",
		`"yesterday"`:                 "unreadable data_refreshed_at",
		`"2026-10-15T00:00:00Z"`:      "",
		`"2026-10-15T00:30:00+01:00"`: "complete only to 2026-10-14T23:30:00Z", // an offset is read as UTC
	} {
		c := serve(t, `{"data":[],"data_refreshed_at":`+refreshed+`,"has_more":false,"next_page":null}`)
		_, err := c.DailyCost(bg, day14, map[string]string{"ci": "apikey_c"})
		if want == "" && err != nil || want != "" && (err == nil || !strings.Contains(err.Error(), want)) {
			t.Errorf("data_refreshed_at %s: err = %v, want %q", refreshed, err, want)
		}
	}
}

func TestCostRowsChecked(t *testing.T) {
	row := func(start, currency string) string {
		return `{"data":[{"starting_at":"` + start + `","group":{"api_key_id":"apikey_c"},"cost":{"currency":"` + currency +
			`","amount":"1"}}],"data_refreshed_at":"2026-10-15T04:00:00Z","has_more":false,"next_page":null}`
	}
	for name, tc := range map[string]struct{ body, want string }{
		"another day":      {row("2026-10-13T00:00:00Z", "USD"), "outside the requested day"},
		"another currency": {row("2026-10-14T00:00:00Z", "EUR"), `unexpected currency "EUR"`},
		"stuck paging": {`{"data":[],"data_refreshed_at":"2026-10-15T04:00:00Z","has_more":true,"next_page":null}`,
			"paging did not advance"},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := serve(t, tc.body).DailyCost(bg, day14, map[string]string{"ci": "apikey_c"})
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want %q", err, tc.want)
			}
		})
	}
}

// The docs: a cursor can expire when the data refreshes; the request is then
// a 410 and paging restarts from the first page.
func TestCostExpiredCursorRestarts(t *testing.T) {
	for name, tc := range map[string]struct {
		gone     int // how many page-2 requests answer 410
		requests int
		ok       bool
	}{
		"once":   {gone: 1, requests: 4, ok: true},
		"always": {gone: 99, requests: 6, ok: false}, // the first try and two restarts
	} {
		t.Run(name, func(t *testing.T) {
			var mu sync.Mutex
			n, gone := 0, 0
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				defer mu.Unlock()
				n++
				if r.URL.Query().Get("page") == "p2" {
					if gone < tc.gone {
						gone++
						http.Error(w, "gone", http.StatusGone)
						return
					}
					_, _ = w.Write([]byte(`{"data":[{"starting_at":"2026-10-14T00:00:00Z","group":{"api_key_id":"apikey_c"},
						"cost":{"currency":"USD","amount":"100"}}],"data_refreshed_at":"2026-10-15T04:00:00Z","has_more":false,"next_page":null}`))
					return
				}
				_, _ = w.Write([]byte(`{"data":[{"starting_at":"2026-10-14T00:00:00Z","group":{"api_key_id":"apikey_c"},
					"cost":{"currency":"USD","amount":"50"}}],"data_refreshed_at":"2026-10-15T04:00:00Z","has_more":true,"next_page":"p2"}`))
			}))
			defer srv.Close()
			c := &AdminClient{BaseURL: srv.URL, KeyFile: keyFile(t, fakeKey), HTTP: srv.Client()}
			got, err := c.DailyCost(bg, day14, map[string]string{"ci": "apikey_c"})
			mu.Lock()
			defer mu.Unlock()
			if n != tc.requests {
				t.Errorf("%d requests, want %d", n, tc.requests)
			}
			if tc.ok && (err != nil || !near(got["ci"], 1.5)) {
				t.Fatalf("got %v, err %v; want ci 1.5 counted once", got, err)
			}
			if !tc.ok && (err == nil || !strings.Contains(err.Error(), "HTTP 410")) {
				t.Fatalf("err = %v, want HTTP 410", err)
			}
		})
	}
}

type logSink struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *logSink) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func TestAdminKeyReadFromFileAndNeverLogged(t *testing.T) {
	sink := &logSink{}
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(sink, &slog.HandlerOptions{Level: slog.LevelDebug})))
	defer slog.SetDefault(old)

	// Right key from the file (trailing newline trimmed): works.
	c, _ := newAdmin(t)
	if _, err := c.KeyIDs(bg, []string{"luma-gateway-ci"}); err != nil {
		t.Fatal(err)
	}
	// The key is read per run: rewriting the file takes effect.
	if err := os.WriteFile(c.KeyFile, []byte("sk-ant-admin01-rotated"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := c.KeyIDs(bg, []string{"luma-gateway-ci"})
	if err == nil {
		t.Fatal("rotated key was not re-read")
	}
	// The fake echoes the offending key in its 401 body; no error carries it.
	if strings.Contains(err.Error(), "rotated") || strings.Contains(err.Error(), "sk-ant") {
		t.Errorf("error leaks the key: %v", err)
	}
	// A bad key file (path in error is fine, content is not).
	bad := &AdminClient{BaseURL: c.BaseURL, KeyFile: keyFile(t, "   "), HTTP: c.HTTP}
	if _, err := bad.KeyIDs(bg, []string{"luma-gateway-ci"}); err == nil {
		t.Error("an empty key file must fail")
	}
	if s := sink.buf.String(); strings.Contains(s, "sk-ant") || strings.Contains(s, "rotated") {
		t.Errorf("logs leak the key: %s", s)
	}
}
