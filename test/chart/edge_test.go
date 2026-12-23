package chart

// The chart's edge side (Task 26b): the gateway, smokescreen `web`, the eval
// and reconcile CronJobs, the gate Job and the monitors. Expected values are
// typed from the plan (Task 26b, C6, C8), never read back from the chart. The
// gateway config's reference is the canonical file test/gateway/agentgateway.yaml
// (Spike G), filled by the test itself.

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

const (
	gatewayImage   = "ghcr.io/agentgateway/agentgateway:v1.6.0@sha256:9d3e6044ddcdc0878b1787f77bd401252b95e22684203fb5e874c4c42d2ed90c"
	coreImageAll   = "ghcr.io/christopherjmiller/luma-core:0.1.0@sha256:1111111111111111111111111111111111111111111111111111111111111111"
	condImageAll   = "ghcr.io/christopherjmiller/luma-conductor:0.1.0@sha256:2222222222222222222222222222222222222222222222222222222222222222"
	evalsSchedules = "evals.enabled=true,evals.nightlySchedule=0 3 * * *,evals.weeklySchedule=0 4 * * 1"
)

// ---- helpers ----

// podOf is the pod template of the workload kind/name.
func podOf(t *testing.T, objs []object, kind, name string) pod {
	t.Helper()
	for _, p := range pods(t, objs) {
		if p.kind == kind && p.name == name {
			return p
		}
	}
	t.Fatalf("no %s %s rendered", kind, name)
	return pod{}
}

func configMapData(t *testing.T, objs []object, name string) map[string]string {
	t.Helper()
	var cm struct {
		Data map[string]string `yaml:"data"`
	}
	mustFind(t, objs, "ConfigMap", name).decode(t, &cm)
	return cm.Data
}

func parseYAMLMap(t *testing.T, label, s string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := yaml.Unmarshal([]byte(s), &m); err != nil {
		t.Fatalf("%s: %v", label, err)
	}
	return m
}

// deploymentGatewayConfig is the config the gateway Deployment runs: its
// ConfigMap's config.yaml, which the pod mounts and passes with -f.
func deploymentGatewayConfig(t *testing.T, objs []object) (map[string]any, string) {
	t.Helper()
	raw := configMapData(t, objs, "luma-gateway")["config.yaml"]
	return parseYAMLMap(t, "ConfigMap luma-gateway config.yaml", raw), raw
}

// gateJobGatewayConfig is the config the gate Job's sidecar runs: the
// argument of -c.
func gateJobGatewayConfig(t *testing.T, objs []object) (map[string]any, string) {
	t.Helper()
	gw := podOf(t, objs, "Job", "luma-evals-gate").spec.container(t, "gateway")
	if len(gw.Args) != 2 || gw.Args[0] != "-c" {
		t.Fatalf("gate Job gateway args = %q, want [-c <config>]", gw.Args)
	}
	return parseYAMLMap(t, "gate Job gateway -c", gw.Args[1]), gw.Args[1]
}

// canonical is test/gateway/agentgateway.yaml with its upstream tokens filled
// as the chart must fill them (S8, S26), cut to routes in file order.
func canonical(t *testing.T, host string, port int, tls bool, routes ...string) map[string]any {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(repoRoot, "test/gateway/agentgateway.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	tlsToken := "null"
	if tls {
		tlsToken = "{}"
	}
	s := strings.NewReplacer("__UPSTREAM_HOST__", host, "__UPSTREAM_PORT__", fmt.Sprint(port), "__UPSTREAM_TLS__", tlsToken).Replace(string(b))
	m := parseYAMLMap(t, "canonical gateway config", s)
	var kept []any
	for _, r := range m["routes"].([]any) {
		if slices.Contains(routes, r.(map[string]any)["name"].(string)) {
			kept = append(kept, r)
		}
	}
	m["routes"] = kept
	return m
}

func routesOf(t *testing.T, cfg map[string]any) []map[string]any {
	t.Helper()
	rs, ok := cfg["routes"].([]any)
	if !ok {
		t.Fatalf("gateway config has no routes list: %v", cfg["routes"])
	}
	var out []map[string]any
	for _, r := range rs {
		out = append(out, r.(map[string]any))
	}
	return out
}

func routeNames(t *testing.T, cfg map[string]any) []string {
	t.Helper()
	var names []string
	for _, r := range routesOf(t, cfg) {
		names = append(names, fmt.Sprint(r["name"]))
	}
	return names
}

// backendAIs is every route backend's `ai` block.
func backendAIs(t *testing.T, cfg map[string]any) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, r := range routesOf(t, cfg) {
		for _, b := range r["backends"].([]any) {
			ai, ok := b.(map[string]any)["ai"].(map[string]any)
			if !ok {
				t.Fatalf("route %v backend without ai: %v", r["name"], b)
			}
			out = append(out, ai)
		}
	}
	return out
}

// keysIn is every map key anywhere under v.
func keysIn(v any) []string {
	var out []string
	switch x := v.(type) {
	case map[string]any:
		for k, vv := range x {
			out = append(out, k)
			out = append(out, keysIn(vv)...)
		}
	case []any:
		for _, vv := range x {
			out = append(out, keysIn(vv)...)
		}
	}
	return out
}

func secretRefs(c container) []keyRef {
	var refs []keyRef
	for _, e := range c.Env {
		if e.ValueFrom != nil && e.ValueFrom.SecretKeyRef != nil {
			refs = append(refs, *e.ValueFrom.SecretKeyRef)
		}
	}
	return refs
}

// mountedVolume is the pod volume a container mounts at exactly path.
func mountedVolume(t *testing.T, s podSpec, c container, path string) volume {
	t.Helper()
	for _, m := range c.VolumeMounts {
		if m.MountPath == path {
			return s.volume(t, m.Name)
		}
	}
	t.Fatalf("container %s mounts nothing at %s", c.Name, path)
	return volume{}
}

