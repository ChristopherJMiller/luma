//go:build e2e

package e2e

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// The client's view of Core's API (C1). test/e2e cannot import Core's
// internal packages, so these are its own, with only the fields the tests
// read.

type session struct {
	ID        string  `json:"id"`
	RootID    string  `json:"root_id"`
	ParentID  *string `json:"parent_id"`
	ForkAt    *string `json:"fork_at_message_id"`
	Status    string  `json:"status"`
	Tainted   bool    `json:"tainted"`
	Incognito bool    `json:"incognito"`
}

type part struct {
	Type      string `json:"type"`
	Text      string `json:"text,omitempty"`
	ToolUseID string `json:"tool_use_id,omitempty"`
	Name      string `json:"name,omitempty"`
	Summary   string `json:"summary,omitempty"`
	Result    string `json:"result,omitempty"` // memory tools only: what the tool told the model
	IsError   bool   `json:"is_error,omitempty"`
	ID        string `json:"id,omitempty"`
	MediaType string `json:"media_type,omitempty"`
}

type message struct {
	ID        string  `json:"id"`
	SessionID string  `json:"session_id"`
	ParentID  *string `json:"parent_message_id"`
	Role      string  `json:"role"`
	Status    string  `json:"status"`
	ErrorCode *string `json:"error_code"`
	Content   []part  `json:"content"`
	Model     *string `json:"model"`
}

// text is the message's text parts, joined.
func (m message) text() string {
	var s []string
	for _, p := range m.Content {
		if p.Type == "text" {
			s = append(s, p.Text)
		}
	}
	return strings.Join(s, "")
}

func (m message) tools() []part {
	var ps []part
	for _, p := range m.Content {
		if p.Type == "tool" {
			ps = append(ps, p)
		}
	}
	return ps
}

type memoryWrite struct {
	ID        string `json:"id"`
	SessionID string `json:"session_id"`
	Op        string `json:"op"`
	Text      string `json:"text"`
	Untrusted bool   `json:"untrusted"`
	Status    string `json:"status"`
}

type profile struct {
	Content string        `json:"content"`
	Version int           `json:"version"`
	Pending []memoryWrite `json:"pending"`
}

type tree struct {
	Messages []struct {
		Message   message `json:"message"`
		SessionID string  `json:"session_id"`
	} `json:"messages"`
	HeadID        *string       `json:"head_id"`
	PendingWrites []memoryWrite `json:"pending_writes"`
}

// ofSession is the tree's messages of one session, in tree order.
func (tr tree) ofSession(id string) []message {
	var ms []message
	for _, m := range tr.Messages {
		if m.SessionID == id {
			ms = append(ms, m.Message)
		}
	}
	return ms
}

// frame is one WebSocket event (C1): the envelope, and the fields of every
// type the tests read.
type frame struct {
	ID        int64    `json:"id"`
	SessionID string   `json:"session_id"`
	Type      string   `json:"type"`
	Status    string   `json:"status,omitempty"`
	MessageID string   `json:"message_id,omitempty"`
	Text      string   `json:"text,omitempty"`
	Name      string   `json:"name,omitempty"`
	Summary   string   `json:"summary,omitempty"`
	Code      string   `json:"code,omitempty"`
	Message   *message `json:"message,omitempty"`
}

func (f frame) idle() bool { return f.Type == "session.status" && f.Status == "idle" }

func (f frame) String() string {
	s := fmt.Sprintf("%d:%s", f.ID, f.Type)
	if f.Status != "" {
		s += "(" + f.Status + ")"
	}
	return s
}

// client is a signed-in browser, minus the browser: a cookie jar, and the
// Origin Core requires on unsafe methods and the WebSocket.
type client struct {
	http *http.Client
	// setCookies records, per request path, the names of the cookies each
	// response set: the login walk's evidence.
	mu         sync.Mutex
	setCookies map[string][]string
}

type recordingTransport struct {
	base http.RoundTripper
	c    *client
}

