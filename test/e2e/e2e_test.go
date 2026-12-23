//go:build e2e

package e2e

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"
)

// Each test selects its fakeanthropic script (scripts.json) with a
// [[fake:<name>]] marker; the harness restarts the fake on a reused cluster,
// so every script starts at its first step.

// TestLoginAndMe: the Dex mock person signs in over http, so the cookies
// carry the dev names (S17), and /v1/me answers for them.
func TestLoginAndMe(t *testing.T) {
	h.diagnose(t)
	c := login(t)
	if got := c.cookiesSetBy("/auth/login"); !slices.Equal(got, []string{"luma_login_dev"}) {
		t.Errorf("/auth/login set cookies %q, want [luma_login_dev]", got)
	}
	if got := c.cookiesSetBy("/auth/callback"); !slices.Contains(got, "luma_dev") {
		t.Errorf("/auth/callback set cookies %q, want luma_dev among them", got)
	}
	for path, names := range c.setCookies {
		for _, n := range names {
			if strings.HasPrefix(n, "__Host-") {
				t.Errorf("%s set %s over http", path, n)
			}
		}
	}
	var me struct {
		Person struct {
			ID          string `json:"id"`
			DisplayName string `json:"display_name"`
			Tier        string `json:"tier"`
		} `json:"person"`
		Budget *struct {
			SpentUSD  *float64 `json:"spent_usd"`
			CapUSD    float64  `json:"cap_usd"`
			Exhausted bool     `json:"exhausted"`
			ResetsAt  string   `json:"resets_at"`
		} `json:"budget"`
		Maintenance *bool `json:"maintenance"`
	}
	c.ok(t, http.MethodGet, "/v1/me", nil, &me)
	if me.Person.ID != personID || me.Person.DisplayName != personName || me.Person.Tier != "admin" {
		t.Errorf("person = %+v, want %s (%s, admin)", me.Person, personID, personName)
	}
	// test/e2e/values.yaml's core.budget.monthlyUsd (TestBudgetWarning).
	if me.Budget == nil || me.Budget.SpentUSD == nil || me.Budget.CapUSD != 20 || me.Budget.Exhausted || me.Budget.ResetsAt == "" {
		t.Errorf("budget = %+v, want spent set, cap 20, not exhausted, a reset time", me.Budget)
	}
	if me.Maintenance == nil || *me.Maintenance {
		t.Errorf("maintenance = %v, want false", me.Maintenance)
	}
	// And a stranger is not let in: no cookie, no person.
	anon := &http.Client{Transport: transport()}
	req, err := http.NewRequestWithContext(h.ctx, http.MethodGet, publicURL+"/v1/me", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := anon.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("anonymous /v1/me = %d, want 401", resp.StatusCode)
	}
}

// TestChatStreamsAndReplays: a turn streams in C1 order to idle, and a
// reconnect since a mid-turn id gets exactly the rest, once.
func TestChatStreamsAndReplays(t *testing.T) {
	h.diagnose(t)
	c := login(t)
	s := c.newSession(t)
	ws := c.dial(t, s.ID, 0)
	c.sendMessage(t, s.ID, "Say hello [[fake:chat]]")
	all := ws.until(frame.idle)

	var types []string
	for i, f := range all {
		types = append(types, f.Type)
		if f.SessionID != s.ID {
			t.Errorf("frame %v is for session %s", f, f.SessionID)
		}
		if i > 0 && f.ID <= all[i-1].ID {
			t.Errorf("ids not increasing: %v after %v", f, all[i-1])
		}
	}
	// The turn's order (C1): the user message, running, the assistant
	// message's start, its deltas, completion and usage, then idle.
	order := []string{"message.user", "session.status", "message.started", "message.text_delta", "message.completed", "usage", "session.status"}
	if !subsequence(types, order) {
		t.Fatalf("frames %v, want the subsequence %v", all, order)
	}
	var done *message
	for _, f := range all {
		if f.Type == "message.completed" {
			done = f.Message
		}
	}
	const want = "Hello from the e2e fake. This reply streams as one text delta."
	if done == nil || done.Role != "assistant" || done.Status != "complete" || done.text() != want {
		t.Fatalf("message.completed = %+v, want the complete assistant reply %q", done, want)
	}

	mid := all[len(all)/2].ID
	var rest []int64
	for _, f := range all {
		if f.ID > mid {
			rest = append(rest, f.ID)
		}
	}
	ws.close()
	again := c.dial(t, s.ID, mid)
	replayed := again.until(frame.idle)
	var got []int64
	for _, f := range replayed {
		got = append(got, f.ID)
	}
	if !slices.Equal(got, rest) {
		t.Fatalf("replay since %d = %v, want %v", mid, got, rest)
	}
	// Exactly once: nothing follows the idle.
	if f, err := again.next(2 * time.Second); err == nil {
		t.Fatalf("replay sent %v after the idle", f)
	} else if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("replay: %v", err)
	}
}