func objectText(t *testing.T, o object) string {
	t.Helper()
	b, err := yaml.Marshal(&o.node)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// selects reports whether a label selector's matchLabels all hold on labels.
func selects(sel, labels map[string]string) bool {
	if len(sel) == 0 {
		return false
	}
	for k, v := range sel {
		if labels[k] != v {
			return false
		}
	}
	return true
}

type service struct {
	Metadata meta `yaml:"metadata"`
	Spec     struct {
		Selector map[string]string `yaml:"selector"`
		Ports    []servicePort     `yaml:"ports"`
	} `yaml:"spec"`
}

func services(t *testing.T, objs []object) []service {
	t.Helper()
	var out []service
	for _, o := range ofKind(objs, "Service") {
		var s service
		o.decode(t, &s)
		out = append(out, s)
	}
	return out
}

func probePorts(c container) []string {
	var out []string
	for _, p := range []*probe{c.LivenessProbe, c.ReadinessProbe, c.StartupProbe} {
		if p == nil {
			continue
		}
		if p.HTTPGet != nil {
			out = append(out, fmt.Sprint(p.HTTPGet.Port))
		}
		if p.TCPSocket != nil {
			out = append(out, fmt.Sprint(p.TCPSocket.Port))
		}
	}
	return out
}

// ---- gateway ----

func TestRenderedGatewayConfigMatchesSpikeConfig(t *testing.T) {
	// minimal: the defaults; all-features: a fake upstream without TLS.
	for _, tc := range []struct {
		values string
		host   string
		port   int
		tls    bool
	}{
		{minimal, "api.anthropic.com", 443, true},
		{allFeatures, "fakeanthropic.luma-e2e.svc", 8443, false},
	} {
		objs := render(t, tc.values, "evals.gateJob.render=true")
		got, _ := deploymentGatewayConfig(t, objs)
		if want := canonical(t, tc.host, tc.port, tc.tls, "interactive", "ci"); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: ConfigMap luma-gateway differs from the canonical config filled with %s:%d tls=%v\n got: %v\nwant: %v", tc.values, tc.host, tc.port, tc.tls, got, want)
		}
		gate, _ := gateJobGatewayConfig(t, objs)
		if want := canonical(t, tc.host, tc.port, tc.tls, "ci"); !reflect.DeepEqual(gate, want) {
			t.Errorf("%s: the gate Job's gateway config differs from the canonical config cut to ci\n got: %v\nwant: %v", tc.values, gate, want)
		}
	}
}

func TestGatewayUpstreamTLSMapping(t *testing.T) {
	for _, tc := range []struct {
		tls  string
		want any
	}{{"true", map[string]any{}}, {"false", nil}} {
		objs := render(t, minimal, "gateway.upstream.tls="+tc.tls, "evals.gateJob.render=true")
		cfg, raw := deploymentGatewayConfig(t, objs)
		gate, gateRaw := gateJobGatewayConfig(t, objs)
		for label, c := range map[string]map[string]any{"deployment": cfg, "gate Job": gate} {
			for _, ai := range backendAIs(t, c) {
				pol, _ := ai["policies"].(map[string]any)
				v, ok := pol["backendTLS"]
				if !ok || !reflect.DeepEqual(v, tc.want) {
					t.Errorf("tls=%s: %s backendTLS = %#v (set %v), want %#v", tc.tls, label, v, ok, tc.want)
				}
			}
		}
		for _, text := range []string{raw, gateRaw} {
			for _, bad := range []string{"backendTLS: true", "backendTLS: false", `"backendTLS":true`, `"backendTLS":false`} {
				if strings.Contains(text, bad) {
					t.Errorf("tls=%s: the config contains %q, which v1.6.0 cannot load (S26)", tc.tls, bad)
				}
			}
		}
	}
}

func TestGatewayPathRewriteIsCEL(t *testing.T) {
	objs := render(t, minimal, "evals.gateJob.render=true")
	cfg, _ := deploymentGatewayConfig(t, objs)
	gate, _ := gateJobGatewayConfig(t, objs)
	for label, tc := range map[string]struct {
		cfg   map[string]any
		names []string
	}{"deployment": {cfg, []string{"interactive", "ci"}}, "gate Job": {gate, []string{"ci"}}} {
		if got := routeNames(t, tc.cfg); !slices.Equal(got, tc.names) {
			t.Errorf("%s routes = %v, want %v (unique, in the canonical order)", label, got, tc.names)
		}
		for _, r := range routesOf(t, tc.cfg) {
			name := fmt.Sprint(r["name"])
			set, _ := lookup(r, "policies.transformations.request.set")
			path, _ := set.(map[string]any)[":path"]
			if want := `request.pathAndQuery.stripPrefix("/` + name + `")`; path != want {
				t.Errorf("%s route %s :path = %v, want %s (S27)", label, name, path, want)
			}
			if slices.Contains(keysIn(r), "urlRewrite") {
				t.Errorf("%s route %s has a urlRewrite (S27)", label, name)
			}
		}
	}
}

func TestGatewayAdminOnLoopback(t *testing.T) {
	objs := render(t, minimal, "evals.gateJob.render=true")
	cfg, _ := deploymentGatewayConfig(t, objs)
	gate, _ := gateJobGatewayConfig(t, objs)
	for label, c := range map[string]map[string]any{"deployment": cfg, "gate Job": gate} {
		for key, want := range map[string]string{
			"config.adminAddr":     "127.0.0.1:15000",
			"config.statsAddr":     "0.0.0.0:15020",
			"config.readinessAddr": "0.0.0.0:15021",
		} {
			if got, _ := lookup(c, key); got != want {
				t.Errorf("%s %s = %v, want %s", label, key, got, want)
			}
		}
	}
}

func TestGatewayAdminPortNeverExposed(t *testing.T) {
	renders := map[string][]object{}
	for _, values := range ciValues {
		renders[values] = render(t, values)
	}
	renders["minimal+gate"] = render(t, minimal, "evals.gateJob.render=true")
	for label, objs := range renders {
		for _, s := range services(t, objs) {
			for _, p := range s.Spec.Ports {
				if p.Port == 15000 || fmt.Sprint(p.TargetPort) == "15000" {
					t.Errorf("%s: Service %s exposes 15000", label, s.Metadata.Name)
				}
			}
		}
		for _, p := range pods(t, objs) {
			for _, c := range p.spec.all() {
				for _, port := range c.Ports {
					if port.ContainerPort == 15000 {
						t.Errorf("%s: %s container %s lists containerPort 15000", label, p, c.Name)
					}
				}
				if slices.Contains(probePorts(c), "15000") {
					t.Errorf("%s: %s container %s probes 15000", label, p, c.Name)
				}
			}
		}
		for _, o := range ofKind(objs, "NetworkPolicy") {
			if strings.Contains(objectText(t, o), "15000") {
				t.Errorf("%s: NetworkPolicy %s names port 15000", label, o.Metadata.Name)
			}
		}
	}
}