func (r recordingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	resp, err := r.base.RoundTrip(req)
	if err == nil && req.URL.Host == mustHost(publicURL) {
		names := make([]string, 0, len(resp.Cookies()))
		for _, ck := range resp.Cookies() {
			names = append(names, ck.Name)
		}
		r.c.mu.Lock()
		r.c.setCookies[req.URL.Path] = append(r.c.setCookies[req.URL.Path], names...)
		r.c.mu.Unlock()
	}
	return resp, err
}

func mustHost(u string) string {
	p, err := url.Parse(u)
	if err != nil {
		panic(err)
	}
	return p.Host
}

// login signs the mock person in through Dex's mockCallback connector,
// which answers /auth with a redirect and no form, and returns the client.
func login(t *testing.T) *client {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	c := &client{setCookies: map[string][]string{}}
	c.http = &http.Client{Jar: jar, Transport: recordingTransport{base: transport(), c: c}}
	ctx, cancel := context.WithTimeout(h.ctx, time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, publicURL+"/auth/login", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		t.Fatalf("login walk: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Request.URL.String() != publicURL+"/" {
		t.Fatalf("login walk ended at %s with %d, want %s/ with 200", resp.Request.URL, resp.StatusCode, publicURL)
	}
	return c
}

func (c *client) cookiesSetBy(path string) []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.setCookies[path])
}

// do sends a request to Core with the Origin header and a JSON body (if
// in is non-nil), decodes a JSON answer into out (if non-nil), and returns
// the status and raw body.
func (c *client) do(t *testing.T, method, path string, in, out any) (int, []byte) {
	t.Helper()
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			t.Fatal(err)
		}
		body = bytes.NewReader(b)
	}
	ctx, cancel := context.WithTimeout(h.ctx, time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, publicURL+path, body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", publicURL)
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	return c.send(t, req, out)
}

func (c *client) send(t *testing.T, req *http.Request, out any) (int, []byte) {
	t.Helper()
	resp, err := c.http.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", req.Method, req.URL.Path, err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if out != nil && resp.StatusCode/100 == 2 {
		if err := json.Unmarshal(raw, out); err != nil {
			t.Fatalf("%s %s: %v: %s", req.Method, req.URL.Path, err, raw)
		}
	}
	return resp.StatusCode, raw
}

// ok is do, failing the test on any status but 200.
func (c *client) ok(t *testing.T, method, path string, in, out any) {
	t.Helper()
	if st, raw := c.do(t, method, path, in, out); st != http.StatusOK {
		t.Fatalf("%s %s = %d, want 200: %s", method, path, st, raw)
	}
}

func (c *client) newSession(t *testing.T) session {
	t.Helper()
	var s session
	c.ok(t, http.MethodPost, "/v1/sessions", map[string]any{"agent": "luma", "params": map[string]any{}}, &s)
	if s.ID == "" || s.Status != "idle" {
		t.Fatalf("new session = %+v", s)
	}
	return s
}

// sendMessage posts a user.message and returns the stored user message.
func (c *client) sendMessage(t *testing.T, sessionID, text string, attachments ...string) message {
	t.Helper()
	ev := map[string]any{"type": "user.message", "content": []map[string]string{{"type": "text", "text": text}}}
	if len(attachments) > 0 {
		ev["attachment_ids"] = attachments
	}
	var res struct {
		Message *message `json:"message"`
	}
	c.ok(t, http.MethodPost, "/v1/sessions/"+sessionID+"/events", ev, &res)
	if res.Message == nil || res.Message.Role != "user" {
		t.Fatalf("send: no user message in the answer: %+v", res)
	}
	return *res.Message
}

func (c *client) session(t *testing.T, id string) session {
	t.Helper()
	var s session
	c.ok(t, http.MethodGet, "/v1/sessions/"+id, nil, &s)
	return s
}

func (c *client) tree(t *testing.T, rootID string) tree {
	t.Helper()
	var tr tree
	c.ok(t, http.MethodGet, "/v1/sessions/"+rootID+"/tree", nil, &tr)
	return tr
}

