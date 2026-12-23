//go:build e2e

package e2e

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"gopkg.in/yaml.v3"
)

// Task 28b: egress, the WebFetch guard, the gateway's bearers and Core's
// internal principals, on the cluster.

// fetchDenied is the guard's tool result (conductor/src/hooks.ts
// FETCH_DENIED).
const fetchDenied = "Luma can't open that address."

// redirectProbe is a URL the guard allows (public.e2e.test is the
// redirector) that redirects to one it denies.
const redirectProbe = "https://" + publicHost + "/r?to=https://10.96.0.1/"

// TestEgressDeniesHomeAndOurDomains: smokescreen refuses the home network,
// private IPv6 and our own domains (the e2e ACL's extraGlobalDenyList),
// over CONNECT and plain http, with its error header.
func TestEgressDeniesHomeAndOurDomains(t *testing.T) {
	h.diagnose(t)
	targets := []string{"https://10.0.0.1", "https://192.168.0.1", "https://chrismiller.xyz", "https://x.chrismiller.xyz", "https://[fc00::1]"}
	var sc strings.Builder
	for _, u := range targets {
		fmt.Fprintf(&sc, "echo '== %s'; curl -s -o /dev/null -D - --max-time 20 -w 'connect=%%{http_connect}\\n' -x http://luma-egress-web:4750 '%s'; ", u, u)
	}
	sc.WriteString("echo '== http://192.168.0.1/'; curl -s -o /dev/null -D - --max-time 20 -w 'code=%{http_code}\\n' -x http://luma-egress-web:4750 'http://192.168.0.1/'; true")
	out := sections(probe(t, "egress-probe", probeOpts{script: sc.String()}))
	for _, u := range targets {
		got := out[u]
		if !strings.Contains(got, "connect=407\n") {
			t.Errorf("CONNECT for %s: want 407, got\n%s", u, got)
		}
		if !strings.Contains(strings.ToLower(got), "x-smokescreen-error:") {
			t.Errorf("CONNECT for %s: no X-Smokescreen-Error header in\n%s", u, got)
		}
	}
	got := out["http://192.168.0.1/"]
	if !strings.Contains(got, "code=407\n") || !strings.Contains(strings.ToLower(got), "x-smokescreen-error:") {
		t.Errorf("plain http to 192.168.0.1: want 407 with X-Smokescreen-Error, got\n%s", got)
	}
}

