//go:build e2e

package e2e

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/ChristopherJMiller/luma/test/fakeanthropic"
)

// Task 28b: failure handling, budget and logs on the cluster. Each test that
// restarts or stops a component leaves it serving turns again.

// searchLimit is the WebSearch cap's denial (conductor/src/hooks.ts), with
// the luma agent's web_search_per_turn. The CLI puts it in the tool result
// as "PreToolUse:WebSearch hook error: <reason>".
const searchLimit = "Web search limit reached for this turn (3)"

// TestFourthWebSearchDenied: the turn's fourth WebSearch is refused by the
// hook, after three that ran (web_search_per_turn: 3).
func TestFourthWebSearchDenied(t *testing.T) {
	h.diagnose(t)
	denied0 := metricSum(metrics(t, "luma-conductor"), "luma_conductor_web_search_denied_total", `scope="turn"`)
	c := login(t)
	s := c.newSession(t)
	c.sendMessage(t, s.ID, "Search four times. [[fake:fourth-search]]")
	c.waitIdle(t, s.ID)
	m := c.lastAssistant(t, s)
	if m.Status != "complete" || m.text() != "Three searches were enough." {
		t.Fatalf("assistant message %s is %s: %q", m.ID, m.Status, m.text())
	}
	tools := m.tools()
	if len(tools) != 4 {
		t.Fatalf("tools = %+v, want four WebSearch calls", tools)
	}
	for i, p := range tools {
		if p.Name != "WebSearch" || p.IsError != (i == 3) {
			t.Errorf("tool %d = %s, is_error %v; want WebSearch, failed only for the fourth", i, p.Name, p.IsError)
		}
	}
	rs := records(t)
	turn := mainWith(rs, "[[fake:fourth-search]]")
	if len(turn) != 5 {
		t.Fatalf("the fake saw %d main requests for the turn, want 5", len(turn))
	}
	last := lastToolResults(t, turn[4])
	if len(last) != 1 || !last[0].IsError || !strings.Contains(last[0].Text, searchLimit) {
		t.Fatalf("the fourth search's tool result is %+v, want the turn cap's denial", last)
	}
	searches := 0
	for _, r := range rs {
		if !r.main() && strings.HasPrefix(r.Path, "/v1/messages") && bytes.Contains(r.Body, []byte("[[fake:fourth-search-results]]")) {
			searches++
		}
	}
	if searches != 3 {
		t.Errorf("the fake ran %d searches, want 3", searches)
	}
	if d := metricSum(metrics(t, "luma-conductor"), "luma_conductor_web_search_denied_total", `scope="turn"`) - denied0; d != 1 {
		t.Errorf(`luma_conductor_web_search_denied_total{scope="turn"} rose by %v, want 1`, d)
	}
}

// podOf is the name of the release's one pod of a component.
func podOf(t *testing.T, ctx context.Context, component string) string {
	t.Helper()
	out, err := h.kubectl(ctx, "get", "pods", "-l", "app.kubernetes.io/instance="+release+",app.kubernetes.io/component="+component,
		"--field-selector=status.phase=Running", "-o", "name")
	if err != nil {
		t.Fatal(err)
	}
	if f := strings.Fields(out); len(f) == 1 {
		return f[0]
	}
	return ""
}

// restarted waits until a new pod of the component, not old, runs and its
// log holds line (its link to the other side is up).
func restarted(t *testing.T, ctx context.Context, component, old, line string) {
	t.Helper()
	eventually(t, 3*time.Minute, component+" to come back with "+line, func() bool {
		p := podOf(t, ctx, component)
		if p == "" || p == old {
			return false
		}
		logs, err := h.kubectl(ctx, "logs", p, "--tail=-1")
		return err == nil && strings.Contains(logs, line)
	})
}

// held sends text, whose script holds its reply open, and waits until the
// fake has the turn's request.
func held(t *testing.T, c *client, s session, text, marker string) {
	t.Helper()
	c.sendMessage(t, s.ID, text)
	waitMain(t, marker, 1)
	if got := c.session(t, s.ID); got.Status != "running" {
		t.Fatalf("session %s is %s while its turn is held, want running", s.ID, got.Status)
	}
}