func (c *client) profile(t *testing.T) profile {
	t.Helper()
	var p profile
	c.ok(t, http.MethodGet, "/v1/memory/profile", nil, &p)
	return p
}

// waitIdle polls the session until it is idle (or error) and returns it.
func (c *client) waitIdle(t *testing.T, id string) session {
	t.Helper()
	deadline := time.Now().Add(3 * time.Minute)
	for {
		s := c.session(t, id)
		if s.Status == "idle" || s.Status == "error" {
			return s
		}
		if time.Now().After(deadline) || h.ctx.Err() != nil {
			t.Fatalf("session %s still %s", id, s.Status)
		}
		time.Sleep(500 * time.Millisecond)
	}
}

// lastAssistant is the session's last assistant message in its tree.
func (c *client) lastAssistant(t *testing.T, s session) message {
	t.Helper()
	ms := c.tree(t, s.RootID).ofSession(s.ID)
	for i := len(ms) - 1; i >= 0; i-- {
		if ms[i].Role == "assistant" {
			return ms[i]
		}
	}
	t.Fatalf("session %s has no assistant message", s.ID)
	return message{}
}

// upload posts a file to /v1/attachments, as the PWA does.
func (c *client) upload(t *testing.T, filename, contentType string, data []byte) (int, []byte) {
	t.Helper()
	var body bytes.Buffer
	w := multipart.NewWriter(&body)
	hdr := make(map[string][]string)
	hdr["Content-Disposition"] = []string{fmt.Sprintf(`form-data; name="file"; filename=%q`, filename)}
	hdr["Content-Type"] = []string{contentType}
	pw, err := w.CreatePart(hdr)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pw.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(h.ctx, time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, publicURL+"/v1/attachments", &body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", publicURL)
	req.Header.Set("Content-Type", w.FormDataContentType())
	return c.send(t, req, nil)
}

// stream is one WebSocket on a session's events.
type stream struct {
	t    *testing.T
	conn *websocket.Conn
}

// dial opens the session's stream from event id since.
func (c *client) dial(t *testing.T, sessionID string, since int64) *stream {
	t.Helper()
	ctx, cancel := context.WithTimeout(h.ctx, 30*time.Second)
	defer cancel()
	u := strings.Replace(publicURL, "http://", "ws://", 1) + fmt.Sprintf("/v1/sessions/%s/stream?since=%d", sessionID, since)
	// No client timeout: the socket outlives one request.
	hc := &http.Client{Jar: c.http.Jar, Transport: transport()}
	conn, resp, err := websocket.Dial(ctx, u, &websocket.DialOptions{HTTPClient: hc, HTTPHeader: http.Header{"Origin": {publicURL}}})
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		st := 0
		if resp != nil {
			st = resp.StatusCode
		}
		t.Fatalf("dial %s: %v (status %d)", u, err, st)
	}
	conn.SetReadLimit(4 << 20)
	s := &stream{t: t, conn: conn}
	t.Cleanup(s.close)
	return s
}

func (s *stream) close() { _ = s.conn.Close(websocket.StatusNormalClosure, "") }

// next reads one frame.
func (s *stream) next(timeout time.Duration) (frame, error) {
	ctx, cancel := context.WithTimeout(h.ctx, timeout)
	defer cancel()
	typ, b, err := s.conn.Read(ctx)
	if err != nil {
		return frame{}, err
	}
	if typ != websocket.MessageText {
		return frame{}, fmt.Errorf("binary frame (%d bytes)", len(b))
	}
	var f frame
	if err := json.Unmarshal(b, &f); err != nil {
		return frame{}, fmt.Errorf("%w: %s", err, b)
	}
	return f, nil
}

// until reads frames up to and including the first for which stop is true.
func (s *stream) until(stop func(frame) bool) []frame {
	s.t.Helper()
	var fs []frame
	deadline := time.Now().Add(3 * time.Minute)
	for {
		f, err := s.next(time.Until(deadline))
		if err != nil {
			s.t.Fatalf("stream: %v after %v", err, fs)
		}
		fs = append(fs, f)
		if stop(f) {
			return fs
		}
	}
}