func TestGatewayTokenGuard(t *testing.T) {
	objs := render(t, allFeatures)
	spec := deploymentPod(t, objs, "luma-gateway")
	if len(spec.InitContainers) != 1 || spec.InitContainers[0].Name != "token-guard" {
		t.Fatalf("gateway initContainers = %v, want token-guard only", spec.InitContainers)
	}
	g := spec.InitContainers[0]
	if g.Image != coreImageAll {
		t.Errorf("token-guard image %q, want the core image %q", g.Image, coreImageAll)
	}
	if !slices.Equal(g.Command, []string{"/luma-core"}) || !slices.Equal(g.Args, []string{"gateway-token-check"}) {
		t.Errorf("token-guard runs %q %q, want [/luma-core] [gateway-token-check]", g.Command, g.Args)
	}
	if g.RestartPolicy != "" {
		t.Errorf("token-guard restartPolicy %q: it must run to completion before the gateway", g.RestartPolicy)
	}
	want := []keyRef{{"site-internal", "GATEWAY_TOKEN_INTERACTIVE"}, {"site-internal", "GATEWAY_TOKEN_CI"}}
	for _, c := range []container{g, spec.container(t, "gateway")} {
		got := secretRefs(c)
		slices.SortFunc(got, func(a, b keyRef) int { return strings.Compare(b.Key, a.Key) })
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s token refs = %v, want %v", c.Name, got, want)
		}
		for _, n := range []string{"GATEWAY_TOKEN_INTERACTIVE", "GATEWAY_TOKEN_CI"} {
			c.mustEnv(t, n)
		}
	}
	if len(g.Env) != 2 || len(g.VolumeMounts) != 0 {
		t.Errorf("token-guard has env %v and mounts %v, want the two tokens only", g.Env, g.VolumeMounts)
	}
	sc := g.SecurityContext
	if sc == nil || sc.AllowPrivilegeEscalation == nil || *sc.AllowPrivilegeEscalation || sc.ReadOnlyRootFilesystem == nil ||
		!*sc.ReadOnlyRootFilesystem || sc.Capabilities == nil || !slices.Equal(sc.Capabilities.Drop, []string{"ALL"}) {
		t.Errorf("token-guard securityContext %+v is not restricted", sc)
	}
	// The gate Job carries one route, so it has no guard.
	for _, c := range podOf(t, objs, "Job", "luma-evals-gate").spec.all() {
		if c.Name == "token-guard" || slices.Contains(c.Args, "gateway-token-check") {
			t.Errorf("the gate Job runs a token guard (%s)", c.Name)
		}
	}
}

func TestGatewayHasNoPromptCaching(t *testing.T) {
	objs := render(t, minimal, "evals.gateJob.render=true")
	cfg, _ := deploymentGatewayConfig(t, objs)
	gate, _ := gateJobGatewayConfig(t, objs)
	for label, c := range map[string]map[string]any{"deployment": cfg, "gate Job": gate} {
		for _, k := range keysIn(c) {
			if strings.Contains(strings.ToLower(k), "promptcaching") {
				t.Errorf("%s config sets %s: the gateway must add no cache markers", label, k)
			}
		}
	}
}

func TestGatewayTwoReplicasPDB(t *testing.T) {
	type pdb struct {
		Spec struct {
			MinAvailable   *int `yaml:"minAvailable"`
			MaxUnavailable any  `yaml:"maxUnavailable"`
			Selector       struct {
				MatchLabels map[string]string `yaml:"matchLabels"`
			} `yaml:"selector"`
		} `yaml:"spec"`
	}
	for values, replicas := range map[string]int{minimal: 2, allFeatures: 3} {
		objs := render(t, values)
		w := mustDeployment(t, objs, "luma-gateway")
		if w.Spec.Replicas == nil || *w.Spec.Replicas != replicas {
			t.Errorf("%s: gateway replicas = %v, want %d", values, val(w.Spec.Replicas), replicas)
		}
		var b pdb
		mustFind(t, objs, "PodDisruptionBudget", "luma-gateway").decode(t, &b)
		if b.Spec.MinAvailable == nil || *b.Spec.MinAvailable != 1 || b.Spec.MaxUnavailable != nil {
			t.Errorf("%s: PDB minAvailable %v maxUnavailable %v, want minAvailable 1", values, val(b.Spec.MinAvailable), b.Spec.MaxUnavailable)
		}
		if !selects(b.Spec.Selector.MatchLabels, w.Spec.Template.Metadata.Labels) || b.Spec.Selector.MatchLabels["app.kubernetes.io/component"] != "gateway" {
			t.Errorf("%s: PDB selector %v does not select the gateway pods %v", values, b.Spec.Selector.MatchLabels, w.Spec.Template.Metadata.Labels)
		}
	}
	// Preferred anti-affinity across nodes, unless the site sets its own.
	spec := deploymentPod(t, render(t, minimal), "luma-gateway")
	terms, _ := lookup(spec.Affinity, "podAntiAffinity.preferredDuringSchedulingIgnoredDuringExecution")
	list, _ := terms.([]any)
	if len(list) != 1 {
		t.Fatalf("gateway anti-affinity = %v, want one preferred term", spec.Affinity)
	}
	term := list[0].(map[string]any)
	if key, _ := lookup(term, "podAffinityTerm.topologyKey"); key != "kubernetes.io/hostname" {
		t.Errorf("gateway anti-affinity topologyKey = %v, want kubernetes.io/hostname", key)
	}
	sel, _ := lookup(term, "podAffinityTerm.labelSelector")
	if ml, _ := sel.(map[string]any)["matchLabels"].(map[string]any); ml["app.kubernetes.io/component"] != "gateway" {
		t.Errorf("gateway anti-affinity selects %v, want the gateway pods", sel)
	}
	if _, ok := spec.Affinity["podAntiAffinity"].(map[string]any)["requiredDuringSchedulingIgnoredDuringExecution"]; ok {
		t.Error("gateway anti-affinity is required; it must be preferred")
	}
	// One replica: no PDB, or it would block every node drain.
	if _, ok := find(render(t, minimal, "gateway.replicas=1"), "PodDisruptionBudget", "luma-gateway"); ok {
		t.Error("gateway.replicas=1 renders a minAvailable 1 PDB, which blocks drains")
	}
}