// TestTurnContinuesWithoutClient: the client leaves mid-turn, and the turn
// (a tool turn, two model requests) still completes and is stored.
func TestTurnContinuesWithoutClient(t *testing.T) {
	h.diagnose(t)
	c := login(t)
	s := c.newSession(t)
	ws := c.dial(t, s.ID, 0)
	c.sendMessage(t, s.ID, "What are the tides? [[fake:unattended]]")
	ws.until(func(f frame) bool { return f.Type == "message.started" })
	ws.close()

	if got := c.waitIdle(t, s.ID); got.Status != "idle" {
		t.Fatalf("session ended %s, want idle", got.Status)
	}
	m := c.lastAssistant(t, s)
	if m.Status != "complete" || m.text() != "The turn finished with no client connected." {
		t.Fatalf("assistant message = %+v", m)
	}
	if tools := m.tools(); len(tools) != 1 || tools[0].Name != "WebSearch" || tools[0].IsError {
		t.Fatalf("tools = %+v, want one WebSearch", tools)
	}
	if n := len(mainWith(records(t), "[[fake:unattended]]")); n != 2 {
		t.Fatalf("the fake saw %d main requests for the turn, want 2 (the tool call, then the answer)", n)
	}
}

// TestForkEditBranchAfterToolTurn: after a turn with a WebSearch, editing
// the next user message forks the session there, and the fork's first
// request replays the tool turn's thinking with its binding intact.
func TestForkEditBranchAfterToolTurn(t *testing.T) {
	h.diagnose(t)
	c := login(t)
	s := c.newSession(t)
	c.sendMessage(t, s.ID, "Any kite festivals? [[fake:fork-tool]]")
	c.waitIdle(t, s.ID)
	second := c.sendMessage(t, s.ID, "When does it start? [[fake:fork-next]]")
	c.waitIdle(t, s.ID)
	if m := c.lastAssistant(t, s); m.text() != "The first answer to the second question." {
		t.Fatalf("second answer = %q", m.text())
	}

	// The PWA's edit: fork at the message being edited, send the new text
	// to the fork.
	var fork session
	c.ok(t, http.MethodPost, "/v1/sessions/"+s.ID+"/fork", map[string]string{"at_message": second.ID}, &fork)
	if fork.ID == s.ID || fork.RootID != s.RootID || fork.ParentID == nil || *fork.ParentID != s.ID {
		t.Fatalf("fork = %+v of %+v", fork, s)
	}
	if !fork.Tainted {
		t.Errorf("the fork of a session that searched the web is not tainted")
	}
	c.sendMessage(t, fork.ID, "When does it end? [[fake:fork-edited]]")
	if got := c.waitIdle(t, fork.ID); got.Status != "idle" {
		t.Fatalf("fork ended %s", got.Status)
	}
	if m := c.lastAssistant(t, fork); m.Status != "complete" || m.text() != "The answer to the edited question." {
		t.Fatalf("fork answer = %+v", m)
	}

	rs := mainWith(records(t), "[[fake:fork-edited]]")
	if len(rs) != 1 {
		t.Fatalf("the fake saw %d main requests for the edited message, want 1", len(rs))
	}
	r := rs[0]
	if !r.BindingOK {
		t.Fatalf("request %d: the binding check failed", r.Seq)
	}
	req := parseRequest(t, r)
	thinking, edited, replaced := 0, false, false
	for _, m := range req.Messages {
		for _, b := range blocks(t, m.Content) {
			if m.Role == "assistant" && b.Type == "thinking" && b.Signature != "" {
				thinking++
			}
			edited = edited || strings.Contains(b.Text, "[[fake:fork-edited]]")
			replaced = replaced || strings.Contains(b.Text, "[[fake:fork-next]]")
		}
	}
	// The tool turn's two replies each began with a signed thinking block.
	if thinking < 2 {
		t.Errorf("request %d replays %d signed thinking blocks, want the tool turn's 2", r.Seq, thinking)
	}
	if !edited || replaced {
		t.Errorf("request %d: edited text present %v, replaced text present %v; want true, false", r.Seq, edited, replaced)
	}
	// No request of the turn was refused for its thinking and retried.
	for _, r := range mainWith(records(t), "[[fake:fork-edited]]") {
		if !r.BindingOK {
			t.Errorf("request %d failed the binding check", r.Seq)
		}
	}
}