// ---- the fake's records ----

// record is one request fakeanthropic received.
type record struct {
	Seq       int         `json:"seq"`
	Method    string      `json:"method"`
	Path      string      `json:"path"`
	Header    http.Header `json:"header"`
	BindingOK bool        `json:"binding_ok"`
	Host      string      `json:"host"`
	Body      []byte      `json:"-"`
}

func (r record) main() bool {
	return strings.HasPrefix(r.Path, "/v1/messages") && !strings.HasPrefix(r.Path, "/v1/messages/count_tokens") &&
		r.Header.Get("X-Claude-Code-Request-Class") == "main"
}

// records reads every request the fake recorded, streamed out of its
// records sidecar (the fake's image has no shell or tar).
func records(t *testing.T) []record {
	t.Helper()
	ctx, cancel := context.WithTimeout(h.ctx, time.Minute)
	defer cancel()
	out, err := h.exec(ctx, nil, "kubectl", "--kubeconfig", h.kubeconfig, "--namespace", namespace,
		"exec", "deployment/fakeanthropic", "-c", "records", "--", "tar", "-C", "/records", "-cf", "-", ".")
	if err != nil {
		t.Fatalf("reading the fake's records: %v", err)
	}
	bySeq := map[string]*record{}
	tr := tar.NewReader(bytes.NewReader(out))
	for {
		hd, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		name := strings.TrimPrefix(hd.Name, "./")
		seq, kind, ok := strings.Cut(name, ".")
		if !ok || hd.Typeflag != tar.TypeReg {
			continue
		}
		b, err := io.ReadAll(tr)
		if err != nil {
			t.Fatal(err)
		}
		r := bySeq[seq]
		if r == nil {
			r = &record{}
			bySeq[seq] = r
		}
		switch kind {
		case "body":
			r.Body = b
		case "meta.json":
			body := r.Body
			if err := json.Unmarshal(b, r); err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			r.Body = body
		}
	}
	rs := make([]record, 0, len(bySeq))
	for _, r := range bySeq {
		rs = append(rs, *r)
	}
	slices.SortFunc(rs, func(a, b record) int { return a.Seq - b.Seq })
	return rs
}

// mainWith is the fake's main-class Messages requests whose body holds the
// marker.
func mainWith(rs []record, marker string) []record {
	var out []record
	for _, r := range rs {
		if r.main() && bytes.Contains(r.Body, []byte(marker)) {
			out = append(out, r)
		}
	}
	return out
}

// apiRequest is the part of a Messages request body the tests read.
type apiRequest struct {
	Messages []struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	} `json:"messages"`
}

type apiBlock struct {
	Type      string `json:"type"`
	Text      string `json:"text"`
	Signature string `json:"signature"`
	Source    struct {
		Type      string `json:"type"`
		MediaType string `json:"media_type"`
		Data      string `json:"data"`
	} `json:"source"`
	Content json.RawMessage `json:"content"`
}

// blocks is a message's content as blocks (a string is one text block).
func blocks(t *testing.T, raw json.RawMessage) []apiBlock {
	t.Helper()
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return []apiBlock{{Type: "text", Text: s}}
	}
	var bs []apiBlock
	if err := json.Unmarshal(raw, &bs); err != nil {
		t.Fatalf("content: %v", err)
	}
	return bs
}

func parseRequest(t *testing.T, r record) apiRequest {
	t.Helper()
	var req apiRequest
	if err := json.Unmarshal(r.Body, &req); err != nil {
		t.Fatalf("request %d: %v", r.Seq, err)
	}
	return req
}

// toolResult is one tool_result block of a request's last user message.
type toolResult struct {
	ID      string
	IsError bool
	Text    string
}