func TestGateJobGatewayHasOnlyCiRoute(t *testing.T) {
	if _, ok := find(render(t, minimal), "Job", "luma-evals-gate"); ok {
		t.Error("the gate Job renders with evals.gateJob.render false")
	}
	// As the deploy plan renders it: --show-only, evals not enabled.
	out, err := helmTemplateFlags(minimal, "--set", "evals.gateJob.render=true", "--show-only", "templates/evals-gate-job.yaml")
	if err != nil {
		t.Fatal(err)
	}
	only := parse(t, out)
	if len(only) != 1 || only[0].Kind != "Job" || only[0].Metadata.Name != "luma-evals-gate" {
		t.Fatalf("--show-only templates/evals-gate-job.yaml renders %d objects, want Job luma-evals-gate alone", len(only))
	}
	objs := render(t, minimal, "evals.gateJob.render=true")
	o := mustFind(t, objs, "Job", "luma-evals-gate")
	if text := strings.ToLower(objectText(t, o)); strings.Contains(text, "interactive") {
		t.Error("the gate Job names the interactive route, key or token")
	}
	cfg, _ := gateJobGatewayConfig(t, objs)
	if got := routeNames(t, cfg); !slices.Equal(got, []string{"ci"}) {
		t.Errorf("gate Job routes = %v, want [ci]", got)
	}
	var job struct {
		Spec struct {
			BackoffLimit            *int `yaml:"backoffLimit"`
			TTLSecondsAfterFinished *int `yaml:"ttlSecondsAfterFinished"`
		} `yaml:"spec"`
	}
	o.decode(t, &job)
	if v := job.Spec.TTLSecondsAfterFinished; v == nil || *v != 600 {
		t.Errorf("gate Job ttlSecondsAfterFinished = %v, want 600", val(v))
	}
	if v := job.Spec.BackoffLimit; v == nil || *v != 0 {
		t.Errorf("gate Job backoffLimit = %v, want 0", val(v))
	}
	spec := podOf(t, objs, "Job", "luma-evals-gate").spec
	if len(spec.InitContainers) != 1 {
		t.Fatalf("gate Job initContainers = %d, want the gateway sidecar alone", len(spec.InitContainers))
	}
	gw := spec.InitContainers[0]
	if gw.Name != "gateway" || gw.RestartPolicy != "Always" || gw.Image != gatewayImage {
		t.Errorf("gate Job sidecar = %s restartPolicy %q image %s, want a native sidecar gateway", gw.Name, gw.RestartPolicy, gw.Image)
	}
	if gw.StartupProbe == nil || gw.StartupProbe.HTTPGet == nil || fmt.Sprint(gw.StartupProbe.HTTPGet.Port) != "15021" {
		t.Errorf("gate Job sidecar startupProbe = %+v, want :15021 (evals start once it is ready)", gw.StartupProbe)
	}
	if got := secretRefs(gw); !reflect.DeepEqual(got, []keyRef{{"luma-internal", "GATEWAY_TOKEN_CI"}}) {
		t.Errorf("gate Job sidecar token refs = %v, want luma-internal/GATEWAY_TOKEN_CI only", got)
	}
	v := mountedVolume(t, spec, gw, "/run/secrets/anthropic")
	if v.Secret == nil || v.Secret.SecretName != "luma-anthropic" || !reflect.DeepEqual(v.Secret.Items, []keyPath{{"ANTHROPIC_KEY_CI", "ci"}}) {
		t.Errorf("gate Job anthropic volume = %+v, want luma-anthropic ANTHROPIC_KEY_CI -> ci only", v.Secret)
	}
	ev := spec.container(t, "evals")
	if want := []string{"/app/dist/evals/main.js", "run", "--suite", "gate", "--gateway", "http://127.0.0.1:8080/ci"}; !slices.Equal(ev.Args, want) {
		t.Errorf("gate Job evals args = %q, want %q", ev.Args, want)
	}
}

// ---- smokescreen `web` ----

// defaultDenyRanges is C8's list, typed from the plan: no ::ffff:0:0/96,
// which Go reads as 0.0.0.0/0.
var defaultDenyRanges = []string{
	"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16", "127.0.0.0/8",
	"0.0.0.0/8", "192.0.0.0/24", "198.18.0.0/15", "240.0.0.0/4", "fc00::/7", "fe80::/10",
	"::1/128", "64:ff9b::/96", "64:ff9b:1::/48", "2002::/16", "2001::/32",
}

// TestEgressRejectsIPv4MappedRanges: Go folds an IPv4-mapped CIDR to IPv4,
// so ::ffff:0:0/96 is 0.0.0.0/0 to smokescreen. As a deny range it refuses
// every IPv4 host; as an allow range (checked first) it admits every private
// one. Either fails the render.
func TestEgressRejectsIPv4MappedRanges(t *testing.T) {
	for _, tc := range []struct{ key, list, want string }{
		{"egress.web.extraDenyRanges", `["::ffff:0:0/96"]`, "::ffff:0:0/96"},
		{"egress.web.denyRanges", `["10.0.0.0/8", "::FFFF:10.0.0.0/104"]`, "::FFFF:10.0.0.0/104"},
		{"egress.web.allowRanges", `["::ffff:0:0/96"]`, "::ffff:0:0/96"},
		{"egress.web.allowRanges", `["0:0:0:0:0:ffff:a00:0/104"]`, "0:0:0:0:0:ffff:a00:0/104"},
	} {
		_, err := helmTemplateFlags(minimal, "--set-json", tc.key+"="+tc.list)
		if err == nil || !strings.Contains(err.Error(), tc.want) || !strings.Contains(err.Error(), "IPv4-mapped") {
			t.Errorf("%s=%s: helm template err = %v, want a failure naming %s as IPv4-mapped", tc.key, tc.list, err, tc.want)
		}
	}
	// Other IPv6 ranges, NAT64 included, render.
	if _, err := helmTemplateFlags(minimal, "--set-json", `egress.web.extraDenyRanges=["2001:db8::/32", "64:ff9b::/96"]`); err != nil {
		t.Errorf("plain IPv6 deny ranges failed to render: %v", err)
	}
}

func smokescreenConfig(t *testing.T, objs []object) (cfg, acl map[string]any) {
	t.Helper()
	d := configMapData(t, objs, "luma-egress-web")
	if len(d) != 2 {
		t.Errorf("ConfigMap luma-egress-web keys = %v, want config.yaml and acl.yaml", slices.Sorted(mapKeys(d)))
	}
	return parseYAMLMap(t, "smokescreen config.yaml", d["config.yaml"]), parseYAMLMap(t, "smokescreen acl.yaml", d["acl.yaml"])
}

func stringList(v any) []string {
	var out []string
	for _, x := range v.([]any) {
		out = append(out, fmt.Sprint(x))
	}
	return out
}

func TestDefaultDenyRangesPresent(t *testing.T) {
	cfg, _ := smokescreenConfig(t, render(t, minimal))
	if got := stringList(cfg["deny_ranges"]); !slices.Equal(got, defaultDenyRanges) {
		t.Errorf("minimal deny_ranges = %v, want %v", got, defaultDenyRanges)
	}
	for _, k := range []string{"allow_ranges", "deny_addresses"} {
		if got, ok := cfg[k].([]any); !ok || len(got) != 0 {
			t.Errorf("minimal %s = %#v, want []", k, cfg[k])
		}
	}
	cfg, _ = smokescreenConfig(t, render(t, allFeatures))
	if got, want := stringList(cfg["deny_ranges"]), append(slices.Clone(defaultDenyRanges), "203.0.113.0/24"); !slices.Equal(got, want) {
		t.Errorf("all-features deny_ranges = %v, want the defaults then extraDenyRanges %v", got, want)
	}
	if got := stringList(cfg["deny_addresses"]); !slices.Equal(got, []string{"198.51.100.7"}) {
		t.Errorf("all-features deny_addresses = %v", got)
	}
	if got := stringList(cfg["allow_ranges"]); !slices.Equal(got, []string{"10.244.0.0/16"}) {
		t.Errorf("all-features allow_ranges = %v", got)
	}
}

