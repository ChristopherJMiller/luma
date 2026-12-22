package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/prometheus/client_golang/prometheus"
	dto "github.com/prometheus/client_model/go"

	"github.com/ChristopherJMiller/luma/core/internal/config"
	"github.com/ChristopherJMiller/luma/core/internal/store"
	"github.com/ChristopherJMiller/luma/core/internal/store/storetest"
)

// The tokens the fake API server knows, and the ServiceAccounts they review
// as. Synthetic, but JWT-shaped: the middleware refuses anything else before
// any review.
const (
	conductorTok = "e30.conductor.c2ln"
	evalsTok     = "e30.evals.c2ln"
	reconcileTok = "e30.reconcile.c2ln"
	otherAudTok  = "e30.otherAudience.c2ln"
	conductorSA  = "system:serviceaccount:luma:luma-conductor"
	evalsSA      = "system:serviceaccount:luma:luma-evals"
	reconcileSA  = "system:serviceaccount:luma:luma-usage-reconcile"
)

const serveRegistry = `people:
  pers-erin:
    display_name: Synthetic Erin
    tier: family
    emails:
      mock: [erin@example.test]
`

// fakeKube is a TokenReview endpoint that records the audiences it is asked
// about. A token reviews as its ServiceAccount with the audience Core asked
// for, except otherAudTok, which answers another audience.
type fakeKube struct {
	srv *httptest.Server

	mu        sync.Mutex
	audiences [][]string
}