// lastToolResults is the tool results the request's last user message
// carries, in order.
func lastToolResults(t *testing.T, r record) []toolResult {
	t.Helper()
	req := parseRequest(t, r)
	for i := len(req.Messages) - 1; i >= 0; i-- {
		if req.Messages[i].Role != "user" {
			continue
		}
		var out []toolResult
		var raw []struct {
			Type      string          `json:"type"`
			ToolUseID string          `json:"tool_use_id"`
			IsError   bool            `json:"is_error"`
			Content   json.RawMessage `json:"content"`
		}
		if json.Unmarshal(req.Messages[i].Content, &raw) != nil {
			return nil
		}
		for _, b := range raw {
			if b.Type != "tool_result" {
				continue
			}
			var text []string
			for _, c := range blocks(t, b.Content) {
				text = append(text, c.Text)
			}
			out = append(out, toolResult{ID: b.ToolUseID, IsError: b.IsError, Text: strings.Join(text, "\n")})
		}
		return out
	}
	return nil
}

// waitMain waits until the fake has seen at least n main requests holding
// the marker, and returns them.
func waitMain(t *testing.T, marker string, n int) []record {
	t.Helper()
	deadline := time.Now().Add(2 * time.Minute)
	for {
		if rs := mainWith(records(t), marker); len(rs) >= n {
			return rs
		}
		if time.Now().After(deadline) || h.ctx.Err() != nil {
			t.Fatalf("the fake never saw %d main requests with %s", n, marker)
		}
		time.Sleep(time.Second)
	}
}

// ---- pods, metrics and logs ----

// probeOpts describe a one-off curl pod (probe).
type probeOpts struct {
	// serviceAccount runs the pod as that ServiceAccount, with its
	// Core-audience token at /var/run/secrets/luma/core/token, as the
	// chart's luma.coreTokenVolume mounts it. Empty: no token at all.
	serviceAccount string
	// gatewayTokens puts the luma-internal Secret's two bearers in the
	// environment as GATEWAY_TOKEN_INTERACTIVE and GATEWAY_TOKEN_CI, so
	// they never appear on a command line.
	gatewayTokens bool
	// script runs under sh -c. It should end in `true`: the test reads its
	// output, not its exit status.
	script string
}

// coreTokenPath is where a probe's Core-audience token is mounted.
const coreTokenPath = "/var/run/secrets/luma/core/token"