func TestSmokescreenConfigKeys(t *testing.T) {
	objs := render(t, minimal)
	cfg, acl := smokescreenConfig(t, objs)
	// smokescreen v0.1.0 loads its config strictly: these keys and no others.
	keys := slices.Sorted(mapKeys(cfg))
	if want := []string{"acl_file", "allow_missing_role", "allow_ranges", "deny_addresses", "deny_ranges", "exit_timeout", "idle_timeout"}; !slices.Equal(keys, want) {
		t.Errorf("smokescreen config keys = %v, want %v", keys, want)
	}
	for k, want := range map[string]any{"allow_missing_role": true, "idle_timeout": "600s", "exit_timeout": "20s", "acl_file": "/etc/smokescreen/acl.yaml"} {
		if cfg[k] != want {
			t.Errorf("smokescreen %s = %#v, want %#v", k, cfg[k], want)
		}
	}
	spec := deploymentPod(t, objs, "luma-egress-web")
	c := spec.container(t, "smokescreen")
	if want := []string{"--config-file", "/etc/smokescreen/config.yaml", "--expose-prometheus-metrics", "--prometheus-port", "9810"}; !slices.Equal(c.Args, want) {
		t.Errorf("smokescreen args = %q, want %q", c.Args, want)
	}
	v := mountedVolume(t, spec, c, "/etc/smokescreen")
	if v.ConfigMap == nil || v.ConfigMap.Name != "luma-egress-web" {
		t.Errorf("smokescreen /etc/smokescreen = %+v, want ConfigMap luma-egress-web", v)
	}
	if g := spec.TerminationGracePeriodSeconds; g == nil || *g != 30 {
		t.Errorf("smokescreen terminationGracePeriodSeconds = %v, want 30", val(g))
	}
	if acl["version"] != "v1" || !reflect.DeepEqual(acl["services"], []any{}) {
		t.Errorf("ACL version %v services %v, want v1 and []", acl["version"], acl["services"])
	}
	if a, _ := lookup(acl, "default.action"); a != "open" {
		t.Errorf("ACL default action = %v, want open (the global deny list still applies)", a)
	}
	for _, values := range []string{minimal, allFeatures} {
		_, acl := smokescreenConfig(t, render(t, values))
		want := slices.Clone(exfilDeny)
		if values == allFeatures {
			want = append(want, "discord.com", "*.discord.com")
		}
		if got := stringList(acl["global_deny_list"]); !slices.Equal(got, want) {
			t.Errorf("%s: global_deny_list = %v, want globalDenyList then extraGlobalDenyList", values, got)
		}
	}
}

// exfilDeny is the curated exfil-deny list (section 13.2), typed from Task
// 26b in plan order: tunnels, request catchers, OAST, paste and file drop,
// messaging webhooks.
var exfilDeny = []string{
	"*.ngrok.io", "*.ngrok.app", "*.ngrok-free.app", "*.ngrok.dev", "*.ngrok-free.dev", "*.trycloudflare.com",
	"*.loca.lt", "*.localtunnel.me", "*.localhost.run", "*.lhr.life", "*.serveo.net", "*.pagekite.me",
	"*.bore.pub", "*.devtunnels.ms", "*.pinggy.link", "*.pinggy.online", "*.tunnelmole.net", "*.zrok.io",
	"webhook.site", "*.webhook.site", "*.requestcatcher.com", "requestbin.com", "*.requestbin.com", "*.pipedream.net",
	"beeceptor.com", "*.beeceptor.com", "hookbin.com", "*.hookbin.com", "requestinspector.com", "*.requestinspector.com",
	"postb.in", "*.postb.in", "interact.sh", "*.interact.sh", "*.oast.fun", "*.oast.pro",
	"*.oast.live", "*.oast.site", "*.oast.online", "*.oast.me", "*.burpcollaborator.net", "*.oastify.com",
	"*.dnslog.cn", "*.ceye.io", "canarytokens.com", "*.canarytokens.com", "*.canarytokens.org", "pastebin.com",
	"*.pastebin.com", "paste.ee", "hastebin.com", "dpaste.org", "dpaste.com", "rentry.co",
	"rentry.org", "paste.rs", "ix.io", "sprunge.us", "termbin.com", "transfer.sh",
	"*.transfer.sh", "file.io", "0x0.st", "temp.sh", "bashupload.com", "catbox.moe",
	"*.catbox.moe", "gofile.io", "*.gofile.io", "oshi.at", "uguu.se", "*.uguu.se",
	"filebin.net", "*.filebin.net", "pixeldrain.com", "tmpfiles.org", "privatebin.net", "controlc.com",
	"justpaste.it", "api.telegram.org", "hooks.slack.com", "ntfy.sh",
}

func TestExfilDenyListPairsApexes(t *testing.T) {
	// Apexes that serve the same thing as their subdomains (Task 26b).
	apexes := []string{
		"webhook.site", "requestbin.com", "beeceptor.com", "hookbin.com", "requestinspector.com", "postb.in",
		"interact.sh", "canarytokens.com", "pastebin.com", "transfer.sh", "catbox.moe", "gofile.io",
		"uguu.se", "filebin.net",
	}
	_, acl := smokescreenConfig(t, render(t, minimal))
	list := stringList(acl["global_deny_list"])
	for _, a := range apexes {
		if !slices.Contains(list, a) || !slices.Contains(list, "*."+a) {
			t.Errorf("deny list lacks %s or *.%s", a, a)
		}
	}
	for _, e := range list {
		if apex, ok := strings.CutPrefix(e, "*."); ok && slices.Contains(apexes, apex) && !slices.Contains(list, apex) {
			t.Errorf("%s is denied but its apex %s is not", e, apex)
		}
	}
}

func TestEgressWebOneService(t *testing.T) {
	objs := render(t, minimal)
	p := podOf(t, objs, "Deployment", "luma-egress-web")
	var selecting []service
	for _, s := range services(t, objs) {
		if selects(s.Spec.Selector, p.meta.Labels) {
			selecting = append(selecting, s)
		}
	}
	if len(selecting) != 1 || selecting[0].Metadata.Name != "luma-egress-web" {
		var names []string
		for _, s := range selecting {
			names = append(names, s.Metadata.Name)
		}
		t.Fatalf("Services selecting the smokescreen pods = %v, want luma-egress-web alone (D18)", names)
	}
	var ports []string
	for _, sp := range selecting[0].Spec.Ports {
		ports = append(ports, fmt.Sprintf("%s=%d", sp.Name, sp.Port))
	}
	if !slices.Equal(ports, []string{"proxy=4750", "metrics=9810"}) {
		t.Errorf("luma-egress-web ports = %v, want proxy=4750 metrics=9810", ports)
	}
}

// matchesHost is smokescreen's HostMatchesGlob: `*.x` matches x's
// subdomains, never x; anything else matches only itself.
func matchesHost(glob, host string) bool {
	g := strings.TrimSuffix(strings.ToLower(glob), ".")
	if rest, ok := strings.CutPrefix(g, "*."); ok {
		return strings.HasSuffix(host, "."+rest)
	}
	return g == host
}