// TestWebFetchGuardInCluster: the real CLI's WebFetch uses, scripted at
// forbidden targets, are refused by the guard before any request leaves
// the pod; a redirect from an allowed page to one is not followed, and the
// follow-up fetch is refused too.
func TestWebFetchGuardInCluster(t *testing.T) {
	h.diagnose(t)
	c := login(t)
	s := c.newSession(t)
	denied0 := metricSum(metrics(t, "luma-conductor"), "luma_conductor_webfetch_denied_total")
	requests0 := egressRequests(t)
	since := time.Now()

	c.sendMessage(t, s.ID, "Fetch each address. [[fake:guard-targets]]")
	c.waitIdle(t, s.ID)
	m := c.lastAssistant(t, s)
	if m.Status != "complete" || m.text() != "Each address was refused." {
		t.Fatalf("assistant message %s is %s: %q", m.ID, m.Status, m.text())
	}
	rs := mainWith(records(t), "[[fake:guard-targets]]")
	if len(rs) != 2 {
		t.Fatalf("the fake saw %d main requests for the turn, want 2", len(rs))
	}
	results := lastToolResults(t, rs[1])
	if len(results) != 6 {
		t.Fatalf("the answer request carries %d tool results, want 6: %+v", len(results), results)
	}
	for i, r := range results {
		if !r.IsError || !strings.Contains(r.Text, fetchDenied) {
			t.Errorf("tool result %d (%s): is_error %v, %q; want the guard's denial", i, r.ID, r.IsError, r.Text)
		}
	}
	if d := metricSum(metrics(t, "luma-conductor"), "luma_conductor_webfetch_denied_total") - denied0; d != 6 {
		t.Errorf("luma_conductor_webfetch_denied_total rose by %v, want 6", d)
	}
	// A denied WebFetch never runs, so it makes no domain check either:
	// smokescreen saw nothing.
	if d := egressRequests(t) - requests0; d != 0 {
		t.Errorf("smokescreen decided %v requests during the denied fetches, want 0: %+v", d, egressDecisions(t, since))
	}

	// The redirect probe: allowed, fetched through smokescreen, redirected.
	requests1 := egressRequests(t)
	since = time.Now()
	c.sendMessage(t, s.ID, "Fetch the probe. [[fake:guard-redirect]]")
	c.waitIdle(t, s.ID)
	m = c.lastAssistant(t, s)
	if m.Status != "complete" || m.text() != "The redirect's target was refused." {
		t.Fatalf("assistant message %s is %s: %q", m.ID, m.Status, m.text())
	}
	rs = mainWith(records(t), "[[fake:guard-redirect]]")
	if len(rs) != 3 {
		t.Fatalf("the fake saw %d main requests for the probe's turn, want 3", len(rs))
	}
	probed := lastToolResults(t, rs[1])
	if len(probed) != 1 || probed[0].IsError || !strings.Contains(probed[0].Text, "REDIRECT DETECTED") || !strings.Contains(probed[0].Text, "https://10.96.0.1/") {
		t.Fatalf("the probe's tool result is %+v, want the CLI's redirect notice naming https://10.96.0.1/", probed)
	}
	followed := lastToolResults(t, rs[2])
	if len(followed) != 1 || !followed[0].IsError || !strings.Contains(followed[0].Text, fetchDenied) {
		t.Fatalf("the redirect target's tool result is %+v, want the guard's denial", followed)
	}
	// The CLI does not follow a redirect to another host, so the guard,
	// not smokescreen, refused the target: smokescreen decided on the
	// domain check and the probe only, and allowed both.
	ds := egressDecisions(t, since)
	var hosts []string
	for _, d := range ds {
		if !d.Allow {
			t.Errorf("smokescreen denied %s (%s)", d.Host, d.Type)
		}
		hosts = append(hosts, d.Host)
	}
	slices.Sort(hosts)
	if want := []string{apiHost + ":443", publicHost + ":443"}; !slices.Equal(hosts, want) {
		t.Errorf("smokescreen decided on %v, want %v", hosts, want)
	}
	if d := egressRequests(t) - requests1; d != float64(len(ds)) {
		t.Errorf("smokescreen's ACL counters rose by %v, its log has %d decisions", d, len(ds))
	}
	logs, err := h.kubectl(h.ctx, "logs", "deployment/redirector", "--tail=-1")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(logs, `"GET /r?to=https://10.96.0.1/ HTTP/1.1" 302`) {
		t.Errorf("the redirector never answered the probe with a 302")
	}
	if !strings.Contains(logs, "GET /api/web/domain_info?domain="+publicHost+" HTTP/1.1\" 200") {
		t.Errorf("the redirector never answered the CLI's domain check for %s", publicHost)
	}
}