// TestConductorRestartMidTurn: the conductor dies under a running turn. The
// client gets error{conductor_restarted}; the session's next message runs
// on a resumed CLI whose request carries the conversation so far, its
// thinking accepted by the binding check.
func TestConductorRestartMidTurn(t *testing.T) {
	h.diagnose(t)
	ctx, cancel := context.WithTimeout(h.ctx, 8*time.Minute)
	defer cancel()
	c := login(t)
	s := c.newSession(t)
	c.sendMessage(t, s.ID, "First question. [[fake:conductor-restart]]")
	c.waitIdle(t, s.ID)
	if m := c.lastAssistant(t, s); m.Status != "complete" {
		t.Fatalf("the first turn ended %s", m.Status)
	}

	ws := c.dial(t, s.ID, 0)
	defer ws.close()
	held(t, c, s, "Second question. [[fake:conductor-restart-held]]", "[[fake:conductor-restart-held]]")
	old := podOf(t, ctx, "conductor")
	if _, err := h.kubectl(ctx, "delete", old, "--wait=false"); err != nil {
		t.Fatal(err)
	}
	errs := ws.until(func(f frame) bool { return f.Type == "error" })
	if e := errs[len(errs)-1]; e.Code != "conductor_restarted" {
		t.Fatalf("error frame %s, want conductor_restarted", e)
	}
	ws.until(frame.idle)
	if m := c.lastAssistant(t, s); m.Status != "error" || errCode(m) != "conductor_restarted" {
		t.Fatalf("the held turn's message is %s with error %s, want error conductor_restarted", m.Status, errCode(m))
	}

	restarted(t, ctx, "conductor", old, `"msg":"core link up"`)
	c.sendMessage(t, s.ID, "Third question. [[fake:conductor-restart-next]]")
	c.waitIdle(t, s.ID)
	m := c.lastAssistant(t, s)
	if m.Status != "complete" || m.text() != "The answer after the restart." {
		t.Fatalf("the turn after the restart is %s: %q", m.Status, m.text())
	}
	rs := mainWith(records(t), "[[fake:conductor-restart-next]]")
	if len(rs) != 1 {
		t.Fatalf("the fake saw %d main requests with the third question, want 1", len(rs))
	}
	r := rs[0]
	if !r.BindingOK {
		t.Fatalf("request %d failed the binding check", r.Seq)
	}
	// The conversation so far, in order: the first question, its answer
	// with its signed thinking, then the third question.
	var seen []string
	for _, msg := range parseRequest(t, r).Messages {
		for _, b := range blocks(t, msg.Content) {
			switch {
			case b.Type == "thinking" && b.Signature != "":
				seen = append(seen, msg.Role+":thinking")
			case b.Type == "text" && strings.Contains(b.Text, "[[fake:conductor-restart]]"):
				seen = append(seen, msg.Role+":first")
			case b.Type == "text" && b.Text == "The first answer, before the restart.":
				seen = append(seen, msg.Role+":answer")
			case b.Type == "text" && strings.Contains(b.Text, "[[fake:conductor-restart-held]]"):
				seen = append(seen, msg.Role+":second")
			case b.Type == "text" && strings.Contains(b.Text, "[[fake:conductor-restart-next]]"):
				seen = append(seen, msg.Role+":third")
			}
		}
	}
	if !subsequence(seen, []string{"user:first", "assistant:thinking", "assistant:answer", "user:third"}) {
		t.Fatalf("the resumed request's history is %v", seen)
	}
	t.Logf("the resumed request's history: %v", seen)
}

// TestCoreRestartSweepsRunningTurn: Core restarts under a running turn. The
// new Core's startup sweep settles the turn as conductor_restarted and the
// session as idle, and the session takes its next message.
func TestCoreRestartSweepsRunningTurn(t *testing.T) {
	h.diagnose(t)
	ctx, cancel := context.WithTimeout(h.ctx, 8*time.Minute)
	defer cancel()
	c := login(t)
	s := c.newSession(t)
	held(t, c, s, "Hold on. [[fake:core-restart-held]]", "[[fake:core-restart-held]]")
	old := podOf(t, ctx, "core")
	if _, err := h.kubectl(ctx, "delete", old, "--wait=false"); err != nil {
		t.Fatal(err)
	}
	restarted(t, ctx, "core", old, "link: conductor connected")
	newCore := podOf(t, ctx, "core")
	logs, err := h.kubectl(ctx, "logs", newCore, "--tail=-1")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(logs, "INFO sessions: startup sweep running=") {
		t.Errorf("the new Core never logged its startup sweep")
	}
	if err := h.ready(ctx); err != nil {
		t.Fatal(err)
	}
	c = login(t)
	if got := c.waitIdle(t, s.ID); got.Status != "idle" {
		t.Fatalf("session %s is %s after the sweep, want idle", s.ID, got.Status)
	}
	if m := c.lastAssistant(t, s); m.Status != "error" || errCode(m) != "conductor_restarted" {
		t.Fatalf("the swept turn's message is %s with error %s, want error conductor_restarted", m.Status, errCode(m))
	}
	c.sendMessage(t, s.ID, "And now? [[fake:core-restart-next]]")
	c.waitIdle(t, s.ID)
	if m := c.lastAssistant(t, s); m.Status != "complete" || m.text() != "Answered after the sweep." {
		t.Fatalf("the turn after the sweep is %s with error %s: %q", m.Status, errCode(m), m.text())
	}
	if n := len(mainWith(records(t), "[[fake:core-restart-next]]")); n != 1 {
		t.Logf("the turn after the sweep was answered by the held turn's script (the CLI merged the two user messages): %d requests with its own marker", n)
	}
}