func TestEgressAllowsAnthropicDomainCheck(t *testing.T) {
	_, acl := smokescreenConfig(t, render(t, minimal))
	for _, e := range stringList(acl["global_deny_list"]) {
		if matchesHost(e, "api.anthropic.com") {
			t.Errorf("the default deny list's %q matches api.anthropic.com (S33)", e)
		}
	}
	for _, tc := range []struct{ key, list string }{
		{"egress.web.acl.extraGlobalDenyList", `["*.anthropic.com"]`},
		{"egress.web.acl.extraGlobalDenyList", `["api.anthropic.com"]`},
		{"egress.web.acl.extraGlobalDenyList", `["*.com"]`},
		{"egress.web.acl.extraGlobalDenyList", `["API.Anthropic.com."]`},
		{"egress.web.acl.globalDenyList", `["pastebin.com", "*.anthropic.com"]`},
	} {
		_, err := helmTemplateFlags(minimal, "--set-json", tc.key+"="+tc.list)
		if err == nil || !strings.Contains(err.Error(), "api.anthropic.com") {
			t.Errorf("%s=%s: helm template err = %v, want a failure naming api.anthropic.com", tc.key, tc.list, err)
		}
	}
	// A subdomain glob below the host does not match it, so it renders.
	if _, err := helmTemplateFlags(minimal, "--set-json", `egress.web.acl.extraGlobalDenyList=["*.api.anthropic.com"]`); err != nil {
		t.Errorf("*.api.anthropic.com does not match api.anthropic.com, yet: %v", err)
	}
}

// ---- rollout and CronJobs ----

func TestConfigChecksumsRollPods(t *testing.T) {
	ann := func(objs []object, name, key string) string {
		t.Helper()
		a := mustDeployment(t, objs, name).Spec.Template.Metadata.Annotations[key]
		if !strings.HasPrefix(key, "checksum/") || len(a) != 64 {
			t.Errorf("%s pod annotation %s = %q, want a sha256", name, key, a)
		}
		return a
	}
	base := render(t, minimal)
	other := render(t, minimal, "core.timezone=Etc/UTC") // touches neither config
	for _, k := range []struct{ deploy, key, set string }{
		{"luma-gateway", "checksum/config", "gateway.upstream.port=8443"},
		{"luma-egress-web", "checksum/config", "egress.web.extraDenyRanges={203.0.113.0/24}"},
		{"luma-egress-web", "checksum/acl", "egress.web.acl.extraGlobalDenyList={discord.com}"},
	} {
		a := ann(base, k.deploy, k.key)
		if b := ann(render(t, minimal, k.set), k.deploy, k.key); a == b {
			t.Errorf("%s %s did not change with %s", k.deploy, k.key, k.set)
		}
		if c := ann(other, k.deploy, k.key); a != c {
			t.Errorf("%s %s changed with an unrelated value", k.deploy, k.key)
		}
	}
	// The ACL and the config roll independently.
	if a, b := ann(base, "luma-egress-web", "checksum/config"), ann(render(t, minimal, "egress.web.acl.extraGlobalDenyList={discord.com}"), "luma-egress-web", "checksum/config"); a != b {
		t.Error("an ACL change moved checksum/config")
	}
}

type cronJob struct {
	Spec struct {
		Schedule          string `yaml:"schedule"`
		TimeZone          string `yaml:"timeZone"`
		ConcurrencyPolicy string `yaml:"concurrencyPolicy"`
		JobTemplate       struct {
			Spec struct {
				BackoffLimit            *int `yaml:"backoffLimit"`
				ActiveDeadlineSeconds   *int `yaml:"activeDeadlineSeconds"`
				TTLSecondsAfterFinished *int `yaml:"ttlSecondsAfterFinished"`
				Template                struct {
					Spec struct {
						RestartPolicy string `yaml:"restartPolicy"`
					} `yaml:"spec"`
				} `yaml:"template"`
			} `yaml:"spec"`
		} `yaml:"jobTemplate"`
	} `yaml:"spec"`
}

func TestEvalCronJobsForbidConcurrencyAndUseBatchPriority(t *testing.T) {
	for values, priority := range map[string]string{allFeatures: "site-batch", shed: "luma-batch"} {
		objs := render(t, values)
		for name, schedule := range map[string]string{"luma-evals-nightly": "0 3 * * *", "luma-evals-weekly": "0 4 * * 1"} {
			var cj cronJob
			mustFind(t, objs, "CronJob", name).decode(t, &cj)
			js := cj.Spec.JobTemplate.Spec
			if cj.Spec.Schedule != schedule || cj.Spec.ConcurrencyPolicy != "Forbid" {
				t.Errorf("%s: %s schedule %q concurrency %q, want %q Forbid", values, name, cj.Spec.Schedule, cj.Spec.ConcurrencyPolicy, schedule)
			}
			if val(js.BackoffLimit) != 0 || val(js.ActiveDeadlineSeconds) != 1800 || val(js.TTLSecondsAfterFinished) != 86400 {
				t.Errorf("%s: %s backoffLimit %v activeDeadline %v ttl %v, want 0 1800 86400", values, name,
					val(js.BackoffLimit), val(js.ActiveDeadlineSeconds), val(js.TTLSecondsAfterFinished))
			}
			if js.Template.Spec.RestartPolicy != "Never" {
				t.Errorf("%s: %s restartPolicy %q, want Never", values, name, js.Template.Spec.RestartPolicy)
			}
			p := podOf(t, objs, "CronJob", name)
			if p.spec.PriorityClassName != priority || p.spec.ServiceAccountName != "luma-evals" {
				t.Errorf("%s: %s priority %q sa %q, want %s luma-evals", values, name, p.spec.PriorityClassName, p.spec.ServiceAccountName, priority)
			}
		}
		var rc cronJob
		mustFind(t, objs, "CronJob", "luma-usage-reconcile").decode(t, &rc)
		if rc.Spec.ConcurrencyPolicy != "Forbid" || rc.Spec.JobTemplate.Spec.Template.Spec.RestartPolicy != "Never" {
			t.Errorf("%s: reconcile concurrency %q restartPolicy %q", values, rc.Spec.ConcurrencyPolicy, rc.Spec.JobTemplate.Spec.Template.Spec.RestartPolicy)
		}
		wantSchedule, wantTZ := "30 7 * * *", "Etc/UTC"
		if values == allFeatures {
			wantSchedule, wantTZ = "15 8 * * *", "America/Los_Angeles"
		}
		if rc.Spec.Schedule != wantSchedule || rc.Spec.TimeZone != wantTZ {
			t.Errorf("%s: reconcile schedule %q timeZone %q, want %q %q", values, rc.Spec.Schedule, rc.Spec.TimeZone, wantSchedule, wantTZ)
		}
		if p := podOf(t, objs, "CronJob", "luma-usage-reconcile"); p.spec.PriorityClassName != priority || p.spec.ServiceAccountName != "luma-usage-reconcile" {
			t.Errorf("%s: reconcile priority %q sa %q", values, p.spec.PriorityClassName, p.spec.ServiceAccountName)
		}
	}
	if p := podOf(t, render(t, allFeatures), "Job", "luma-evals-gate"); p.spec.PriorityClassName != "site-batch" || p.spec.ServiceAccountName != "luma-evals" {
		t.Errorf("gate Job priority %q sa %q, want site-batch luma-evals", p.spec.PriorityClassName, p.spec.ServiceAccountName)
	}
}