// probe runs a curl pod in the e2e namespace, restricted and as uid 65532,
// and returns its output.
func probe(t *testing.T, name string, o probeOpts) string {
	t.Helper()
	suffix, err := randomHex(3)
	if err != nil {
		t.Fatal(err)
	}
	container := map[string]any{
		"name": "probe", "image": curlImage, "command": []string{"sh", "-c", o.script},
		"securityContext": map[string]any{"allowPrivilegeEscalation": false, "readOnlyRootFilesystem": true, "capabilities": map[string]any{"drop": []string{"ALL"}}},
	}
	spec := map[string]any{
		"automountServiceAccountToken": false,
		"enableServiceLinks":           false,
		"securityContext":              map[string]any{"runAsNonRoot": true, "runAsUser": 65532, "runAsGroup": 65532, "seccompProfile": map[string]any{"type": "RuntimeDefault"}},
		"containers":                   []any{container},
	}
	if o.serviceAccount != "" {
		spec["serviceAccountName"] = o.serviceAccount
		spec["volumes"] = []any{map[string]any{"name": "core-token", "projected": map[string]any{"sources": []any{
			map[string]any{"serviceAccountToken": map[string]any{"audience": "luma-core-internal", "expirationSeconds": 600, "path": "token"}},
		}}}}
		container["volumeMounts"] = []any{map[string]any{"name": "core-token", "mountPath": "/var/run/secrets/luma/core", "readOnly": true}}
	}
	if o.gatewayTokens {
		var env []any
		for _, k := range []string{"GATEWAY_TOKEN_INTERACTIVE", "GATEWAY_TOKEN_CI"} {
			env = append(env, map[string]any{"name": k, "valueFrom": map[string]any{"secretKeyRef": map[string]any{"name": "luma-internal", "key": k}}})
		}
		container["env"] = env
	}
	overrides, err := json.Marshal(map[string]any{"spec": spec})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(h.ctx, 3*time.Minute)
	defer cancel()
	// Not `kubectl run --rm -i`: its attach can end before the last of a
	// short-lived container's output arrives. On CI it once dropped a probe's
	// final two sections, which smokescreen's log shows it had answered. So
	// the pod runs to its end, and then its whole log is read.
	pod := name + "-" + suffix
	if _, err := h.kubectl(ctx, "run", pod, "--restart=Never", "--image="+curlImage, "--overrides="+string(overrides)); err != nil {
		t.Fatal(err)
	}
	defer func() {
		dctx, dcancel := context.WithTimeout(h.ctx, 30*time.Second)
		defer dcancel()
		if _, err := h.kubectl(dctx, "delete", "pod", pod, "--wait=false", "--ignore-not-found"); err != nil {
			t.Logf("deleting probe pod %s: %v", pod, err)
		}
	}()
	phase := ""
	for phase != "Succeeded" && phase != "Failed" {
		select {
		case <-ctx.Done():
			t.Fatalf("probe pod %s is still %q after 3m", pod, phase)
		case <-time.After(time.Second):
		}
		out, err := h.kubectl(ctx, "get", "pod", pod, "-o", "jsonpath={.status.phase}")
		if err != nil {
			t.Fatal(err)
		}
		phase = strings.TrimSpace(out)
	}
	out, err := h.kubectl(ctx, "logs", pod)
	if err != nil {
		t.Fatal(err)
	}
	if phase == "Failed" {
		t.Fatalf("probe pod %s exited non-zero:\n%s", pod, out)
	}
	return out
}

// sections splits a probe's output at its "== <label>" lines.
func sections(out string) map[string]string {
	m := map[string]string{}
	label := ""
	for line := range strings.SplitSeq(out, "\n") {
		if l, ok := strings.CutPrefix(line, "== "); ok {
			label = l
			continue
		}
		m[label] += line + "\n"
	}
	return m
}

// metricsPorts is the component and metrics port behind each Service the
// tests read metrics from.
var metricsPorts = map[string]struct {
	component string
	port      int
}{
	"luma-conductor":  {"conductor", 9091},
	"luma-egress-web": {"egress-web", 9810},
}