// TestEvictThenResumeUnderRestrictedPod: a host idle for idleMinutes (1 in
// e2e) closes; the session's next message resumes the CLI from the session
// store, and its request repeats the evicted CLI's prefix (system, tools,
// first message) exactly. The conductor runs with a read-only root
// filesystem and /var/lib/luma its only writable mount, so the CLI wrote
// nowhere else.
func TestEvictThenResumeUnderRestrictedPod(t *testing.T) {
	h.diagnose(t)
	ctx, cancel := context.WithTimeout(h.ctx, 6*time.Minute)
	defer cancel()
	if _, err := h.kubectl(ctx, "rollout", "status", "deployment/luma-conductor", "--timeout", rolloutTimeout.String()); err != nil {
		t.Fatal(err)
	}
	var pod struct {
		Spec struct {
			Containers []struct {
				Name            string `json:"name"`
				SecurityContext struct {
					ReadOnlyRootFilesystem *bool `json:"readOnlyRootFilesystem"`
				} `json:"securityContext"`
				VolumeMounts []struct {
					MountPath string `json:"mountPath"`
					ReadOnly  bool   `json:"readOnly"`
				} `json:"volumeMounts"`
			} `json:"containers"`
		} `json:"spec"`
	}
	raw, err := h.kubectl(ctx, "get", podOf(t, ctx, "conductor"), "-o", "json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(raw), &pod); err != nil {
		t.Fatal(err)
	}
	for _, ct := range pod.Spec.Containers {
		if ro := ct.SecurityContext.ReadOnlyRootFilesystem; ro == nil || !*ro {
			t.Errorf("container %s: the root filesystem is not read-only", ct.Name)
		}
		for _, vm := range ct.VolumeMounts {
			if !vm.ReadOnly && vm.MountPath != "/var/lib/luma" {
				t.Errorf("container %s: %s is writable; only /var/lib/luma may be", ct.Name, vm.MountPath)
			}
		}
	}

	c := login(t)
	s := c.newSession(t)
	c.sendMessage(t, s.ID, "Before. [[fake:evict]]")
	c.waitIdle(t, s.ID)
	if m := c.lastAssistant(t, s); m.Status != "complete" || m.text() != "Before the eviction." {
		t.Fatalf("the first turn is %s: %q", m.Status, m.text())
	}
	resumes0 := metricSum(metrics(t, "luma-conductor"), "luma_conductor_cli_spawns_total", `reason="resume"`)
	eventually(t, 3*time.Minute, "every host to close as idle", func() bool {
		return metricSum(metrics(t, "luma-conductor"), "luma_conductor_hosts") == 0
	})
	c.sendMessage(t, s.ID, "After. [[fake:evict]]")
	c.waitIdle(t, s.ID)
	if m := c.lastAssistant(t, s); m.Status != "complete" || m.text() != "After the eviction." {
		t.Fatalf("the turn after the eviction is %s with error %s: %q", m.Status, errCode(m), m.text())
	}
	if d := metricSum(metrics(t, "luma-conductor"), "luma_conductor_cli_spawns_total", `reason="resume"`) - resumes0; d != 1 {
		t.Errorf("luma_conductor_cli_spawns_total{reason=\"resume\"} rose by %v, want 1", d)
	}
	rs := mainWith(records(t), "[[fake:evict]]")
	if len(rs) != 2 {
		t.Fatalf("the fake saw %d main requests, want 2", len(rs))
	}
	if !rs[1].BindingOK {
		t.Errorf("the resumed request %d failed the binding check", rs[1].Seq)
	}
	before, after := prefixOf(t, rs[0], -1), prefixOf(t, rs[1], len(parseRequest(t, rs[0]).Messages))
	if !bytes.Equal(fakeanthropic.Canonical(before), fakeanthropic.Canonical(after)) {
		t.Errorf("the resumed request's prefix differs from the evicted CLI's:\nbefore %s\nafter  %s", before, after)
	}
}