func newFakeKube(t *testing.T) *fakeKube {
	t.Helper()
	users := map[string]string{conductorTok: conductorSA, evalsTok: evalsSA, reconcileTok: reconcileSA, otherAudTok: evalsSA}
	f := &fakeKube{}
	f.srv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/apis/authentication.k8s.io/v1/tokenreviews" {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Spec struct {
				Token     string   `json:"token"`
				Audiences []string `json:"audiences"`
			} `json:"spec"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		f.mu.Lock()
		f.audiences = append(f.audiences, req.Spec.Audiences)
		f.mu.Unlock()
		status := map[string]any{"authenticated": false}
		if user, ok := users[req.Spec.Token]; ok {
			auds := req.Spec.Audiences
			if req.Spec.Token == otherAudTok {
				auds = []string{"some-other-audience"}
			}
			status = map[string]any{"authenticated": true, "audiences": auds, "user": map[string]any{
				"username": user, "extra": map[string]any{"authentication.kubernetes.io/pod-name": []string{"pod-x"}},
			}}
		}
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{"apiVersion": "authentication.k8s.io/v1", "kind": "TokenReview", "status": status})
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeKube) seen() [][]string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([][]string(nil), f.audiences...)
}

// env is a complete synthetic C6 environment for a public server at
// publicURL and the fake API server; PG* are placeholders (the tests pass
// their own store to newCore).
func env(t *testing.T, publicURL string, kube *fakeKube, over map[string]string) map[string]string {
	t.Helper()
	dir := t.TempDir()
	ca := filepath.Join(dir, "ca.crt")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: kube.srv.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	tok := filepath.Join(dir, "token")
	reg := filepath.Join(dir, "registry", "registry.yaml")
	webDir := filepath.Join(dir, "web")
	for p, body := range map[string]string{tok: "core-own-token\n", reg: serveRegistry, filepath.Join(webDir, "index.html"): "<!doctype html><title>Luma</title>"} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	u, err := url.Parse(kube.srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	e := map[string]string{
		"LUMA_PUBLIC_URL":            publicURL,
		"LUMA_OIDC_ISSUER":           "http://127.0.0.1:9/dex",
		"LUMA_OIDC_CLIENT_ID":        "luma-core",
		"LUMA_OIDC_CLIENT_SECRET":    "synthetic-client-secret",
		"LUMA_SESSION_SIGNING_KEY":   base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x5a}, 32)),
		"LUMA_INTERNAL_PRINCIPALS":   "conductor=" + conductorSA + ",evals=" + evalsSA + ",reconcile=" + reconcileSA,
		"LUMA_KUBE_CA_FILE":          ca,
		"LUMA_KUBE_TOKEN_FILE":       tok,
		"KUBERNETES_SERVICE_HOST":    u.Hostname(),
		"KUBERNETES_SERVICE_PORT":    u.Port(),
		"LUMA_CONFIG_DIR":            "../../../agents",
		"LUMA_REGISTRY_FILE":         reg,
		"LUMA_WEB_DIR":               webDir,
		"LUMA_TIMEZONE":              "America/Los_Angeles",
		"LUMA_WEBFETCH_DENY_DOMAINS": "example.com",
		"PGHOST":                     "unused", "PGPORT": "5432", "PGUSER": "unused", "PGPASSWORD": "unused", "PGSSLMODE": "disable",
	}
	for k, v := range over {
		e[k] = v
	}
	return e
}

// harness is a built Core with its public, internal and metrics handlers on
// test servers.
type harness struct {
	t        *testing.T
	st       *store.Store
	core     *core
	kube     *fakeKube
	public   string // the public server's URL, also its origin
	internal string
	metrics  string
}

func newHarness(t *testing.T, over map[string]string) *harness {
	t.Helper()
	h := &harness{t: t, st: storetest.New(t), kube: newFakeKube(t)}
	pub := httptest.NewUnstartedServer(nil)
	h.public = "http://" + pub.Listener.Addr().String()
	cfg, err := config.Load(mapEnv(env(t, h.public, h.kube, over)))
	if err != nil {
		t.Fatal(err)
	}
	rev, err := newReviewer(cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	h.core, err = newCore(ctx, cfg, h.st, rev)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = h.core.static.Close() })
	pub.Config.Handler = h.core.public
	pub.Start()
	t.Cleanup(pub.Close)
	in := httptest.NewServer(h.core.internal)
	t.Cleanup(in.Close)
	mx := httptest.NewServer(h.core.metrics)
	t.Cleanup(mx.Close)
	h.internal, h.metrics = in.URL, mx.URL
	return h
}

func mapEnv(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

type reply struct {
	status int
	body   string
}

func (h *harness) do(method, rawURL, body string, hdr map[string]string) reply {
	h.t.Helper()
	req, err := http.NewRequest(method, rawURL, strings.NewReader(body))
	if err != nil {
		h.t.Fatal(err)
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	return reply{resp.StatusCode, string(b)}
}

// cookie stores a web session for Erin, as a sign-in would.
func (h *harness) cookie() string {
	h.t.Helper()
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		h.t.Fatal(err)
	}
	sum := sha256.Sum256(raw)
	if err := h.st.CreateWebSession(context.Background(), store.WebSession{
		IDHash: sum[:], PersonID: "pers-erin", ConnectorID: "mock", Email: "erin@example.test", ExpiresAt: time.Now().Add(time.Hour),
	}); err != nil {
		h.t.Fatal(err)
	}
	return "luma_dev=" + base64.RawURLEncoding.EncodeToString(raw)
}

func value(t *testing.T, m prometheus.Metric) float64 {
	t.Helper()
	var d dto.Metric
	if err := m.Write(&d); err != nil {
		t.Fatal(err)
	}
	if d.Counter != nil {
		return d.Counter.GetValue()
	}
	return d.Gauge.GetValue()
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// wsHeaders are a WebSocket handshake's headers; the key is any 16 bytes.
func wsHeaders(origin string) map[string]string {
	return map[string]string{
		"Origin": origin, "Connection": "Upgrade", "Upgrade": "websocket",
		"Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": base64.StdEncoding.EncodeToString([]byte("synthetic-nonce!")),
	}
}

func TestServeWiresTimezone(t *testing.T) {
	h := newHarness(t, nil)
	ctx := t.Context()
	wsURL := "ws" + strings.TrimPrefix(h.internal, "http") + "/internal/v1/conductor"
	ws, resp, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + conductorTok}}})
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ws.CloseNow() }()
	eventually(t, "the conductor link", func() bool { return value(t, h.core.m.ConductorConnected) == 1 })

	hdr := map[string]string{"Origin": h.public, "Content-Type": "application/json", "Cookie": h.cookie()}
	r := h.do("POST", h.public+"/v1/sessions", `{"agent":"luma","params":{"tier":"fast"}}`, hdr)
	if r.status != http.StatusOK {
		t.Fatalf("create: %d %s", r.status, r.body)
	}
	var ses struct{ ID string }
	if err := json.Unmarshal([]byte(r.body), &ses); err != nil || ses.ID == "" {
		t.Fatalf("create body %s: %v", r.body, err)
	}
	msg := `{"type":"user.message","client_id":"0b8f2c1e-6a43-4d6e-9a65-3f1c2d4e5f60","content":[{"type":"text","text":"What time is it?"}],"attachment_ids":[]}`
	if r := h.do("POST", h.public+"/v1/sessions/"+ses.ID+"/events", msg, hdr); r.status != http.StatusOK {
		t.Fatalf("send: %d %s", r.status, r.body)
	}

	var openTZ string
	for {
		readCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		_, data, err := ws.Read(readCtx)
		cancel()
		if err != nil {
			t.Fatalf("reading the link: %v", err)
		}
		var f struct {
			Type      string `json:"type"`
			SessionID string `json:"session_id"`
			Spec      struct {
				Timezone string `json:"timezone"`
			} `json:"spec"`
			Content []struct {
				Type, Text string
			} `json:"content"`
		}
		if err := json.Unmarshal(data, &f); err != nil {
			t.Fatal(err)
		}
		switch f.Type {
		case "host.open":
			openTZ = f.Spec.Timezone
		case "turn.send":
			if openTZ != "America/Los_Angeles" {
				t.Errorf("host.open timezone = %q, want America/Los_Angeles", openTZ)
			}
			var text strings.Builder
			for _, b := range f.Content {
				text.WriteString(b.Text)
			}
			if !regexp.MustCompile(`<luma-now>\d{4}-\d\d-\d\d \(\w+\) \d\d:\d\d P[SD]T</luma-now>`).MatchString(text.String()) {
				t.Errorf("turn.send carries no Pacific <luma-now>: %q", text.String())
			}
			return
		}
	}
}

func TestUnsafeGuardOutsideAuth(t *testing.T) {
	h := newHarness(t, nil)
	body := `{"agent":"luma","params":{}}`
	if r := h.do("POST", h.public+"/v1/sessions", body, map[string]string{"Origin": "https://evil.example", "Content-Type": "application/json"}); r.status != http.StatusForbidden {
		t.Errorf("foreign Origin, no cookie: %d, want 403", r.status)
	}
	if r := h.do("POST", h.public+"/v1/sessions", body, map[string]string{"Origin": h.public, "Content-Type": "application/json"}); r.status != http.StatusUnauthorized {
		t.Errorf("public Origin, no cookie: %d, want 401", r.status)
	}
}

func TestOneOriginListForGuardAndBFF(t *testing.T) {
	h := newHarness(t, map[string]string{"LUMA_ALLOWED_ORIGINS": "https://a.example"})
	body := `{"agent":"luma","params":{}}`
	for origin, want := range map[string]int{
		"https://a.example": http.StatusUnauthorized, // past both Origin checks, then no cookie
		"https://b.example": http.StatusForbidden,
		h.public:            http.StatusForbidden, // the list replaces the default
	} {
		if r := h.do("POST", h.public+"/v1/sessions", body, map[string]string{"Origin": origin, "Content-Type": "application/json"}); r.status != want {
			t.Errorf("POST from %s: %d, want %d", origin, r.status, want)
		}
		if r := h.do("GET", h.public+"/v1/sessions/ses_x/stream", "", wsHeaders(origin)); r.status != want {
			t.Errorf("WS handshake from %s: %d, want %d", origin, r.status, want)
		}
	}
}

func TestReadyzFailsWithoutCatalog(t *testing.T) {
	h := newHarness(t, map[string]string{"LUMA_CONFIG_DIR": t.TempDir()})
	if r := h.do("GET", h.metrics+"/readyz", "", nil); r.status != http.StatusServiceUnavailable || r.body != "not ready: catalog\n" {
		t.Errorf("readyz without a catalog: %d %q, want 503 \"not ready: catalog\"", r.status, r.body)
	}
	if r := h.do("GET", h.metrics+"/healthz", "", nil); r.status != http.StatusOK {
		t.Errorf("healthz: %d, want 200 (alive, just not ready)", r.status)
	}
	good := newHarness(t, nil)
	if r := good.do("GET", good.metrics+"/readyz", "", nil); r.status != http.StatusOK || r.body != "ready\n" {
		t.Errorf("readyz with the catalog: %d %q", r.status, r.body)
	}
}

func TestInternalRoutesNotOnPublicPort(t *testing.T) {
	h := newHarness(t, nil)
	post := map[string]string{"Origin": h.public, "Content-Type": "application/json", "Authorization": "Bearer " + evalsTok}
	ws := wsHeaders(h.public)
	ws["Authorization"] = "Bearer " + conductorTok
	for _, c := range []struct {
		method, path string
		hdr          map[string]string
	}{
		{"GET", "/internal/v1/conductor", ws},
		{"GET", "/internal/v1/agents/luma/spec?tier=fast", map[string]string{"Authorization": "Bearer " + evalsTok}},
		{"POST", "/internal/v1/eval-runs", post},
		{"POST", "/internal/v1/usage-reconciliations", post},
	} {
		if r := h.do(c.method, h.public+c.path, `{}`, c.hdr); r.status != http.StatusNotFound {
			t.Errorf("public %s %s: %d, want 404", c.method, c.path, r.status)
		}
	}
	if r := h.do("GET", h.public+"/metrics", "", nil); strings.Contains(r.body, "luma_") {
		t.Errorf("public /metrics serves metrics")
	}
	for _, p := range []string{"/v1/me", "/auth/login", "/metrics", "/readyz", "/"} {
		if r := h.do("GET", h.internal+p, "", nil); r.status != http.StatusNotFound {
			t.Errorf("internal GET %s: %d, want 404", p, r.status)
		}
	}
}

func TestSpecEndpointRequiresEvalsPrincipal(t *testing.T) {
	h := newHarness(t, nil)
	spec := h.internal + "/internal/v1/agents/luma/spec?tier=fast"
	for tok, want := range map[string]int{"": http.StatusUnauthorized, conductorTok: http.StatusForbidden, reconcileTok: http.StatusForbidden} {
		hdr := map[string]string{}
		if tok != "" {
			hdr["Authorization"] = "Bearer " + tok
		}
		if r := h.do("GET", spec, "", hdr); r.status != want {
			t.Errorf("token %q: %d, want %d", tok, r.status, want)
		}
	}
	evals := map[string]string{"Authorization": "Bearer " + evalsTok}
	r := h.do("GET", spec, "", evals)
	if r.status != http.StatusOK {
		t.Fatalf("evals: %d %s", r.status, r.body)
	}
	var got struct {
		Agent struct {
			ID string `json:"id"`
		} `json:"agent"`
		HelperModel         string   `json:"helper_model"`
		Timezone            string   `json:"timezone"`
		WebfetchDenyDomains []string `json:"webfetch_deny_domains"`
	}
	if err := json.Unmarshal([]byte(r.body), &got); err != nil {
		t.Fatal(err)
	}
	if got.Agent.ID != "luma" || got.HelperModel != "claude-haiku-5-5" || got.Timezone != "America/Los_Angeles" ||
		fmt.Sprint(got.WebfetchDenyDomains) != "[example.com]" {
		t.Errorf("spec = %+v", got)
	}
	for path, want := range map[string]int{
		"/internal/v1/agents/nope/spec?tier=fast":        http.StatusNotFound,
		"/internal/v1/agents/luma/spec":                  http.StatusBadRequest,
		"/internal/v1/agents/luma/spec?tier=turbo":       http.StatusBadRequest,
		"/internal/v1/agents/deep-think/spec?tier=smart": http.StatusOK, // a subagent's golden tasks use it
	} {
		if r := h.do("GET", h.internal+path, "", evals); r.status != want {
			t.Errorf("%s: %d %s, want %d", path, r.status, r.body, want)
		}
	}
}

func TestInternalAudienceShared(t *testing.T) {
	h := newHarness(t, map[string]string{"LUMA_INTERNAL_AUDIENCE": "luma-test-audience"})
	spec := h.internal + "/internal/v1/agents/luma/spec?tier=fast"
	if r := h.do("GET", spec, "", map[string]string{"Authorization": "Bearer " + evalsTok}); r.status != http.StatusOK {
		t.Fatalf("evals: %d %s", r.status, r.body)
	}
	for _, auds := range h.kube.seen() {
		if fmt.Sprint(auds) != "[luma-test-audience]" {
			t.Errorf("the API server was asked about audiences %v, want [luma-test-audience]", auds)
		}
	}
	if r := h.do("GET", spec, "", map[string]string{"Authorization": "Bearer " + otherAudTok}); r.status != http.StatusUnauthorized {
		t.Errorf("a review answering another audience: %d, want 401", r.status)
	}
}

func TestAgentsReloadCounted(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "agents")
	if err := os.CopyFS(dir, os.DirFS("../../../agents")); err != nil {
		t.Fatal(err)
	}
	h := newHarness(t, map[string]string{"LUMA_CONFIG_DIR": dir})
	ok := h.core.m.AgentsReloadTotal.WithLabelValues("ok")
	bad := h.core.m.AgentsReloadTotal.WithLabelValues("error")
	ctx, cancel := context.WithCancel(t.Context())
	wait := h.core.background(ctx)
	t.Cleanup(func() { cancel(); wait() })

	// The watcher reloads once when its watches are in place.
	eventually(t, "the first reload", func() bool { return value(t, ok) == 1 })
	if err := os.WriteFile(filepath.Join(dir, "models.yaml"), []byte("helper_model: [\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the failed reload", func() bool { return value(t, bad) == 1 })
	if v := value(t, ok); v != 1 {
		t.Errorf("ok reloads = %v, want 1", v)
	}
	if r := h.do("GET", h.metrics+"/readyz", "", nil); r.status != http.StatusOK {
		t.Errorf("readyz after a bad reload: %d %q, want ready (the last good catalog is in force)", r.status, r.body)
	}
}

// freeAddrs returns n loopback addresses nothing listens on.
func freeAddrs(t *testing.T, n int) []string {
	t.Helper()
	var out []string
	var lns []net.Listener
	for range n {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		lns = append(lns, ln)
		out = append(out, ln.Addr().String())
	}
	for _, ln := range lns {
		_ = ln.Close()
	}
	return out
}

func listening(addr string) bool {
	c, err := net.DialTimeout("tcp", addr, 200*time.Millisecond)
	if err == nil {
		_ = c.Close()
	}
	return err == nil
}

func TestServeRefusesReviewerConfigError(t *testing.T) {
	kube := newFakeKube(t)
	addrs := freeAddrs(t, 4)
	listen := map[string]string{
		"LUMA_LISTEN": addrs[0], "LUMA_INTERNAL_LISTEN": addrs[1], "LUMA_METRICS_LISTEN": addrs[2], "LUMA_ADMIN_LISTEN": addrs[3],
	}
	for name, c := range map[string]struct {
		over map[string]string
		msg  string
	}{
		"unreadable CA": {map[string]string{"LUMA_KUBE_CA_FILE": filepath.Join(t.TempDir(), "missing.crt")}, "serve: internal auth: ca file unreadable\n"},
		"no API server": {map[string]string{"KUBERNETES_SERVICE_HOST": ""}, "serve: internal auth: internalauth: KUBERNETES_SERVICE_HOST/PORT unset\n"},
	} {
		t.Run(name, func(t *testing.T) {
			e := env(t, "https://luma.example.test", kube, listen)
			for k, v := range c.over {
				e[k] = v
			}
			code, out, errOut := runCmd(mapEnv(e), "serve")
			if code != 1 || out != "" || errOut != c.msg {
				t.Errorf("serve: exit %d, stdout %q, stderr %q; want 1 and %q", code, out, errOut, c.msg)
			}
			for _, a := range addrs {
				if listening(a) {
					t.Errorf("%s is listening; serve must stop before any listener", a)
				}
			}
		})
	}
}

func TestServeRefusesBadConfig(t *testing.T) {
	code, out, errOut := runCmd(noEnv, "serve")
	if code != 1 || out != "" || !strings.HasPrefix(errOut, "serve: config:\n") || !strings.Contains(errOut, "LUMA_PUBLIC_URL") {
		t.Errorf("serve with no env: exit %d, stdout %q, stderr %q", code, out, errOut)
	}
	if code, _, errOut := runCmd(noEnv, "serve", "extra"); code != 2 || !strings.HasPrefix(errOut, "usage: luma-core ") {
		t.Errorf("serve extra: exit %d, stderr %q", code, errOut)
	}
}

func TestConfigCheck(t *testing.T) {
	e := env(t, "https://luma.example.test", newFakeKube(t), nil)
	if code, out, errOut := runCmd(mapEnv(e), "config-check"); code != 0 || out != "config ok\n" || errOut != "" {
		t.Errorf("good env: exit %d, stdout %q, stderr %q", code, out, errOut)
	}
	e["LUMA_SESSION_SIGNING_KEY"] = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1}, 31))
	code, out, errOut := runCmd(mapEnv(e), "config-check")
	if code != 1 || out != "" || !strings.Contains(errOut, "LUMA_SESSION_SIGNING_KEY") {
		t.Errorf("short key: exit %d, stdout %q, stderr %q", code, out, errOut)
	}
}

// serve opens all four listeners, serves, and returns nil once ctx ends.
func TestServeListensAndStops(t *testing.T) {
	h := newHarness(t, nil)
	addrs := freeAddrs(t, 4)
	h.core.cfg.Listen, h.core.cfg.InternalListen, h.core.cfg.MetricsListen, h.core.cfg.AdminListen = addrs[0], addrs[1], addrs[2], addrs[3]
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- h.core.serve(ctx) }()
	eventually(t, "the listeners", func() bool {
		for _, a := range addrs {
			if !listening(a) {
				return false
			}
		}
		return true
	})
	if r := h.do("GET", "http://"+addrs[2]+"/healthz", "", nil); r.status != http.StatusOK || r.body != "ok\n" {
		t.Errorf("healthz: %d %q", r.status, r.body)
	}
	if r := h.do("GET", "http://"+addrs[0]+"/", "", nil); r.status != http.StatusOK || !strings.Contains(r.body, "<title>Luma</title>") {
		t.Errorf("public /: %d %q", r.status, r.body)
	}
	if r := h.do("GET", "http://"+addrs[3]+"/maintenance", "", nil); r.status != http.StatusOK {
		t.Errorf("admin status: %d %q", r.status, r.body)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("serve returned %v after the signal, want nil", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("serve did not stop")
	}
	for _, a := range addrs {
		if listening(a) {
			t.Errorf("%s still listening after shutdown", a)
		}
	}
}

// A taken port fails serve before any listener serves.
func TestServeRefusesTakenPort(t *testing.T) {
	h := newHarness(t, nil)
	taken, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = taken.Close() }()
	addrs := freeAddrs(t, 3)
	h.core.cfg.Listen, h.core.cfg.InternalListen, h.core.cfg.MetricsListen = addrs[0], taken.Addr().String(), addrs[1]
	h.core.cfg.AdminListen = addrs[2]
	err = h.core.serve(t.Context())
	if err == nil || !strings.Contains(err.Error(), "listen internal") {
		t.Fatalf("serve = %v, want a listen internal error", err)
	}
	for _, a := range addrs {
		if listening(a) {
			t.Errorf("%s is listening after the failed start", a)
		}
	}
}