func TestEvalsGetOnlyCiGatewayToken(t *testing.T) {
	objs := render(t, allFeatures)
	for _, w := range []struct{ kind, name string }{{"CronJob", "luma-evals-nightly"}, {"CronJob", "luma-evals-weekly"}, {"Job", "luma-evals-gate"}} {
		p := podOf(t, objs, w.kind, w.name)
		ev := p.spec.container(t, "evals")
		if got := secretRefs(ev); !reflect.DeepEqual(got, []keyRef{{"site-internal", "GATEWAY_TOKEN_CI"}}) {
			t.Errorf("%s evals reads Secrets %v, want site-internal/GATEWAY_TOKEN_CI only", p, got)
		}
		if e := ev.mustEnv(t, "LUMA_GATEWAY_TOKEN"); e.ValueFrom == nil || e.ValueFrom.SecretKeyRef == nil || e.ValueFrom.SecretKeyRef.Key != "GATEWAY_TOKEN_CI" {
			t.Errorf("%s LUMA_GATEWAY_TOKEN = %+v, want GATEWAY_TOKEN_CI", p, e)
		}
		if len(ev.EnvFrom) > 0 {
			t.Errorf("%s evals uses envFrom", p)
		}
		for _, m := range ev.VolumeMounts {
			if v := p.spec.volume(t, m.Name); v.Secret != nil {
				t.Errorf("%s evals mounts Secret %s", p, v.Secret.SecretName)
			}
		}
	}
}

func TestReconcileIsOnlyAdminKeyMount(t *testing.T) {
	const admin = "site-anthropic-admin"
	objs := render(t, allFeatures)
	for _, p := range pods(t, objs) {
		uses := false
		for _, v := range p.spec.Volumes {
			uses = uses || (v.Secret != nil && v.Secret.SecretName == admin)
		}
		for _, c := range p.spec.all() {
			for _, r := range secretRefs(c) {
				uses = uses || r.Name == admin
			}
		}
		if uses != (p.kind == "CronJob" && p.name == "luma-usage-reconcile") {
			t.Errorf("%s uses %s: %v", p, admin, uses)
		}
	}
	p := podOf(t, objs, "CronJob", "luma-usage-reconcile")
	c := p.spec.container(t, "reconcile")
	v := mountedVolume(t, p.spec, c, "/run/secrets/anthropic-admin")
	if v.Secret == nil || v.Secret.SecretName != admin || !reflect.DeepEqual(v.Secret.Items, []keyPath{{"ANTHROPIC_ADMIN_KEY", "key"}}) {
		t.Errorf("reconcile admin volume = %+v, want %s ANTHROPIC_ADMIN_KEY -> key", v.Secret, admin)
	}
	if e := c.mustEnv(t, "LUMA_ANTHROPIC_ADMIN_KEY_FILE"); e.Value != "/run/secrets/anthropic-admin/key" {
		t.Errorf("LUMA_ANTHROPIC_ADMIN_KEY_FILE = %q", e.Value)
	}
	if refs := secretRefs(c); len(refs) != 0 {
		t.Errorf("reconcile reads Secret env %v, want none (the key is a file)", refs)
	}
	for _, vol := range p.spec.Volumes {
		if vol.Secret != nil && vol.Secret.SecretName != admin {
			t.Errorf("reconcile mounts Secret %s", vol.Secret.SecretName)
		}
	}
}

func TestReconcileCommandArgsSplit(t *testing.T) {
	c := podOf(t, render(t, allFeatures), "CronJob", "luma-usage-reconcile").spec.container(t, "reconcile")
	if !slices.Equal(c.Command, []string{"/luma-core"}) || !slices.Equal(c.Args, []string{"usage-reconcile"}) {
		t.Errorf("reconcile runs %q %q, want [/luma-core] [usage-reconcile] (D10)", c.Command, c.Args)
	}
	if c.Image != coreImageAll {
		t.Errorf("reconcile image %q, want the core image %q", c.Image, coreImageAll)
	}
	// all-features sets {luma-all: luma-gateway}, which Helm merges into the
	// two default targets; luma-core refuses luma-all beside another.
	if e := c.mustEnv(t, "LUMA_RECONCILE_KEYS"); e.Value != "luma-all=luma-gateway" {
		t.Errorf("LUMA_RECONCILE_KEYS = %q, want luma-all=luma-gateway", e.Value)
	}
	// One target overridden: the other keeps its default, by target name.
	c = podOf(t, render(t, minimal, "usageReconcile.enabled=true", "usageReconcile.keys.luma-ci=site-ci-key"), "CronJob", "luma-usage-reconcile").spec.container(t, "reconcile")
	if e := c.mustEnv(t, "LUMA_RECONCILE_KEYS"); e.Value != "luma-ci=site-ci-key,luma-interactive=luma-gateway-interactive" {
		t.Errorf("LUMA_RECONCILE_KEYS = %q, want luma-ci=site-ci-key,luma-interactive=luma-gateway-interactive", e.Value)
	}
}