// TestImageAttachmentDownscaled: a large opaque PNG reaches the model as a
// JPEG whose long edge is 1568 px.
func TestImageAttachmentDownscaled(t *testing.T) {
	h.diagnose(t)
	c := login(t)
	s := c.newSession(t)
	img := image.NewRGBA(image.Rect(0, 0, 3136, 2000))
	for y := range 2000 {
		for x := range 3136 {
			img.Set(x, y, color.RGBA{R: uint8(x * 255 / 3136), G: uint8(y * 255 / 2000), B: 128, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	st, raw := c.upload(t, "gradient.png", "image/png", buf.Bytes())
	if st != http.StatusOK {
		t.Fatalf("upload = %d: %s", st, raw)
	}
	var att struct {
		ID        string `json:"id"`
		MediaType string `json:"media_type"`
		Width     int    `json:"width"`
		Height    int    `json:"height"`
	}
	if err := json.Unmarshal(raw, &att); err != nil {
		t.Fatal(err)
	}
	if att.MediaType != "image/jpeg" || att.Width != 1568 || att.Height != 1000 {
		t.Fatalf("attachment = %+v, want image/jpeg 1568x1000", att)
	}
	c.sendMessage(t, s.ID, "What is in this picture? [[fake:image]]", att.ID)
	c.waitIdle(t, s.ID)
	if m := c.lastAssistant(t, s); m.text() != "A gradient, from dark to light." {
		t.Fatalf("answer = %q", m.text())
	}

	rs := mainWith(records(t), "[[fake:image]]")
	if len(rs) != 1 {
		t.Fatalf("the fake saw %d main requests, want 1", len(rs))
	}
	var images []apiBlock
	for _, m := range parseRequest(t, rs[0]).Messages {
		for _, b := range blocks(t, m.Content) {
			if b.Type == "image" {
				images = append(images, b)
			}
		}
	}
	if len(images) != 1 {
		t.Fatalf("request carries %d images, want 1", len(images))
	}
	b := images[0]
	if b.Source.Type != "base64" || b.Source.MediaType != "image/jpeg" {
		t.Fatalf("image source = %s %s, want base64 image/jpeg", b.Source.Type, b.Source.MediaType)
	}
	data, err := base64.StdEncoding.DecodeString(b.Source.Data)
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("the model's image is no JPEG: %v", err)
	}
	if max(cfg.Width, cfg.Height) > 1568 || cfg.Width != 1568 || cfg.Height != 1000 {
		t.Fatalf("the model saw %dx%d, want 1568x1000", cfg.Width, cfg.Height)
	}
	if !c.session(t, s.ID).Tainted {
		t.Errorf("a session with an attachment is not tainted")
	}
}

// TestRememberUpdatesProfileAndNextSessionSnapshot: remember in a clean
// session applies at once, and the next session's first request carries
// the fact inside the profile fence, once.
func TestRememberUpdatesProfileAndNextSessionSnapshot(t *testing.T) {
	h.diagnose(t)
	c := login(t)
	c.ok(t, http.MethodDelete, "/v1/memory/profile", nil, nil)

	s := c.newSession(t)
	c.sendMessage(t, s.ID, "Remember that I like kites. [[fake:remember]]")
	c.waitIdle(t, s.ID)
	m := c.lastAssistant(t, s)
	tools := m.tools()
	// The card shows the fact; the tool told the model it applied.
	if len(tools) != 1 || tools[0].Name != "mcp__luma__remember" || tools[0].Summary != "Likes kites." || tools[0].Result != "Saved." || tools[0].IsError {
		t.Fatalf("tools = %+v, want one remember of %q, result Saved.", tools, "Likes kites.")
	}
	if p := c.profile(t); p.Content != "- Likes kites." {
		t.Fatalf("profile = %q, want %q", p.Content, "- Likes kites.")
	}

	next := c.newSession(t)
	c.sendMessage(t, next.ID, "Hello again. [[fake:snapshot]]")
	c.waitIdle(t, next.ID)
	rs := mainWith(records(t), "[[fake:snapshot]]")
	if len(rs) != 1 {
		t.Fatalf("the fake saw %d main requests, want 1", len(rs))
	}
	var text strings.Builder
	for _, msg := range parseRequest(t, rs[0]).Messages {
		if msg.Role != "user" {
			continue
		}
		for _, b := range blocks(t, msg.Content) {
			text.WriteString(b.Text)
			text.WriteString("\n")
		}
	}
	// The system prompt names <luma-context> too: count the fenced profile.
	const fenced = "<profile>\n- Likes kites.\n</profile>"
	if n := strings.Count(text.String(), fenced); n != 1 {
		t.Fatalf("the next session's first request holds the fenced fact %d times, want 1", n)
	}
}

// TestRememberHeldAfterWebSearch: once a session has searched the web, a
// remember in a later turn is held for the person, and the profile stays.
func TestRememberHeldAfterWebSearch(t *testing.T) {
	h.diagnose(t)
	c := login(t)
	before := c.profile(t)

	s := c.newSession(t)
	c.sendMessage(t, s.ID, "What is the weather by the sea? [[fake:held-search]]")
	c.waitIdle(t, s.ID)
	if !c.session(t, s.ID).Tainted {
		t.Fatalf("the session is not tainted after a WebSearch")
	}
	c.sendMessage(t, s.ID, "Remember that I live near the sea. [[fake:held-remember]]")
	c.waitIdle(t, s.ID)
	tools := c.lastAssistant(t, s).tools()
	const held = "Saved for review: the person will confirm it in Luma."
	if len(tools) != 1 || tools[0].Name != "mcp__luma__remember" || tools[0].Summary != "Lives near the sea." || tools[0].Result != held || tools[0].IsError {
		t.Fatalf("tools = %+v, want one remember of %q, result %q", tools, "Lives near the sea.", held)
	}

	after := c.profile(t)
	if after.Content != before.Content || after.Version != before.Version {
		t.Errorf("profile changed: %q v%d → %q v%d", before.Content, before.Version, after.Content, after.Version)
	}
	var write *memoryWrite
	for i, w := range after.Pending {
		if w.SessionID == s.ID {
			write = &after.Pending[i]
		}
	}
	if write == nil || write.Op != "remember" || write.Text != "Lives near the sea." || write.Status != "pending" || !write.Untrusted {
		t.Fatalf("pending = %+v, want the untrusted remember of session %s", after.Pending, s.ID)
	}
	if tr := c.tree(t, s.RootID); !slices.ContainsFunc(tr.PendingWrites, func(w memoryWrite) bool { return w.ID == write.ID }) {
		t.Errorf("the tree's pending_writes %+v lack %s", tr.PendingWrites, write.ID)
	}
	// Leave the profile as found: reject it.
	c.ok(t, http.MethodPost, "/v1/memory/writes/"+write.ID+"/reject", nil, nil)
}

// TestConductorLinksWithProjectedToken: the conductor's link is up on its
// projected token, and a pod with no token is refused on Core's internal
// port.
func TestConductorLinksWithProjectedToken(t *testing.T) {
	h.diagnose(t)
	logs, err := h.kubectl(h.ctx, "logs", "deployment/luma-conductor", "--tail=-1")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(logs, `"msg":"core link up"`) {
		t.Fatalf("the conductor never logged core link up")
	}
	coreLogs, err := h.kubectl(h.ctx, "logs", "deployment/luma-core", "--tail=-1")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(coreLogs, "link: conductor connected") {
		t.Fatalf("Core never logged the conductor's link")
	}

	// A pod with no ServiceAccount token, on Core's internal Service.
	ctx, cancel := context.WithTimeout(h.ctx, 3*time.Minute)
	defer cancel()
	overrides := `{"spec":{"automountServiceAccountToken":false,"securityContext":{"runAsNonRoot":true,"runAsUser":100,"seccompProfile":{"type":"RuntimeDefault"}},"containers":[{"name":"probe","image":"` + curlImage + `","args":["-s","-o","/dev/null","-D","-","http://luma-core-internal:8081/internal/v1/conductor"],"securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}}}]}}`
	out, err := h.kubectl(ctx, "run", "no-token-probe", "--rm", "-i", "--quiet", "--restart=Never",
		"--image="+curlImage, "--overrides="+overrides, "--pod-running-timeout=2m")
	if err != nil {
		t.Fatal(err)
	}
	status := strings.SplitN(strings.TrimSpace(out), "\n", 2)[0]
	if !strings.HasPrefix(status, "HTTP/1.1 401") {
		t.Fatalf("no-token probe got %q, want 401", status)
	}
	// Header names are case-insensitive; Go writes Www-Authenticate.
	if !strings.Contains(strings.ToLower(out), strings.ToLower(`WWW-Authenticate: Bearer realm="luma-internal"`)) {
		t.Errorf("no-token probe: no Bearer challenge in\n%s", out)
	}
}

// TestTurnAfterCoreRestart: after a Core rollout the conductor links again
// within seconds, and chat works. Found by e2e (Task 28a): a redial to the
// old pod's address hung for the kernel's SYN retries, 138 s with no turn
// possible. That needs the redial to beat kube-proxy's endpoint update, so
// here it shows only some runs; the conductor's link test pins the
// handshake timeout. It restarts Core, so it runs last.
func TestTurnAfterCoreRestart(t *testing.T) {
	h.diagnose(t)
	ctx, cancel := context.WithTimeout(h.ctx, 5*time.Minute)
	defer cancel()
	if _, err := h.kubectl(ctx, "rollout", "restart", "deployment/luma-core"); err != nil {
		t.Fatal(err)
	}
	if _, err := h.kubectl(ctx, "rollout", "status", "deployment/luma-core", "--timeout", rolloutTimeout.String()); err != nil {
		t.Fatal(err)
	}
	restarted := time.Now()
	// The NodePort can still route to the old pod for a moment.
	if err := h.ready(ctx); err != nil {
		t.Fatal(err)
	}
	c := login(t)
	for attempt := 1; ; attempt++ {
		s := c.newSession(t)
		c.sendMessage(t, s.ID, "Are you back? [[fake:after-restart]]")
		c.waitIdle(t, s.ID)
		m := c.lastAssistant(t, s)
		if m.Status == "complete" && m.text() == "Back after the restart." {
			t.Logf("a turn completed %s after Core's rollout (attempt %d)", time.Since(restarted).Round(time.Second), attempt)
			return
		}
		// While the conductor relinks, a turn fails as conductor_restarted
		// before any model request: a script step is used only by a turn
		// that reached the model.
		if m.ErrorCode == nil || *m.ErrorCode != "conductor_restarted" {
			code := "none"
			if m.ErrorCode != nil {
				code = *m.ErrorCode
			}
			t.Fatalf("attempt %d: assistant message %s is %s with error %s, want complete or conductor_restarted", attempt, m.ID, m.Status, code)
		}
		if time.Since(restarted) > 45*time.Second {
			t.Fatalf("no turn completed within 45 s of Core's rollout (%d attempts)", attempt)
		}
		time.Sleep(2 * time.Second)
	}
}

// curlImage is manifests/fakeanthropic.yaml's records sidecar image, pinned.
const curlImage = "curlimages/curl:8.24.0@sha256:7e4453d5b75226300a567e6b7b865d8c0da503d1550bbf5cd57849d69c8d9d4c"

// subsequence reports whether want appears in got in order.
func subsequence(got, want []string) bool {
	i := 0
	for _, g := range got {
		if i < len(want) && g == want[i] {
			i++
		}
	}
	return i == len(want)
}