// prefixOf is a request's {system, tools, messages[:n]} (n < 0: all).
func prefixOf(t *testing.T, r record, n int) json.RawMessage {
	t.Helper()
	var req struct {
		System   json.RawMessage   `json:"system"`
		Tools    json.RawMessage   `json:"tools"`
		Messages []json.RawMessage `json:"messages"`
	}
	if err := json.Unmarshal(r.Body, &req); err != nil {
		t.Fatal(err)
	}
	if n >= 0 {
		req.Messages = req.Messages[:min(n, len(req.Messages))]
	}
	b, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// me is the part of /v1/me these tests read.
type me struct {
	Maintenance bool `json:"maintenance"`
	Budget      struct {
		CapUSD    float64 `json:"cap_usd"`
		Ratio     float64 `json:"ratio"`
		Warn      bool    `json:"warn"`
		Exhausted bool    `json:"exhausted"`
	} `json:"budget"`
}

func (c *client) me(t *testing.T) me {
	t.Helper()
	var m me
	c.ok(t, http.MethodGet, "/v1/me", nil, &m)
	return m
}

// maintenance runs `luma-core maintenance <args>` in Core's container (the
// image's binary is /luma-core; distroless has no PATH lookup to lean on).
func maintenance(t *testing.T, ctx context.Context, args ...string) {
	t.Helper()
	if _, err := h.kubectl(ctx, append([]string{"exec", "deployment/luma-core", "-c", "core", "--", "/luma-core", "maintenance"}, args...)...); err != nil {
		t.Fatal(err)
	}
}

// TestMaintenanceMode: `luma-core maintenance on` refuses new sessions and
// messages with 503 maintenance; `off` lets them through again.
func TestMaintenanceMode(t *testing.T) {
	h.diagnose(t)
	ctx, cancel := context.WithTimeout(h.ctx, 5*time.Minute)
	defer cancel()
	c := login(t)
	s := c.newSession(t)
	maintenance(t, ctx, "on", "--reason", "e2e", "--drain-timeout", "5s")
	off := false
	t.Cleanup(func() {
		if !off {
			_, _ = h.kubectl(context.WithoutCancel(ctx), "exec", "deployment/luma-core", "-c", "core", "--", "/luma-core", "maintenance", "off")
		}
	})
	if !c.me(t).Maintenance {
		t.Errorf("/v1/me says maintenance is off while it is on")
	}
	refused := func(what string, st int, raw []byte) {
		var e struct {
			Code string `json:"code"`
		}
		_ = json.Unmarshal(raw, &e)
		if st != http.StatusServiceUnavailable || e.Code != "maintenance" {
			t.Errorf("%s in maintenance: %d %s, want 503 maintenance", what, st, raw)
		}
	}
	st, raw := c.do(t, http.MethodPost, "/v1/sessions", map[string]any{"agent": "luma", "params": map[string]any{}}, nil)
	refused("a new session", st, raw)
	st, raw = c.do(t, http.MethodPost, "/v1/sessions/"+s.ID+"/events",
		map[string]any{"type": "user.message", "content": []map[string]string{{"type": "text", "text": "Hello? [[fake:maintenance-after]]"}}}, nil)
	refused("a message", st, raw)

	maintenance(t, ctx, "off")
	off = true
	if c.me(t).Maintenance {
		t.Errorf("/v1/me says maintenance is on after off")
	}
	c.sendMessage(t, s.ID, "Hello again. [[fake:maintenance-after]]")
	c.waitIdle(t, s.ID)
	if m := c.lastAssistant(t, s); m.Status != "complete" || m.text() != "Back after maintenance." {
		t.Fatalf("the turn after maintenance is %s with error %s: %q", m.Status, errCode(m), m.text())
	}
}

// TestShedValueScalesToZero: `shed=true` stops every Luma pod; the release
// as it was serves turns again.
func TestShedValueScalesToZero(t *testing.T) {
	h.diagnose(t)
	ctx, cancel := context.WithTimeout(h.ctx, 10*time.Minute)
	defer cancel()
	if err := h.helmUpgrade(ctx, "--set", "shed=true"); err != nil {
		t.Fatal(err)
	}
	restored := false
	t.Cleanup(func() {
		if !restored {
			_ = h.helmUpgrade(context.WithoutCancel(ctx))
		}
	})
	eventually(t, 3*time.Minute, "every Luma pod to stop", func() bool {
		out, err := h.kubectl(ctx, "get", "pods", "-l", "app.kubernetes.io/instance="+release, "-o", "name")
		return err == nil && strings.TrimSpace(out) == ""
	})
	replicas, err := h.kubectl(ctx, "get", "deployments", "-l", "app.kubernetes.io/instance="+release,
		"-o", `jsonpath={range .items[*]}{.metadata.name}={.spec.replicas}{" "}{end}`)
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range chartDeployments {
		if !strings.Contains(" "+replicas, " "+d+"=0 ") {
			t.Errorf("deployment %s is not at 0 replicas: %s", d, replicas)
		}
	}

	if err := h.helmUpgrade(ctx); err != nil {
		t.Fatal(err)
	}
	restored = true
	for _, d := range chartDeployments {
		if _, err := h.kubectl(ctx, "rollout", "status", "deployment/"+d, "--timeout", rolloutTimeout.String()); err != nil {
			t.Fatal(err)
		}
	}
	if err := h.ready(ctx); err != nil {
		t.Fatal(err)
	}
	linkUp(t, login(t), "Are you back? [[fake:shed-after]]", "Back after the shed.")
}

// TestBudgetWarning: with monthlyUsd 20, a $17 eval run (under the $25 eval
// cap) puts the month past the 80 % warning (S6). The run is posted as the
// evals principal; a run posted again adds nothing, so a reused cluster
// stays at the same figure.
func TestBudgetWarning(t *testing.T) {
	h.diagnose(t)
	run := `{"suite":"nightly","sdk_version":"e2e","cli_version":"e2e","image":"e2e","started_at":"2026-01-01T00:00:00Z","finished_at":"2026-01-01T00:17:00Z","passed":1,"failed":0,"cost_usd":17,"results":[{"id":"e2e.budget","passed":true,"failures":[],"cost_usd":17}]}`
	out := probe(t, "budget-probe", probeOpts{serviceAccount: "luma-evals", script: fmt.Sprintf(
		`curl -s -o /dev/null --max-time 20 -w '%%{http_code}\n' -X POST -H "Authorization: Bearer $(cat %s)" -H 'content-type: application/json' -d '%s' http://luma-core-internal:8081/internal/v1/eval-runs; true`,
		coreTokenPath, run)})
	if got := strings.TrimSpace(out); got != "201" {
		t.Fatalf("posting the eval run: %q, want 201", got)
	}
	b := login(t).me(t).Budget
	if b.CapUSD != 20 || !b.Warn || b.Ratio < 0.85 || b.Exhausted {
		t.Fatalf("/v1/me budget = %+v, want cap 20, warn, ratio >= 0.85, not exhausted", b)
	}
}

// TestNoContentInLogs: a turn's content (the message, the model's text, a
// tool's arguments and its result) reaches no Luma pod's log, while its
// session id does (CLAUDE.md rule 7). Every test's messages carry a
// [[fake:]] marker, so none may appear either.
func TestNoContentInLogs(t *testing.T) {
	h.diagnose(t)
	marker, err := randomHex(8)
	if err != nil {
		t.Fatal(err)
	}
	marker = "e2e-private-" + marker
	c := login(t)
	s := c.newSession(t)
	c.sendMessage(t, s.ID, "Keep this between us: "+marker+". [[fake:no-content]]")
	c.waitIdle(t, s.ID)
	if m := c.lastAssistant(t, s); m.Status != "complete" || m.text() != "nocontent-answer-9b2c" {
		t.Fatalf("assistant message is %s: %q", m.Status, m.text())
	}
	idSeen := false
	for pod, logs := range lumaPodLogs(t) {
		for _, content := range []string{marker, "nocontent-query-5e1f", "nocontent-answer-9b2c", "nocontent-result-77d4", "[[fake:"} {
			if strings.Contains(logs, content) {
				t.Errorf("%s logged content %q", pod, content)
			}
		}
		idSeen = idSeen || strings.Contains(logs, s.ID)
	}
	if !idSeen {
		t.Errorf("no Luma pod logged session %s: are these the right logs?", s.ID)
	}
}