func TestEvalsMountGoldenTasksAndImage(t *testing.T) {
	// all-features names the site's ConfigMap; shed uses the chart's own.
	for _, tc := range []struct {
		label, configMap, image string
		objs                    []object
	}{
		{allFeatures, "site-evals", condImageAll, render(t, allFeatures)},
		{shed, "luma-evals", "ghcr.io/christopherjmiller/luma-conductor:0.1.0", render(t, shed, "evals.gateJob.render=true")},
	} {
		values, cm, wantImage, objs := tc.label, tc.configMap, tc.image, tc.objs
		for _, w := range []struct{ kind, name, suite string }{
			{"CronJob", "luma-evals-nightly", "nightly"}, {"CronJob", "luma-evals-weekly", "weekly"}, {"Job", "luma-evals-gate", "gate"},
		} {
			p := podOf(t, objs, w.kind, w.name)
			ev := p.spec.container(t, "evals")
			if v := mountedVolume(t, p.spec, ev, "/etc/luma/evals"); v.ConfigMap == nil || v.ConfigMap.Name != cm {
				t.Errorf("%s: %s /etc/luma/evals = %+v, want ConfigMap %s", values, p, v.ConfigMap, cm)
			}
			if e := ev.mustEnv(t, "LUMA_IMAGE"); e.Value != wantImage || ev.Image != wantImage {
				t.Errorf("%s: %s LUMA_IMAGE %q image %q, want the conductor image %q", values, p, e.Value, ev.Image, wantImage)
			}
			if !slices.Equal(ev.Command, []string{"/nodejs/bin/node"}) || !slices.Equal(ev.Args[:4], []string{"/app/dist/evals/main.js", "run", "--suite", w.suite}) {
				t.Errorf("%s: %s runs %q %q", values, p, ev.Command, ev.Args)
			}
		}
	}
	// The chart's own golden tasks are agents/*/evals/*.yaml, flat, byte for byte.
	data := configMapData(t, render(t, shed), "luma-evals")
	files, err := filepath.Glob(filepath.Join(repoRoot, "agents/*/evals/*.yaml"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no golden tasks under agents/: %v", err)
	}
	if len(data) != len(files) {
		t.Errorf("luma-evals has %d keys, want %d", len(data), len(files))
	}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if data[filepath.Base(f)] != string(b) {
			t.Errorf("luma-evals %s differs from %s", filepath.Base(f), f)
		}
	}
	if _, ok := find(render(t, minimal), "ConfigMap", "luma-evals"); ok {
		t.Error("evals disabled, yet ConfigMap luma-evals rendered")
	}
	if _, ok := find(render(t, allFeatures), "ConfigMap", "luma-evals"); ok {
		t.Error("evals.existingConfigMap is set, yet the chart's luma-evals rendered")
	}
}

func TestBatchPodsAdmittedByCoreNetworkPolicy(t *testing.T) {
	objs := render(t, allFeatures)
	var np struct {
		Spec struct {
			Ingress []struct {
				From []struct {
					PodSelector *struct {
						MatchLabels      map[string]string `yaml:"matchLabels"`
						MatchExpressions []struct {
							Key      string   `yaml:"key"`
							Operator string   `yaml:"operator"`
							Values   []string `yaml:"values"`
						} `yaml:"matchExpressions"`
					} `yaml:"podSelector"`
					NamespaceSelector any `yaml:"namespaceSelector"`
				} `yaml:"from"`
				Ports []struct {
					Port int `yaml:"port"`
				} `yaml:"ports"`
			} `yaml:"ingress"`
		} `yaml:"spec"`
	}
	mustFind(t, objs, "NetworkPolicy", "luma-core").decode(t, &np)
	admits := func(labels map[string]string) bool {
		for _, in := range np.Spec.Ingress {
			if len(in.Ports) != 1 || in.Ports[0].Port != 8081 {
				continue
			}
			for _, f := range in.From {
				if f.PodSelector == nil || f.NamespaceSelector != nil || !selects(f.PodSelector.MatchLabels, labels) {
					continue
				}
				ok := true
				for _, e := range f.PodSelector.MatchExpressions {
					ok = ok && e.Operator == "In" && slices.Contains(e.Values, labels[e.Key])
				}
				if ok {
					return true
				}
			}
		}
		return false
	}
	for _, w := range []struct{ kind, name, component string }{
		{"CronJob", "luma-evals-nightly", "evals"}, {"CronJob", "luma-evals-weekly", "evals"},
		{"Job", "luma-evals-gate", "evals"}, {"CronJob", "luma-usage-reconcile", "usage-reconcile"},
	} {
		p := podOf(t, objs, w.kind, w.name)
		l := p.meta.Labels
		if l["app.kubernetes.io/component"] != w.component || l["app.kubernetes.io/instance"] != release || l["app.kubernetes.io/name"] != "luma" {
			t.Errorf("%s pod labels %v, want component %s and the release's labels", p, l, w.component)
		}
		if !admits(l) {
			t.Errorf("NetworkPolicy luma-core does not admit %s to :8081", p)
		}
	}
	// The serving edge never reaches Core's internal port.
	for _, d := range []string{"luma-gateway", "luma-egress-web"} {
		if admits(podOf(t, objs, "Deployment", d).meta.Labels) {
			t.Errorf("NetworkPolicy luma-core admits %s to :8081", d)
		}
	}
}

// ---- monitors ----

func TestServiceMonitorLabels(t *testing.T) {
	if sms := ofKind(render(t, minimal), "ServiceMonitor"); len(sms) != 0 {
		t.Errorf("serviceMonitor.enabled false renders %d ServiceMonitors", len(sms))
	}
	objs := render(t, allFeatures)
	want := map[string]string{ // ServiceMonitor -> the one Service it scrapes
		"luma-core": "luma-core-internal", "luma-conductor": "luma-conductor",
		"luma-gateway": "luma-gateway", "luma-egress-web": "luma-egress-web",
	}
	sms := ofKind(objs, "ServiceMonitor")
	if len(sms) != len(want) {
		t.Errorf("%d ServiceMonitors, want %d", len(sms), len(want))
	}
	for _, o := range sms {
		if o.Metadata.Labels["release"] != "kube-prometheus-stack" || o.Metadata.Labels["app.kubernetes.io/instance"] != release {
			t.Errorf("ServiceMonitor %s labels %v, want serviceMonitor.labels and the release's", o.Metadata.Name, o.Metadata.Labels)
		}
		var sm struct {
			Spec struct {
				Selector struct {
					MatchLabels map[string]string `yaml:"matchLabels"`
				} `yaml:"selector"`
				NamespaceSelector struct {
					MatchNames []string `yaml:"matchNames"`
				} `yaml:"namespaceSelector"`
				Endpoints []struct {
					Port string `yaml:"port"`
					Path string `yaml:"path"`
				} `yaml:"endpoints"`
			} `yaml:"spec"`
		}
		o.decode(t, &sm)
		if len(sm.Spec.Endpoints) != 1 || sm.Spec.Endpoints[0].Port != "metrics" || sm.Spec.Endpoints[0].Path != "/metrics" {
			t.Errorf("ServiceMonitor %s endpoints %+v, want port metrics path /metrics", o.Metadata.Name, sm.Spec.Endpoints)
		}
		if !slices.Equal(sm.Spec.NamespaceSelector.MatchNames, []string{namespace}) {
			t.Errorf("ServiceMonitor %s namespaces %v, want [%s]", o.Metadata.Name, sm.Spec.NamespaceSelector.MatchNames, namespace)
		}
		var scraped []string
		for _, s := range services(t, objs) {
			if !selects(sm.Spec.Selector.MatchLabels, s.Metadata.Labels) {
				continue
			}
			for _, p := range s.Spec.Ports {
				if p.Name == "metrics" {
					scraped = append(scraped, s.Metadata.Name)
				}
			}
		}
		if w, ok := want[o.Metadata.Name]; !ok || !slices.Equal(scraped, []string{w}) {
			t.Errorf("ServiceMonitor %s scrapes %v, want [%s]", o.Metadata.Name, scraped, want[o.Metadata.Name])
		}
	}
}