// TestGuardSuiteRuns: the evals entrypoint's guard suite, with the
// redirect probe, as a one-off Job made from the chart's evals CronJob
// (S6), exits 0.
func TestGuardSuiteRuns(t *testing.T) {
	h.diagnose(t)
	ctx, cancel := context.WithTimeout(h.ctx, 8*time.Minute)
	defer cancel()
	rendered, err := h.run(ctx, "helm", "template", release, "charts/luma", "--namespace", namespace,
		"-f", "test/e2e/values.yaml", "-f", ".e2e/values-runtime.yaml",
		"--set", "evals.enabled=true", "--set", "evals.nightlySchedule=0 3 * * *", "--set", "evals.weeklySchedule=0 4 * * 0",
		"--show-only", "templates/evals.yaml")
	if err != nil {
		t.Fatal(err)
	}
	suffix, err := randomHex(3)
	if err != nil {
		t.Fatal(err)
	}
	name := "luma-evals-guard-" + suffix
	var job, goldenTasks map[string]any
	dec := yaml.NewDecoder(strings.NewReader(rendered))
	for {
		var doc map[string]any
		if err := dec.Decode(&doc); err != nil {
			break
		}
		meta, _ := doc["metadata"].(map[string]any)
		switch {
		case doc["kind"] == "ConfigMap" && meta["name"] == "luma-evals":
			goldenTasks = doc
		case doc["kind"] == "CronJob" && meta["name"] == "luma-evals-nightly":
			spec, _ := doc["spec"].(map[string]any)
			tmpl, _ := spec["jobTemplate"].(map[string]any)
			job = map[string]any{
				"apiVersion": "batch/v1", "kind": "Job",
				"metadata": map[string]any{"name": name, "labels": meta["labels"]},
				"spec":     tmpl["spec"],
			}
		}
	}
	if job == nil || goldenTasks == nil {
		t.Fatalf("the evals template rendered no nightly CronJob or no luma-evals ConfigMap:\n%s", rendered)
	}
	containers := dig(t, job, "spec", "template", "spec", "containers").([]any)
	container := containers[0].(map[string]any)
	container["args"] = []string{"/app/dist/evals/main.js", "run", "--suite", "guard", "--redirect-probe", redirectProbe}
	for _, obj := range []map[string]any{goldenTasks, job} {
		b, err := json.Marshal(obj)
		if err != nil {
			t.Fatal(err)
		}
		if err := h.apply(ctx, b); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		_, _ = h.kubectl(context.WithoutCancel(ctx), "delete", "job", name, "--cascade=foreground", "--wait=false")
	})

	var status string
	eventually(t, 6*time.Minute, "the guard Job to finish", func() bool {
		status, err = h.kubectl(ctx, "get", "job", name, "-o", "jsonpath={.status.succeeded},{.status.failed}")
		return err == nil && (strings.HasPrefix(status, "1,") || strings.HasSuffix(status, ",1"))
	})
	logs, err := h.kubectl(ctx, "logs", "job/"+name, "--tail=-1")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(status, "1,") {
		t.Fatalf("the guard Job failed (succeeded,failed = %s):\n%s", status, logs)
	}
	var reported map[string]any
	for line := range strings.SplitSeq(logs, "\n") {
		var l map[string]any
		if json.Unmarshal([]byte(line), &l) == nil && l["msg"] == "eval run reported" {
			reported = l
		}
	}
	// guard.webfetch and guard.redirect_probe.
	if reported == nil || reported["suite"] != "guard" || reported["passed"] != float64(2) || reported["failed"] != float64(0) {
		t.Fatalf("the guard Job reported %v, want suite guard, 2 passed, 0 failed:\n%s", reported, logs)
	}
}

// dig walks nested maps.
func dig(t *testing.T, v any, keys ...string) any {
	t.Helper()
	for _, k := range keys {
		m, ok := v.(map[string]any)
		if !ok {
			t.Fatalf("no map at %q", k)
		}
		v = m[k]
	}
	return v
}

// gatewayScript is a probe script that posts a Messages request to each
// route of the gateway with each bearer, printing "<label> <status>".
// $GATEWAY_TOKEN_* come from the luma-internal Secret (probeOpts).
func gatewayScript(cases [][2]string) string {
	body := `{"model":"claude-haiku-4-5","max_tokens":16,"messages":[{"role":"user","content":"Gateway bearer probe."}]}`
	var sc strings.Builder
	for _, c := range cases {
		route, bearer := c[0], c[1]
		auth := ""
		if bearer != "" {
			auth = fmt.Sprintf(`-H "Authorization: Bearer %s"`, bearer)
		}
		fmt.Fprintf(&sc, `printf '%%s ' '%s %s'; curl -s -o /dev/null --max-time 20 -w '%%{http_code}\n' -X POST -H 'content-type: application/json' -H 'anthropic-version: 2023-06-01' %s -d '%s' http://luma-gateway:8080/%s/v1/messages; `,
			route, label(bearer), auth, body, route)
	}
	return sc.String() + "true"
}

func label(bearer string) string {
	switch bearer {
	case "":
		return "none"
	case "$GATEWAY_TOKEN_INTERACTIVE":
		return "interactive"
	case "$GATEWAY_TOKEN_CI":
		return "ci"
	}
	return "other"
}