// metrics reads the metrics of the pod behind a Service through the API
// server's pod proxy. Not the Service's: a conductor relinking after a
// Core restart is not Ready, so its Service has no endpoint.
func metrics(t *testing.T, service string) string {
	t.Helper()
	p, ok := metricsPorts[service]
	if !ok {
		t.Fatalf("no metrics port for %s", service)
	}
	ctx, cancel := context.WithTimeout(h.ctx, 2*time.Minute)
	defer cancel()
	var pod string
	eventually(t, time.Minute, "one running "+p.component+" pod", func() bool {
		pod = podOf(t, ctx, p.component)
		return pod != ""
	})
	out, err := h.kubectl(ctx, "get", "--raw", fmt.Sprintf("/api/v1/namespaces/%s/pods/%s:%d/proxy/metrics", namespace, strings.TrimPrefix(pod, "pod/"), p.port))
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// metricSum sums the samples of the named metric whose labels hold every
// one of labels (each `k="v"`).
func metricSum(text, name string, labels ...string) float64 {
	var sum float64
	for line := range strings.SplitSeq(text, "\n") {
		if line == "" || line[0] == '#' {
			continue
		}
		sp := strings.LastIndexByte(line, ' ')
		if sp < 0 {
			continue
		}
		series, value := line[:sp], line[sp+1:]
		n, lbl, _ := strings.Cut(series, "{")
		if n != name || !all(labels, func(l string) bool { return strings.Contains(lbl, l) }) {
			continue
		}
		if v, err := strconv.ParseFloat(value, 64); err == nil {
			sum += v
		}
	}
	return sum
}

func all[T any](xs []T, f func(T) bool) bool {
	for _, x := range xs {
		if !f(x) {
			return false
		}
	}
	return true
}

// egressRequests counts the requests smokescreen has decided on: every one
// gets one ACL decision (acl_allow, acl_deny or acl_report).
func egressRequests(t *testing.T) float64 {
	t.Helper()
	m := metrics(t, "luma-egress-web")
	return metricSum(m, "acl_allow") + metricSum(m, "acl_deny") + metricSum(m, "acl_report")
}

// egressDecision is one of smokescreen's CANONICAL-PROXY-DECISION lines:
// host and verdict only.
type egressDecision struct {
	Msg   string    `json:"msg"`
	Host  string    `json:"requested_host"`
	Allow bool      `json:"allow"`
	Type  string    `json:"proxy_type"`
	Start time.Time `json:"start_time"`
}

// egressDecisions is smokescreen's decisions on requests that started at or
// after since.
func egressDecisions(t *testing.T, since time.Time) []egressDecision {
	t.Helper()
	ctx, cancel := context.WithTimeout(h.ctx, time.Minute)
	defer cancel()
	out, err := h.kubectl(ctx, "logs", "deployment/luma-egress-web", "--tail=-1")
	if err != nil {
		t.Fatal(err)
	}
	var ds []egressDecision
	for line := range strings.SplitSeq(out, "\n") {
		var d egressDecision
		if json.Unmarshal([]byte(line), &d) != nil || d.Msg != "CANONICAL-PROXY-DECISION" || d.Start.Before(since) {
			continue
		}
		ds = append(ds, d)
	}
	return ds
}

// eventually polls cond every second until it holds, or fails the test
// after timeout.
func eventually(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !cond() {
		if time.Now().After(deadline) || h.ctx.Err() != nil {
			t.Fatalf("timed out after %s waiting for %s", timeout, what)
		}
		time.Sleep(time.Second)
	}
}

// lumaPodLogs is the release's pods: name to all their containers' logs.
func lumaPodLogs(t *testing.T) map[string]string {
	t.Helper()
	ctx, cancel := context.WithTimeout(h.ctx, 2*time.Minute)
	defer cancel()
	names, err := h.kubectl(ctx, "get", "pods", "-l", "app.kubernetes.io/instance="+release, "-o", "name")
	if err != nil {
		t.Fatal(err)
	}
	logs := map[string]string{}
	for _, p := range strings.Fields(names) {
		out, err := h.kubectl(ctx, "logs", p, "--all-containers", "--tail=-1")
		if err != nil {
			t.Fatal(err)
		}
		logs[p] = out
	}
	return logs
}

// linkUp waits until Core's conductor link is up again, after a restart of
// either: a turn completes. Until then a turn fails as
// conductor_restarted before any model request, so a script step is used
// only by the turn that completes. It returns the session and the reply.
func linkUp(t *testing.T, c *client, text string, want string) (session, message) {
	t.Helper()
	start := time.Now()
	for attempt := 1; ; attempt++ {
		s := c.newSession(t)
		c.sendMessage(t, s.ID, text)
		c.waitIdle(t, s.ID)
		m := c.lastAssistant(t, s)
		if m.Status == "complete" && m.text() == want {
			t.Logf("a turn completed after %s (attempt %d)", time.Since(start).Round(time.Second), attempt)
			return s, m
		}
		if m.ErrorCode == nil || *m.ErrorCode != "conductor_restarted" {
			t.Fatalf("attempt %d: assistant message %s is %s with error %v, want complete or conductor_restarted", attempt, m.ID, m.Status, errCode(m))
		}
		if time.Since(start) > 90*time.Second {
			t.Fatalf("no turn completed within 90 s (%d attempts)", attempt)
		}
		time.Sleep(2 * time.Second)
	}
}

func errCode(m message) string {
	if m.ErrorCode == nil {
		return "none"
	}
	return *m.ErrorCode
}