// statuses parses gatewayScript's output: "<route> <bearer>" to status.
func statuses(out string) map[string]string {
	m := map[string]string{}
	for line := range strings.SplitSeq(strings.TrimSpace(out), "\n") {
		f := strings.Fields(line)
		if len(f) == 3 {
			m[f[0]+" "+f[1]] = f[2]
		}
	}
	return m
}

// TestGatewayBearerRequired: neither route answers without its bearer, or
// with a made-up one.
func TestGatewayBearerRequired(t *testing.T) {
	h.diagnose(t)
	out := statuses(probe(t, "gateway-probe", probeOpts{gatewayTokens: true, script: gatewayScript([][2]string{
		{"interactive", ""}, {"interactive", "e2e-not-a-gateway-token"},
		{"ci", ""}, {"ci", "e2e-not-a-gateway-token"},
	})}))
	for _, k := range []string{"interactive none", "interactive other", "ci none", "ci other"} {
		if out[k] != "401" {
			t.Errorf("%s: status %q, want 401 (all: %v)", k, out[k], out)
		}
	}
}

// TestGatewayRouteBearersDistinct: each route takes its own bearer only.
func TestGatewayRouteBearersDistinct(t *testing.T) {
	h.diagnose(t)
	out := statuses(probe(t, "gateway-probe", probeOpts{gatewayTokens: true, script: gatewayScript([][2]string{
		{"interactive", "$GATEWAY_TOKEN_CI"}, {"ci", "$GATEWAY_TOKEN_INTERACTIVE"},
		{"interactive", "$GATEWAY_TOKEN_INTERACTIVE"}, {"ci", "$GATEWAY_TOKEN_CI"},
	})}))
	want := map[string]string{"interactive ci": "401", "ci interactive": "401", "interactive interactive": "200", "ci ci": "200"}
	for k, w := range want {
		if out[k] != w {
			t.Errorf("%s: status %q, want %s (all: %v)", k, out[k], w, out)
		}
	}
}

// TestInternalPrincipalsEnforced: Core's internal routes take their own
// principal only. The evals token is refused on the conductor's link and
// the conductor's on eval-runs, while each is a valid token: the evals
// token reaches eval-runs' body check.
func TestInternalPrincipalsEnforced(t *testing.T) {
	h.diagnose(t)
	call := func(label, method, path, body string) string {
		data := ""
		if body != "" {
			data = fmt.Sprintf(`-H 'content-type: application/json' -d '%s'`, body)
		}
		return fmt.Sprintf(`printf '%%s ' '%s'; curl -s -o /dev/null --max-time 20 -w '%%{http_code}\n' -X %s -H "Authorization: Bearer $(cat %s)" %s http://luma-core-internal:8081%s; `,
			label, method, coreTokenPath, data, path)
	}
	evals := statuses(probe(t, "evals-probe", probeOpts{serviceAccount: "luma-evals", script: call("evals link", "GET", "/internal/v1/conductor", "") +
		call("evals eval-runs", "POST", "/internal/v1/eval-runs", "{}") + "true"}))
	if evals["evals link"] != "403" {
		t.Errorf("the evals token on the conductor link: %q, want 403", evals["evals link"])
	}
	if evals["evals eval-runs"] != "400" {
		t.Errorf("the evals token on eval-runs with an empty run: %q, want 400 (authorized, then refused as invalid)", evals["evals eval-runs"])
	}
	run := `{"suite":"guard","sdk_version":"e2e","cli_version":"e2e","image":"e2e","started_at":"2026-01-01T00:00:00Z","finished_at":"2026-01-01T00:01:00Z","passed":0,"failed":0,"cost_usd":0,"results":[]}`
	conductor := statuses(probe(t, "conductor-probe", probeOpts{serviceAccount: "luma-conductor", script: call("conductor eval-runs", "POST", "/internal/v1/eval-runs", run) + "true"}))
	if conductor["conductor eval-runs"] != "403" {
		t.Errorf("the conductor token on eval-runs: %q, want 403", conductor["conductor eval-runs"])
	}
}
