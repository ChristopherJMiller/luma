// Package chart renders charts/luma with `helm template` and asserts on the
// objects (Task 26a; Task 26b extends it). Every expected value is typed here
// from the plan's C6 and C8 tables, never read back from the chart.
package chart

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

const (
	repoRoot  = "../.."
	chartDir  = repoRoot + "/charts/luma"
	release   = "luma"
	namespace = "luma-test"

	// ciDir's files; e2e has its own values (test/e2e/values.yaml, Task 28a).
	minimal     = "minimal"
	allFeatures = "all-features"
	disabled    = "disabled"
	shed        = "shed"
)

// ciValues are every charts/luma/ci file; each test that walks "every
// render" walks these.
var ciValues = []string{minimal, allFeatures, disabled, shed}

// ---- rendering ----

type object struct {
	APIVersion string `yaml:"apiVersion"`
	Kind       string `yaml:"kind"`
	Metadata   meta   `yaml:"metadata"`
	node       yaml.Node
}

type meta struct {
	Name        string            `yaml:"name"`
	Namespace   string            `yaml:"namespace"`
	Labels      map[string]string `yaml:"labels"`
	Annotations map[string]string `yaml:"annotations"`
}

// decode decodes the whole object into out.
func (o object) decode(t *testing.T, out any) {
	t.Helper()
	if err := o.node.Decode(out); err != nil {
		t.Fatalf("decode %s/%s: %v", o.Kind, o.Metadata.Name, err)
	}
}

// tree is the object as generic YAML, for DeepEqual against typed values.
func (o object) tree(t *testing.T) map[string]any {
	t.Helper()
	var m map[string]any
	o.decode(t, &m)
	return m
}

// val shows a pointer's value in a failure message ("unset" for nil).
func val[T any](p *T) any {
	if p == nil {
		return "unset"
	}
	return *p
}

func helmTemplate(values string, sets ...string) (string, error) {
	var flags []string
	for _, s := range sets {
		flags = append(flags, "--set", s)
	}
	return helmTemplateFlags(values, flags...)
}

// helmTemplateFlags is helmTemplate with raw flags.
func helmTemplateFlags(values string, flags ...string) (string, error) {
	args := []string{"template", release, chartDir, "--namespace", namespace}
	if values != "" {
		args = append(args, "-f", filepath.Join(chartDir, "ci", values+"-values.yaml"))
	}
	args = append(args, flags...)
	var stdout, stderr bytes.Buffer
	cmd := exec.Command("helm", args...)
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		return stdout.String(), fmt.Errorf("helm %s: %w\n%s", strings.Join(args, " "), err, stderr.String())
	}
	return stdout.String(), nil
}

// render renders the chart with ci/<values>-values.yaml plus --set flags.
func render(t *testing.T, values string, sets ...string) []object {
	t.Helper()
	out, err := helmTemplate(values, sets...)
	if err != nil {
		t.Fatal(err)
	}
	return parse(t, out)
}

func parse(t *testing.T, out string) []object {
	t.Helper()
	var objs []object
	dec := yaml.NewDecoder(strings.NewReader(out))
	for {
		var n yaml.Node
		err := dec.Decode(&n)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("parse helm output: %v", err)
		}
		if n.Kind != yaml.DocumentNode || len(n.Content) == 0 || n.Content[0].Kind != yaml.MappingNode {
			continue // an empty document
		}
		o := object{node: *n.Content[0]}
		if err := o.node.Decode(&o); err != nil {
			t.Fatalf("parse object: %v", err)
		}
		if o.Kind == "" {
			t.Fatalf("an object without a kind:\n%s", out)
		}
		objs = append(objs, o)
	}
	return objs
}

func find(objs []object, kind, name string) (object, bool) {
	for _, o := range objs {
		if o.Kind == kind && o.Metadata.Name == name {
			return o, true
		}
	}
	return object{}, false
}

func mustFind(t *testing.T, objs []object, kind, name string) object {
	t.Helper()
	o, ok := find(objs, kind, name)
	if !ok {
		var have []string
		for _, o := range objs {
			have = append(have, o.Kind+"/"+o.Metadata.Name)
		}
		t.Fatalf("no %s %s rendered; have %v", kind, name, have)
	}
	return o
}

func ofKind(objs []object, kind string) []object {
	var out []object
	for _, o := range objs {
		if o.Kind == kind {
			out = append(out, o)
		}
	}
	return out
}

// ---- pod specs ----

type workload struct {
	Kind     string `yaml:"kind"`
	Metadata meta   `yaml:"metadata"`
	Spec     struct {
		Replicas *int `yaml:"replicas"`
		Strategy struct {
			Type string `yaml:"type"`
		} `yaml:"strategy"`
		Selector struct {
			MatchLabels map[string]string `yaml:"matchLabels"`
		} `yaml:"selector"`
		Suspend     *bool       `yaml:"suspend"`
		Template    podTemplate `yaml:"template"`
		JobTemplate struct {
			Spec struct {
				Template podTemplate `yaml:"template"`
			} `yaml:"spec"`
		} `yaml:"jobTemplate"`
	} `yaml:"spec"`
}

type podTemplate struct {
	Metadata meta    `yaml:"metadata"`
	Spec     podSpec `yaml:"spec"`
}

type podSpec struct {
	ServiceAccountName            string               `yaml:"serviceAccountName"`
	AutomountServiceAccountToken  *bool                `yaml:"automountServiceAccountToken"`
	EnableServiceLinks            *bool                `yaml:"enableServiceLinks"`
	PriorityClassName             string               `yaml:"priorityClassName"`
	HostNetwork                   bool                 `yaml:"hostNetwork"`
	HostPID                       bool                 `yaml:"hostPID"`
	HostIPC                       bool                 `yaml:"hostIPC"`
	SecurityContext               *podSecurityContext  `yaml:"securityContext"`
	InitContainers                []container          `yaml:"initContainers"`
	Containers                    []container          `yaml:"containers"`
	Volumes                       []volume             `yaml:"volumes"`
	TerminationGracePeriodSeconds *int                 `yaml:"terminationGracePeriodSeconds"`
	HostAliases                   []map[string]any     `yaml:"hostAliases"`
	NodeSelector                  map[string]string    `yaml:"nodeSelector"`
	Tolerations                   []map[string]any     `yaml:"tolerations"`
	Affinity                      map[string]any       `yaml:"affinity"`
	Unknown                       map[string]yaml.Node `yaml:",inline"`
}

type seccomp struct {
	Type string `yaml:"type"`
}

type podSecurityContext struct {
	RunAsNonRoot   *bool    `yaml:"runAsNonRoot"`
	RunAsUser      *int     `yaml:"runAsUser"`
	SeccompProfile *seccomp `yaml:"seccompProfile"`
}

type containerSecurityContext struct {
	Privileged               *bool    `yaml:"privileged"`
	AllowPrivilegeEscalation *bool    `yaml:"allowPrivilegeEscalation"`
	ReadOnlyRootFilesystem   *bool    `yaml:"readOnlyRootFilesystem"`
	RunAsNonRoot             *bool    `yaml:"runAsNonRoot"`
	RunAsUser                *int     `yaml:"runAsUser"`
	SeccompProfile           *seccomp `yaml:"seccompProfile"`
	Capabilities             *struct {
		Add  []string `yaml:"add"`
		Drop []string `yaml:"drop"`
	} `yaml:"capabilities"`
}

type container struct {
	Name    string   `yaml:"name"`
	Image   string   `yaml:"image"`
	Command []string `yaml:"command"`
	Args    []string `yaml:"args"`
	Env     []envVar `yaml:"env"`
	EnvFrom []any    `yaml:"envFrom"`
	Ports   []struct {
		Name          string `yaml:"name"`
		ContainerPort int    `yaml:"containerPort"`
	} `yaml:"ports"`
	VolumeMounts []struct {
		Name      string `yaml:"name"`
		MountPath string `yaml:"mountPath"`
		ReadOnly  bool   `yaml:"readOnly"`
		SubPath   string `yaml:"subPath"`
	} `yaml:"volumeMounts"`
	Resources struct {
		Requests map[string]string `yaml:"requests"`
		Limits   map[string]string `yaml:"limits"`
	} `yaml:"resources"`
	SecurityContext *containerSecurityContext `yaml:"securityContext"`
	LivenessProbe   *probe                    `yaml:"livenessProbe"`
	ReadinessProbe  *probe                    `yaml:"readinessProbe"`
	StartupProbe    *probe                    `yaml:"startupProbe"`
	RestartPolicy   string                    `yaml:"restartPolicy"`
}

type probe struct {
	HTTPGet *struct {
		Path string `yaml:"path"`
		Port any    `yaml:"port"`
	} `yaml:"httpGet"`
	TCPSocket *struct {
		Port any `yaml:"port"`
	} `yaml:"tcpSocket"`
}

type envVar struct {
	Name      string `yaml:"name"`
	Value     string `yaml:"value"`
	ValueFrom *struct {
		SecretKeyRef    *keyRef `yaml:"secretKeyRef"`
		ConfigMapKeyRef *keyRef `yaml:"configMapKeyRef"`
		FieldRef        *struct {
			FieldPath string `yaml:"fieldPath"`
		} `yaml:"fieldRef"`
	} `yaml:"valueFrom"`
}

type keyRef struct {
	Name string `yaml:"name"`
	Key  string `yaml:"key"`
}

type keyPath struct {
	Key  string `yaml:"key"`
	Path string `yaml:"path"`
}

type volume struct {
	Name     string `yaml:"name"`
	EmptyDir *struct {
		Medium    string `yaml:"medium"`
		SizeLimit string `yaml:"sizeLimit"`
	} `yaml:"emptyDir"`
	ConfigMap *struct {
		Name  string    `yaml:"name"`
		Items []keyPath `yaml:"items"`
	} `yaml:"configMap"`
	Secret *struct {
		SecretName string    `yaml:"secretName"`
		Items      []keyPath `yaml:"items"`
	} `yaml:"secret"`
	Projected *struct {
		Sources []struct {
			ServiceAccountToken *struct {
				Audience          string `yaml:"audience"`
				ExpirationSeconds int    `yaml:"expirationSeconds"`
				Path              string `yaml:"path"`
			} `yaml:"serviceAccountToken"`
			ConfigMap *struct {
				Name  string    `yaml:"name"`
				Items []keyPath `yaml:"items"`
			} `yaml:"configMap"`
			Secret *struct {
				Name  string    `yaml:"name"`
				Items []keyPath `yaml:"items"`
			} `yaml:"secret"`
		} `yaml:"sources"`
	} `yaml:"projected"`
	HostPath any `yaml:"hostPath"`
}

var workloadKinds = []string{"Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job", "CronJob", "Pod"}

// pod is one rendered pod template: the workload's kind and name with it.
type pod struct {
	kind, name string
	meta       meta
	spec       podSpec
}

func (p pod) String() string { return p.kind + "/" + p.name }

func pods(t *testing.T, objs []object) []pod {
	t.Helper()
	var out []pod
	for _, o := range objs {
		if !slices.Contains(workloadKinds, o.Kind) {
			continue
		}
		var w workload
		o.decode(t, &w)
		switch o.Kind {
		case "Pod":
			var p struct {
				Spec podSpec `yaml:"spec"`
			}
			o.decode(t, &p)
			out = append(out, pod{o.Kind, o.Metadata.Name, o.Metadata, p.Spec})
		case "CronJob":
			tpl := w.Spec.JobTemplate.Spec.Template
			out = append(out, pod{o.Kind, o.Metadata.Name, tpl.Metadata, tpl.Spec})
		default:
			out = append(out, pod{o.Kind, o.Metadata.Name, w.Spec.Template.Metadata, w.Spec.Template.Spec})
		}
	}
	return out
}

func mustDeployment(t *testing.T, objs []object, name string) workload {
	t.Helper()
	var w workload
	mustFind(t, objs, "Deployment", name).decode(t, &w)
	return w
}

// deploymentPod is Deployment name's pod spec.
func deploymentPod(t *testing.T, objs []object, name string) podSpec {
	t.Helper()
	for _, p := range pods(t, objs) {
		if p.kind == "Deployment" && p.name == name {
			return p.spec
		}
	}
	t.Fatalf("no Deployment %s rendered", name)
	return podSpec{}
}

func (s podSpec) all() []container { return append(slices.Clone(s.InitContainers), s.Containers...) }

func (s podSpec) container(t *testing.T, name string) container {
	t.Helper()
	for _, c := range s.all() {
		if c.Name == name {
			return c
		}
	}
	t.Fatalf("no container %q", name)
	return container{}
}

func (s podSpec) volume(t *testing.T, name string) volume {
	t.Helper()
	for _, v := range s.Volumes {
		if v.Name == name {
			return v
		}
	}
	t.Fatalf("no volume %q", name)
	return volume{}
}

func (c container) env(name string) (envVar, bool) {
	for _, e := range c.Env {
		if e.Name == name {
			return e, true
		}
	}
	return envVar{}, false
}

func (c container) mustEnv(t *testing.T, name string) envVar {
	t.Helper()
	e, ok := c.env(name)
	if !ok {
		t.Fatalf("container %s has no env %s", c.Name, name)
	}
	return e
}

// mountFor is the volume mounted at path or at a directory above it.
func (c container) mountFor(path string) (string, string, bool) {
	best, bestPath := "", ""
	for _, m := range c.VolumeMounts {
		mp := strings.TrimSuffix(m.MountPath, "/")
		if (path == mp || strings.HasPrefix(path, mp+"/")) && len(mp) > len(bestPath) {
			best, bestPath = m.Name, mp
		}
	}
	return best, bestPath, best != ""
}

// ---- values ----

func readYAML(t *testing.T, path string) map[string]any {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := yaml.Unmarshal(b, &m); err != nil {
		t.Fatalf("%s: %v", path, err)
	}
	return m
}

// lookup walks a dotted path through nested maps.
func lookup(m map[string]any, path string) (any, bool) {
	var cur any = m
	for _, k := range strings.Split(path, ".") {
		mm, ok := cur.(map[string]any)
		if !ok {
			return nil, false
		}
		if cur, ok = mm[k]; !ok {
			return nil, false
		}
	}
	return cur, true
}

// quantity parses a Kubernetes memory quantity (plain, Ki/Mi/Gi/Ti, k/M/G).
func quantity(t *testing.T, s string) int64 {
	t.Helper()
	units := []struct {
		suffix string
		mult   int64
	}{{"Ki", 1 << 10}, {"Mi", 1 << 20}, {"Gi", 1 << 30}, {"Ti", 1 << 40}, {"k", 1e3}, {"M", 1e6}, {"G", 1e9}}
	for _, u := range units {
		if n, ok := strings.CutSuffix(s, u.suffix); ok {
			v, err := strconv.ParseInt(n, 10, 64)
			if err != nil {
				t.Fatalf("quantity %q: %v", s, err)
			}
			return v * u.mult
		}
	}
	v, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		t.Fatalf("quantity %q: %v", s, err)
	}
	return v
}

// ---- Images and topology ----

func TestImagesPinnedByDigestWhenSet(t *testing.T) {
	const appVersion = "0.1.0" // Chart.yaml
	// all-features sets a digest on every Luma image, minimal on none.
	want := map[string]map[string]string{
		allFeatures: {
			"core":      "ghcr.io/christopherjmiller/luma-core:" + appVersion + "@sha256:" + strings.Repeat("1", 64),
			"conductor": "ghcr.io/christopherjmiller/luma-conductor:" + appVersion + "@sha256:" + strings.Repeat("2", 64),
		},
		minimal: {
			"core":      "ghcr.io/christopherjmiller/luma-core:" + appVersion,
			"conductor": "ghcr.io/christopherjmiller/luma-conductor:" + appVersion,
		},
	}
	for values, images := range want {
		objs := render(t, values)
		for name, image := range images {
			c := deploymentPod(t, objs, "luma-"+name).container(t, name)
			if c.Image != image {
				t.Errorf("%s: %s image = %q, want %q", values, name, c.Image, image)
			}
		}
	}
	// A tag set by the site wins over appVersion, and keeps the digest.
	c := deploymentPod(t, render(t, allFeatures, "core.image.tag=sha-abc1234"), "luma-core").container(t, "core")
	if want := "ghcr.io/christopherjmiller/luma-core:sha-abc1234@sha256:" + strings.Repeat("1", 64); c.Image != want {
		t.Errorf("core image with a tag = %q, want %q", c.Image, want)
	}
	// Every image of every render that sets digests is pinned.
	for _, p := range pods(t, render(t, allFeatures)) {
		for _, c := range p.spec.all() {
			if !regexp.MustCompile(`^[^@\s]+:[^@\s]+@sha256:[0-9a-f]{64}$`).MatchString(c.Image) {
				t.Errorf("%s container %s image %q is not repository:tag@sha256:<digest>", p, c.Name, c.Image)
			}
		}
	}
}

func TestConductorRecreateSingleReplica(t *testing.T) {
	objs := render(t, minimal)
	for _, name := range []string{"luma-conductor", "luma-core"} {
		w := mustDeployment(t, objs, name)
		if w.Spec.Replicas == nil || *w.Spec.Replicas != 1 {
			t.Errorf("%s replicas = %v, want 1", name, val(w.Spec.Replicas))
		}
		if w.Spec.Strategy.Type != "Recreate" {
			t.Errorf("%s strategy = %q, want Recreate", name, w.Spec.Strategy.Type)
		}
	}
}

// ---- Secrets and env ----

func TestNoSecretObjects(t *testing.T) {
	for _, values := range ciValues {
		for _, o := range render(t, values) {
			if o.Kind == "Secret" || o.Kind == "SealedSecret" || o.Kind == "ExternalSecret" {
				t.Errorf("%s renders %s %s: the chart creates no Secrets", values, o.Kind, o.Metadata.Name)
			}
		}
	}
}

// envWant is one expected env var: a literal value, or a Secret key.
type envWant struct {
	container, name string
	value           string
	secret, key     string
}

func checkEnv(t *testing.T, label string, spec podSpec, wants []envWant) {
	t.Helper()
	for _, w := range wants {
		e, ok := spec.container(t, w.container).env(w.name)
		if !ok {
			t.Errorf("%s: container %s has no %s", label, w.container, w.name)
			continue
		}
		switch {
		case w.secret != "":
			if e.Value != "" || e.ValueFrom == nil || e.ValueFrom.SecretKeyRef == nil {
				t.Errorf("%s: %s %s is not from a Secret: %+v", label, w.container, w.name, e)
				continue
			}
			if got := *e.ValueFrom.SecretKeyRef; got != (keyRef{w.secret, w.key}) {
				t.Errorf("%s: %s %s from %s/%s, want %s/%s", label, w.container, w.name, got.Name, got.Key, w.secret, w.key)
			}
		default:
			if e.ValueFrom != nil || e.Value != w.value {
				t.Errorf("%s: %s %s = %q (valueFrom %v), want %q", label, w.container, w.name, e.Value, e.ValueFrom != nil, w.value)
			}
		}
	}
}

// TestEnvNamesMatchC8 checks every C8 row's "Rendered as" env names against
// ci/all-features-values.yaml, which sets each value away from its default.
func TestEnvNamesMatchC8(t *testing.T) {
	objs := render(t, allFeatures)
	core := deploymentPod(t, objs, "luma-core")
	checkEnv(t, "core", core, []envWant{
		{container: "core", name: "LUMA_PUBLIC_URL", value: "https://luma.example.test"},
		{container: "core", name: "LUMA_ALLOWED_ORIGINS", value: "https://luma.example.test,https://alt.example.test"},
		{container: "core", name: "LUMA_OIDC_ISSUER", value: "https://auth.example.test/dex"},
		{container: "core", name: "LUMA_OIDC_CLIENT_ID", value: "luma-core-test"},
		{container: "core", name: "LUMA_OIDC_CLIENT_SECRET", secret: "site-core", key: "OIDC_CLIENT_SECRET"},
		{container: "core", name: "LUMA_SESSION_SIGNING_KEY", secret: "site-core", key: "SESSION_SIGNING_KEY"},
		{container: "core", name: "LUMA_TIMEZONE", value: "America/Los_Angeles"},
		{container: "core", name: "LUMA_BUDGET_MONTHLY_USD", value: "150"},
		{container: "core", name: "LUMA_BUDGET_WARN_RATIO", value: "0.75"},
		{container: "core", name: "LUMA_MAX_TURN_COST_USD", value: "4"},
		{container: "core", name: "LUMA_EVAL_MAX_COST_USD", value: "20"},
		{container: "core", name: "LUMA_WEBFETCH_DENY_DOMAINS", value: "example.org,example.net"},
		{container: "core", name: "PGHOST", value: "luma-pg-rw.db.svc"},
		{container: "core", name: "PGPORT", value: "6432"},
		{container: "core", name: "PGDATABASE", value: "luma_site"},
		{container: "core", name: "PGSSLMODE", value: "verify-full"},
		{container: "core", name: "PGUSER", secret: "core-db-creds", key: "username"},
		{container: "core", name: "PGPASSWORD", secret: "core-db-creds", key: "password"},
		{container: "core", name: "LUMA_CONDUCTOR_DB_ROLE", value: "conductor_site"},
	})
	if v := core.volume(t, "registry"); v.Secret == nil || v.Secret.SecretName != "site-registry" ||
		!reflect.DeepEqual(v.Secret.Items, []keyPath{{"registry.yaml", "registry.yaml"}}) {
		t.Errorf("core registry volume = %+v, want Secret site-registry key registry.yaml", v.Secret)
	}
	if v := core.volume(t, "config"); v.ConfigMap == nil || v.ConfigMap.Name != "site-agents" {
		t.Errorf("core config volume = %+v, want ConfigMap site-agents (core.config.existingConfigMap)", v.ConfigMap)
	}
	if _, ok := find(objs, "ConfigMap", "luma-config"); ok {
		t.Error("existingConfigMap is set, yet the chart's own ConfigMap luma-config rendered")
	}
	if !reflect.DeepEqual(core.HostAliases, []map[string]any{{"ip": "10.96.0.53", "hostnames": []any{"auth.example.test"}}}) {
		t.Errorf("core hostAliases = %v", core.HostAliases)
	}

	conductor := deploymentPod(t, objs, "luma-conductor")
	checkEnv(t, "conductor", conductor, []envWant{
		{container: "conductor", name: "LUMA_MAX_HOSTS", value: "3"},
		{container: "conductor", name: "LUMA_IDLE_MINUTES", value: "7"},
		{container: "conductor", name: "LUMA_GATEWAY_TOKEN", secret: "site-internal", key: "GATEWAY_TOKEN_INTERACTIVE"},
		{container: "conductor", name: "LUMA_EXTRA_CA_CERTS", value: "/etc/luma/extra-ca/ca.crt"},
		{container: "conductor", name: "PGHOST", value: "luma-pg-rw.db.svc"},
		{container: "conductor", name: "PGPORT", value: "6432"},
		{container: "conductor", name: "PGDATABASE", value: "luma_site"},
		{container: "conductor", name: "PGSSLMODE", value: "verify-full"},
		{container: "conductor", name: "PGUSER", secret: "conductor-db-creds", key: "username"},
		{container: "conductor", name: "PGPASSWORD", secret: "conductor-db-creds", key: "password"},
	})
	if v := conductor.volume(t, "extra-ca"); v.ConfigMap == nil || v.ConfigMap.Name != "e2e-ca" {
		t.Errorf("conductor extra-ca volume = %+v, want ConfigMap e2e-ca", v.ConfigMap)
	}
	if name, mp, ok := conductor.container(t, "conductor").mountFor("/etc/luma/extra-ca/ca.crt"); !ok || name != "extra-ca" || mp != "/etc/luma/extra-ca" {
		t.Errorf("LUMA_EXTRA_CA_CERTS is under mount %q at %q, want extra-ca at /etc/luma/extra-ca", name, mp)
	}

	// Unset optional values render no variable, so the program's default holds.
	min := render(t, minimal)
	for c, names := range map[string][]string{
		"core":      {"LUMA_ALLOWED_ORIGINS", "LUMA_WEBFETCH_DENY_DOMAINS"},
		"conductor": {"LUMA_EXTRA_CA_CERTS"},
	} {
		spec := deploymentPod(t, min, "luma-"+c)
		for _, n := range names {
			if _, ok := spec.container(t, c).env(n); ok {
				t.Errorf("minimal: %s sets %s although its value is empty", c, n)
			}
		}
	}
}

// requiredIn is every name a loader marks required in a source file: Core's
// l.required("X") and the conductor's required('X'). A new required variable
// with no row below fails TestEnvCoversC6.
func requiredIn(t *testing.T, re *regexp.Regexp, files ...string) []string {
	t.Helper()
	var out []string
	for _, f := range files {
		b, err := os.ReadFile(filepath.Join(repoRoot, f))
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range re.FindAllSubmatch(b, -1) {
			out = append(out, string(m[1]))
		}
	}
	if len(out) == 0 {
		t.Fatalf("no required variables found in %v: has the loader changed?", files)
	}
	return out
}

// batchPods are the CronJob containers of the evals and the reconcile:
// (kind, workload, container) per C6 program.
var batchPods = map[string][3]string{
	"evals":     {"CronJob", "luma-evals-nightly", "evals"},
	"reconcile": {"CronJob", "luma-usage-reconcile", "reconcile"},
}

// TestEnvCoversC6: every C6 variable of Core, the conductor, the evals and
// the reconcile that has no default is set on its container, and the
// chart-internal ones carry C6's values (S6).
func TestEnvCoversC6(t *testing.T) {
	sa := func(name string) string { return "system:serviceaccount:" + namespace + ":" + name }
	wants := map[string][]envWant{
		"core": {
			{name: "LUMA_PUBLIC_URL", value: "https://luma.example.test"},
			{name: "LUMA_OIDC_ISSUER", value: "https://auth.example.test/dex"},
			{name: "LUMA_OIDC_CLIENT_ID", value: "luma-core"},
			{name: "LUMA_OIDC_CLIENT_SECRET", secret: "luma-core", key: "OIDC_CLIENT_SECRET"},
			{name: "LUMA_SESSION_SIGNING_KEY", secret: "luma-core", key: "SESSION_SIGNING_KEY"},
			{name: "LUMA_INTERNAL_AUDIENCE", value: "luma-core-internal"},
			{name: "LUMA_INTERNAL_PRINCIPALS", value: "conductor=" + sa("luma-conductor") + ",evals=" + sa("luma-evals") + ",reconcile=" + sa("luma-usage-reconcile")},
			{name: "LUMA_KUBE_TOKEN_FILE", value: "/var/run/secrets/luma/kube/token"},
			{name: "LUMA_KUBE_CA_FILE", value: "/var/run/secrets/luma/kube/ca.crt"},
			{name: "LUMA_CONFIG_DIR", value: "/etc/luma/config"},
			{name: "LUMA_REGISTRY_FILE", value: "/etc/luma/registry/registry.yaml"},
			{name: "LUMA_LISTEN", value: ":8080"},
			{name: "LUMA_INTERNAL_LISTEN", value: ":8081"},
			{name: "LUMA_METRICS_LISTEN", value: ":9090"},
			{name: "PGHOST", value: "luma-pg-rw"},
			{name: "PGPORT", value: "5432"},
			{name: "PGDATABASE", value: "luma"},
			{name: "PGSSLMODE", value: "require"},
			{name: "PGUSER", secret: "luma-core-db", key: "username"},
			{name: "PGPASSWORD", secret: "luma-core-db", key: "password"},
			{name: "LUMA_TIMEZONE", value: "UTC"},
			{name: "LUMA_BUDGET_MONTHLY_USD", value: "200"},
			{name: "LUMA_BUDGET_WARN_RATIO", value: "0.8"},
			{name: "LUMA_MAX_TURN_COST_USD", value: "5"},
			{name: "LUMA_EVAL_MAX_COST_USD", value: "25"},
			{name: "LUMA_CONDUCTOR_DB_ROLE", value: "luma_conductor"},
		},
		"conductor": {
			{name: "LUMA_GATEWAY_URL", value: "http://luma-gateway:8080/interactive"},
			{name: "LUMA_GATEWAY_TOKEN", secret: "luma-internal", key: "GATEWAY_TOKEN_INTERACTIVE"},
			{name: "LUMA_EGRESS_PROXY", value: "http://luma-egress-web:4750"},
			{name: "LUMA_CORE_URL", value: "ws://luma-core-internal:8081/internal/v1/conductor"},
			{name: "LUMA_CORE_TOKEN_FILE", value: "/var/run/secrets/luma/core/token"},
			{name: "LUMA_CLI_PATH", value: "/opt/claude-cli/claude"},
			{name: "LUMA_DATA_DIR", value: "/var/lib/luma"},
			{name: "TMPDIR", value: "/var/lib/luma/tmp"},
			{name: "LUMA_MAX_HOSTS", value: "4"},
			{name: "LUMA_IDLE_MINUTES", value: "10"},
			{name: "PGHOST", value: "luma-pg-rw"},
			{name: "PGPORT", value: "5432"},
			{name: "PGDATABASE", value: "luma"},
			{name: "PGSSLMODE", value: "require"},
			{name: "PGUSER", secret: "luma-conductor-db", key: "username"},
			{name: "PGPASSWORD", secret: "luma-conductor-db", key: "password"},
		},
		"evals": {
			{name: "LUMA_GATEWAY_URL", value: "http://luma-gateway:8080/ci"},
			{name: "LUMA_GATEWAY_TOKEN", secret: "luma-internal", key: "GATEWAY_TOKEN_CI"},
			{name: "LUMA_EGRESS_PROXY", value: "http://luma-egress-web:4750"},
			{name: "LUMA_CORE_HTTP_URL", value: "http://luma-core-internal:8081"},
			{name: "LUMA_CORE_TOKEN_FILE", value: "/var/run/secrets/luma/core/token"},
			{name: "LUMA_CLI_PATH", value: "/opt/claude-cli/claude"},
			{name: "LUMA_DATA_DIR", value: "/var/lib/luma"},
			{name: "TMPDIR", value: "/var/lib/luma/tmp"},
			{name: "LUMA_IMAGE", value: "ghcr.io/christopherjmiller/luma-conductor:0.1.0"},
		},
		"reconcile": {
			{name: "LUMA_ANTHROPIC_ADMIN_KEY_FILE", value: "/run/secrets/anthropic-admin/key"},
			{name: "LUMA_CORE_HTTP_URL", value: "http://luma-core-internal:8081"},
			{name: "LUMA_CORE_TOKEN_FILE", value: "/var/run/secrets/luma/core/token"},
			{name: "LUMA_RECONCILE_KEYS", value: "luma-ci=luma-gateway-ci,luma-interactive=luma-gateway-interactive"},
		},
	}
	objs := render(t, minimal, evalsSchedules, "usageReconcile.enabled=true")
	specOf := func(c string) podSpec {
		if b, ok := batchPods[c]; ok {
			return podOf(t, objs, b[0], b[1]).spec
		}
		return deploymentPod(t, objs, "luma-"+c)
	}
	containerOf := func(c string) string {
		if b, ok := batchPods[c]; ok {
			return b[2]
		}
		return c
	}
	for c, ws := range wants {
		for i := range ws {
			ws[i].container = containerOf(c)
		}
		checkEnv(t, c, specOf(c), ws)
	}

	// Every variable the programs require has a row above.
	required := map[string][]string{
		"core": requiredIn(t, regexp.MustCompile(`l\.(?:required|signingKey)\("([A-Z0-9_]+)"\)`), "core/internal/config/config.go"),
		"conductor": requiredIn(t, regexp.MustCompile(`required\('([A-Z0-9_]+)'\)`),
			"conductor/src/site.ts", "conductor/src/pgconfig.ts"),
	}
	required["conductor"] = append(required["conductor"], "TMPDIR") // site.ts checks it by hand
	// The evals load the conductor's site config for the ci source, plus LUMA_IMAGE.
	required["evals"] = append(requiredIn(t, regexp.MustCompile(`required\('([A-Z0-9_]+)'\)`), "conductor/src/site.ts"),
		requiredIn(t, regexp.MustCompile(`'([A-Z0-9_]+) is required`), "conductor/src/evals/spec.ts")...)
	required["evals"] = append(required["evals"], "TMPDIR")
	required["reconcile"] = requiredIn(t, regexp.MustCompile(`([A-Z0-9_]+) is not set`), "core/cmd/luma-core/reconcile.go")
	for c, names := range required {
		for _, n := range names {
			if !slices.ContainsFunc(wants[c], func(w envWant) bool { return w.name == n }) {
				t.Errorf("%s requires %s, which TestEnvCoversC6 has no row for", c, n)
			}
		}
	}

	// Every file or directory a variable names is inside a mounted volume.
	for c, vars := range map[string][]string{
		"core":      {"LUMA_KUBE_TOKEN_FILE", "LUMA_KUBE_CA_FILE", "LUMA_CONFIG_DIR", "LUMA_REGISTRY_FILE"},
		"conductor": {"LUMA_CORE_TOKEN_FILE", "LUMA_DATA_DIR", "TMPDIR"},
		"evals":     {"LUMA_CORE_TOKEN_FILE", "LUMA_DATA_DIR", "TMPDIR"},
		"reconcile": {"LUMA_ANTHROPIC_ADMIN_KEY_FILE", "LUMA_CORE_TOKEN_FILE"},
	} {
		ct := specOf(c).container(t, containerOf(c))
		for _, v := range vars {
			path := ct.mustEnv(t, v).Value
			if _, _, ok := ct.mountFor(path); !ok {
				t.Errorf("%s %s=%s is in no volume mount", c, v, path)
			}
		}
	}
}

func TestZalandoCredentialKeys(t *testing.T) {
	for _, values := range []string{minimal, allFeatures} {
		objs := render(t, values)
		for _, c := range []string{"core", "conductor"} {
			ct := deploymentPod(t, objs, "luma-"+c).container(t, c)
			for name, key := range map[string]string{"PGUSER": "username", "PGPASSWORD": "password"} {
				e := ct.mustEnv(t, name)
				if e.ValueFrom == nil || e.ValueFrom.SecretKeyRef == nil || e.ValueFrom.SecretKeyRef.Key != key {
					t.Errorf("%s: %s %s is not from Secret key %q: %+v", values, c, name, key, e)
				}
			}
		}
	}
}

func TestConductorGetsOnlyInteractiveGatewayToken(t *testing.T) {
	for _, values := range []string{minimal, allFeatures} {
		spec := deploymentPod(t, render(t, values), "luma-conductor")
		var refs []keyRef
		for _, c := range spec.all() {
			if len(c.EnvFrom) > 0 {
				t.Errorf("%s: conductor container %s uses envFrom", values, c.Name)
			}
			for _, e := range c.Env {
				if e.ValueFrom != nil && e.ValueFrom.SecretKeyRef != nil {
					refs = append(refs, *e.ValueFrom.SecretKeyRef)
				}
			}
		}
		internal := "luma-internal"
		if values == allFeatures {
			internal = "site-internal"
		}
		var internalKeys []string
		for _, r := range refs {
			if r.Name == internal {
				internalKeys = append(internalKeys, r.Key)
			}
			if r.Key == "GATEWAY_TOKEN_CI" || strings.HasPrefix(r.Key, "ANTHROPIC_") {
				t.Errorf("%s: conductor reads %s/%s", values, r.Name, r.Key)
			}
		}
		if !slices.Equal(internalKeys, []string{"GATEWAY_TOKEN_INTERACTIVE"}) {
			t.Errorf("%s: conductor reads %s keys %v, want only GATEWAY_TOKEN_INTERACTIVE", values, internal, internalKeys)
		}
		for _, v := range spec.Volumes {
			if v.Secret != nil {
				t.Errorf("%s: conductor mounts Secret %s", values, v.Secret.SecretName)
			}
			if v.Projected != nil {
				for _, s := range v.Projected.Sources {
					if s.Secret != nil {
						t.Errorf("%s: conductor projects Secret %s", values, s.Secret.Name)
					}
				}
			}
		}
	}
}

func TestNoRegistryChecksumAnnotation(t *testing.T) {
	for _, values := range []string{minimal, allFeatures} {
		objs := render(t, values)
		for _, p := range pods(t, objs) {
			for k := range p.meta.Annotations {
				if strings.Contains(strings.ToLower(k), "registry") {
					t.Errorf("%s: %s pod annotation %q: no checksum on the registry Secret", values, p, k)
				}
			}
		}
		w := mustDeployment(t, objs, "luma-core")
		for k := range w.Spec.Template.Metadata.Annotations {
			if strings.HasPrefix(k, "checksum/") {
				t.Errorf("%s: core carries %q; Core watches its config and registry", values, k)
			}
		}
	}
}

// ---- Values ----

// c8Keys is every C8 value, typed from the table, with its default where C8
// gives one (nil: no default checked, only presence).
var c8Keys = []struct {
	path string
	def  any
}{
	{"enabled", true},
	{"shed", false},
	{"core.image.repository", "ghcr.io/christopherjmiller/luma-core"},
	{"core.image.tag", ""},
	{"core.image.digest", ""},
	{"core.publicUrl", ""},
	{"core.allowedOrigins", []any{}},
	{"core.oidc.issuer", ""},
	{"core.oidc.clientId", ""},
	{"core.secretName", "luma-core"},
	{"core.registrySecretName", "luma-registry"},
	{"core.config.existingConfigMap", ""},
	{"core.timezone", "UTC"},
	{"core.budget.monthlyUsd", 200},
	{"core.budget.warnRatio", 0.8},
	{"core.limits.maxTurnCostUsd", 5},
	{"core.limits.maxEvalRunCostUsd", 25},
	{"core.webfetchDenyDomains", []any{}},
	{"core.database.host", ""},
	{"core.database.port", 5432},
	{"core.database.name", "luma"},
	{"core.database.sslmode", "require"},
	{"core.database.credentialsSecret", ""},
	{"core.database.conductorRole", "luma_conductor"},
	{"core.hostAliases", []any{}},
	{"core.resources", map[string]any{"requests": map[string]any{"cpu": "50m", "memory": "256Mi"}, "limits": map[string]any{"memory": "768Mi"}}},
	{"conductor.image.repository", "ghcr.io/christopherjmiller/luma-conductor"},
	{"conductor.image.tag", ""},
	{"conductor.image.digest", ""},
	{"conductor.maxHosts", 4},
	{"conductor.idleMinutes", 10},
	{"conductor.database.credentialsSecret", ""},
	{"conductor.extraCaCertsConfigMap", ""},
	{"conductor.resources", map[string]any{"requests": map[string]any{"cpu": "200m", "memory": "2Gi"}, "limits": map[string]any{"memory": "3Gi"}}},
	{"internalSecretName", "luma-internal"},
	{"gateway.enabled", true},
	{"gateway.image.repository", "ghcr.io/agentgateway/agentgateway"},
	{"gateway.image.tag", "v1.6.0"},
	{"gateway.image.digest", "sha256:9d3e6044ddcdc0878b1787f77bd401252b95e22684203fb5e874c4c42d2ed90c"},
	{"gateway.replicas", 2},
	{"gateway.anthropicSecretName", "luma-anthropic"},
	{"gateway.upstream", map[string]any{"host": "api.anthropic.com", "port": 443, "tls": true}},
	{"gateway.resources", nil},
	{"egress.web.enabled", nil},
	{"egress.web.image.repository", "ghcr.io/christopherjmiller/luma-smokescreen"},
	{"egress.web.image.tag", ""},
	{"egress.web.image.digest", ""},
	{"egress.web.resources", nil},
	{"egress.web.denyRanges", []any{
		"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16", "127.0.0.0/8", "0.0.0.0/8",
		"192.0.0.0/24", "198.18.0.0/15", "240.0.0.0/4",
		"fc00::/7", "fe80::/10", "::1/128", "64:ff9b::/96", "64:ff9b:1::/48", "2002::/16", "2001::/32",
	}},
	{"egress.web.extraDenyRanges", []any{}},
	{"egress.web.allowRanges", []any{}},
	{"egress.web.denyAddresses", []any{}},
	{"egress.web.acl.globalDenyList", nil}, // its contents are Task 26b's test
	{"egress.web.acl.extraGlobalDenyList", []any{}},
	{"evals.enabled", false},
	{"evals.nightlySchedule", ""},
	{"evals.weeklySchedule", ""},
	{"evals.existingConfigMap", ""},
	{"evals.resources", map[string]any{"requests": map[string]any{"cpu": "100m", "memory": "768Mi"}, "limits": map[string]any{"memory": "1536Mi"}}},
	{"evals.gateJob.render", false},
	{"usageReconcile.enabled", false},
	{"usageReconcile.schedule", "30 7 * * *"},
	{"usageReconcile.timeZone", "Etc/UTC"},
	{"usageReconcile.keys", map[string]any{"luma-interactive": "luma-gateway-interactive", "luma-ci": "luma-gateway-ci"}},
	{"usageReconcile.adminKeySecretName", "luma-anthropic-admin"},
	{"usageReconcile.resources", map[string]any{"requests": map[string]any{"cpu": "10m", "memory": "32Mi"}, "limits": map[string]any{"memory": "128Mi"}}},
	{"priorityClass", map[string]any{"create": true, "name": "luma-batch", "value": -5}},
	{"serviceMonitor", map[string]any{"enabled": false, "labels": map[string]any{}}},
	{"networkPolicy.enabled", true},
	{"networkPolicy.publicFrom", []any{map[string]any{
		"namespaceSelector": map[string]any{"matchLabels": map[string]any{"kubernetes.io/metadata.name": "traefik"}},
		"podSelector":       map[string]any{"matchLabels": map[string]any{"app.kubernetes.io/name": "traefik"}},
	}}},
	{"networkPolicy.metricsFrom", []any{map[string]any{"namespaceSelector": map[string]any{}}}},
}

// components take affinity, nodeSelector and tolerations (C8).
var components = []string{"core", "conductor", "gateway", "egress.web", "evals", "usageReconcile"}

func TestValuesCoverC8(t *testing.T) {
	values := readYAML(t, filepath.Join(chartDir, "values.yaml"))
	schema := readYAML(t, filepath.Join(chartDir, "values.schema.json"))
	// deref follows a local "#/definitions/<name>" reference.
	deref := func(m map[string]any) map[string]any {
		if ref, ok := m["$ref"].(string); ok {
			name, ok := strings.CutPrefix(ref, "#/definitions/")
			if !ok {
				t.Fatalf("values.schema.json: non-local $ref %q", ref)
			}
			defs, _ := schema["definitions"].(map[string]any)
			d, ok := defs[name].(map[string]any)
			if !ok {
				t.Fatalf("values.schema.json: $ref %q has no definition", ref)
			}
			return d
		}
		return m
	}
	inSchema := func(path string) bool {
		cur := schema
		for _, k := range strings.Split(path, ".") {
			props, ok := deref(cur)["properties"].(map[string]any)
			if !ok {
				return false
			}
			if cur, ok = props[k].(map[string]any); !ok {
				return false
			}
		}
		return true
	}
	paths := []string{}
	for _, k := range c8Keys {
		paths = append(paths, k.path)
		got, ok := lookup(values, k.path)
		if !ok {
			t.Errorf("values.yaml has no %s", k.path)
		} else if k.def != nil && !reflect.DeepEqual(got, k.def) {
			t.Errorf("values.yaml %s = %#v, want C8's %#v", k.path, got, k.def)
		}
	}
	for _, c := range components {
		for _, k := range []string{"affinity", "nodeSelector", "tolerations"} {
			paths = append(paths, c+"."+k)
			if _, ok := lookup(values, c+"."+k); !ok {
				t.Errorf("values.yaml has no %s.%s", c, k)
			}
		}
	}
	for _, p := range paths {
		if !inSchema(p) {
			t.Errorf("values.schema.json has no %s", p)
		}
	}
	if schema["additionalProperties"] != false {
		t.Error("values.schema.json allows unknown top-level keys")
	}
}

func TestSchemaRejectsBadValues(t *testing.T) {
	for set, at := range map[string]string{
		"core.timezon=UTC":              "'/core': additional properties 'timezon'", // a typo
		"conductor.maxHosts=0":          "'/conductor/maxHosts'",                    // at least one host
		"core.budget.warnRatio=1.5":     "'/core/budget/warnRatio'",                 // a ratio
		"core.image.digest=latest":      "'/core/image/digest'",                     // a digest or nothing
		"networkPolicy.publicFrom=null": "missing property 'publicFrom'",
	} {
		_, err := helmTemplate(minimal, set)
		if err == nil || !strings.Contains(err.Error(), "values don't meet the specifications of the schema") || !strings.Contains(err.Error(), at) {
			t.Errorf("--set %s: want a schema error at %s, got %v", set, at, err)
		}
	}
	// An empty peer list would admit every source (NetworkPolicy semantics):
	// the schema refuses it, and so does the template without the schema.
	// (`--set x={}` is [""], not an empty list; --set-json gives one.) Each
	// case must be refused by the layer named, naming the key.
	const schema, template = "values don't meet the specifications of the schema", "execution error at (luma/templates/networkpolicy.yaml"
	skip := "--skip-schema-validation"
	for _, c := range []struct {
		flags      []string
		layer, key string
	}{
		{[]string{"--set-json", "networkPolicy.publicFrom=[]"}, schema, "publicFrom"},
		{[]string{"--set-json", "networkPolicy.metricsFrom=[]"}, schema, "metricsFrom"},
		{[]string{"--set", "networkPolicy.metricsFrom=null"}, schema, "metricsFrom"},
		{[]string{"--set", "networkPolicy.publicFrom={}"}, schema, "publicFrom"},
		{[]string{skip, "--set-json", "networkPolicy.publicFrom=[]"}, template, "networkPolicy.publicFrom must list"},
		{[]string{skip, "--set", "networkPolicy.metricsFrom=null"}, template, "networkPolicy.metricsFrom must list"},
		{[]string{skip, "--set", "networkPolicy.publicFrom={}"}, template, "networkPolicy.publicFrom: every peer"},
		{[]string{skip, "--set-json", "networkPolicy.metricsFrom=[{}]"}, template, "networkPolicy.metricsFrom: every peer"},
	} {
		_, err := helmTemplateFlags(minimal, c.flags...)
		if err == nil {
			t.Errorf("%v rendered; an empty `from` admits everyone", c.flags)
		} else if !strings.Contains(err.Error(), c.layer) || !strings.Contains(err.Error(), c.key) {
			t.Errorf("%v: want an error from %q naming %q, got: %v", c.flags, c.layer, c.key, err)
		}
	}
}

func TestRequiredValues(t *testing.T) {
	for _, v := range []string{
		"core.publicUrl", "core.oidc.issuer", "core.oidc.clientId", "core.database.host",
		"core.database.credentialsSecret", "conductor.database.credentialsSecret",
	} {
		_, err := helmTemplate(minimal, v+"=")
		if err == nil || !strings.Contains(err.Error(), v) {
			t.Errorf("%s empty: err = %v, want one naming %s", v, err, v)
		}
	}
}

func TestIdleMinutesDefault(t *testing.T) {
	// conductor/src/spike-results.ts: IDLE_EVICT_MS = 600_000 (S4), so 10.
	const idleEvictMS, want = 600_000, 10
	b, err := os.ReadFile(filepath.Join(repoRoot, "conductor/src/spike-results.ts"))
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`export const IDLE_EVICT_MS: number = ([0-9_]+)`).FindSubmatch(b)
	if m == nil {
		t.Fatal("spike-results.ts has no IDLE_EVICT_MS")
	}
	if got, _ := strconv.Atoi(strings.ReplaceAll(string(m[1]), "_", "")); got != idleEvictMS {
		t.Fatalf("IDLE_EVICT_MS = %d, this test types %d: update conductor.idleMinutes and this test", got, idleEvictMS)
	}
	if idleEvictMS/60_000 != want {
		t.Fatal("the typed constants disagree")
	}
	if v, _ := lookup(readYAML(t, filepath.Join(chartDir, "values.yaml")), "conductor.idleMinutes"); v != want {
		t.Errorf("values.yaml conductor.idleMinutes = %v, want %d", v, want)
	}
	ct := deploymentPod(t, render(t, minimal), "luma-conductor").container(t, "conductor")
	if got := ct.mustEnv(t, "LUMA_IDLE_MINUTES").Value; got != strconv.Itoa(want) {
		t.Errorf("LUMA_IDLE_MINUTES = %q, want %d", got, want)
	}
}

// ---- Identity ----

var serviceAccounts = []string{"luma-core", "luma-conductor", "luma-gateway", "luma-egress-web", "luma-evals", "luma-usage-reconcile"}

func TestAutomountDisabledEverywhere(t *testing.T) {
	for _, values := range ciValues {
		objs := render(t, values)
		for _, p := range pods(t, objs) {
			if a := p.spec.AutomountServiceAccountToken; a == nil || *a {
				t.Errorf("%s: %s automountServiceAccountToken = %v, want false", values, p, val(a))
			}
			if !slices.Contains(serviceAccounts, p.spec.ServiceAccountName) {
				t.Errorf("%s: %s runs as service account %q, not one of C8's", values, p, p.spec.ServiceAccountName)
			}
		}
		for _, o := range ofKind(objs, "ServiceAccount") {
			var sa struct {
				Automount *bool `yaml:"automountServiceAccountToken"`
			}
			o.decode(t, &sa)
			if sa.Automount == nil || *sa.Automount {
				t.Errorf("%s: ServiceAccount %s automountServiceAccountToken = %v, want false", values, o.Metadata.Name, val(sa.Automount))
			}
		}
	}
	var names []string
	for _, o := range ofKind(render(t, minimal), "ServiceAccount") {
		names = append(names, o.Metadata.Name)
	}
	slices.Sort(names)
	want := slices.Sorted(slices.Values(serviceAccounts))
	if !slices.Equal(names, want) {
		t.Errorf("ServiceAccounts = %v, want C8's six %v", names, want)
	}
}

func TestProjectedTokenAudienceAndTTL(t *testing.T) {
	objs := render(t, minimal)

	// The conductor: a Core-audience token, 600 s, at /var/run/secrets/luma/core/token.
	conductor := deploymentPod(t, objs, "luma-conductor")
	ct := conductor.container(t, "conductor")
	name, mp, ok := ct.mountFor("/var/run/secrets/luma/core/token")
	if !ok || mp != "/var/run/secrets/luma/core" {
		t.Fatalf("conductor: the core token mount = %q at %q, want /var/run/secrets/luma/core", name, mp)
	}
	v := conductor.volume(t, name)
	if v.Projected == nil || len(v.Projected.Sources) != 1 || v.Projected.Sources[0].ServiceAccountToken == nil {
		t.Fatalf("conductor volume %s = %+v, want one projected serviceAccountToken", name, v)
	}
	if tok := *v.Projected.Sources[0].ServiceAccountToken; tok.Audience != "luma-core-internal" || tok.ExpirationSeconds != 600 || tok.Path != "token" {
		t.Errorf("conductor token = %+v, want audience luma-core-internal, 600 s, path token", tok)
	}

	// Core: an API-audience token and the cluster CA, for TokenReview.
	core := deploymentPod(t, objs, "luma-core")
	cc := core.container(t, "core")
	name, mp, ok = cc.mountFor("/var/run/secrets/luma/kube/token")
	if !ok || mp != "/var/run/secrets/luma/kube" {
		t.Fatalf("core: the kube token mount = %q at %q, want /var/run/secrets/luma/kube", name, mp)
	}
	v = core.volume(t, name)
	if v.Projected == nil {
		t.Fatalf("core volume %s is not projected", name)
	}
	var token, ca bool
	for _, s := range v.Projected.Sources {
		switch {
		case s.ServiceAccountToken != nil:
			token = true
			if s.ServiceAccountToken.Audience != "" || s.ServiceAccountToken.Path != "token" {
				t.Errorf("core token = %+v, want the API server's audience (none set), path token", *s.ServiceAccountToken)
			}
			if e := s.ServiceAccountToken.ExpirationSeconds; e < 600 || e > 3600 {
				t.Errorf("core token expirationSeconds = %d, want 600..3600", e)
			}
		case s.ConfigMap != nil:
			ca = true
			if s.ConfigMap.Name != "kube-root-ca.crt" || !reflect.DeepEqual(s.ConfigMap.Items, []keyPath{{"ca.crt", "ca.crt"}}) {
				t.Errorf("core CA source = %+v, want kube-root-ca.crt ca.crt", *s.ConfigMap)
			}
		default:
			t.Errorf("core kube volume has an unexpected source: %+v", s)
		}
	}
	if !token || !ca {
		t.Errorf("core kube volume: token %v, CA %v; want both", token, ca)
	}
	// Core gets no Core-audience token, and the conductor no API token.
	for _, vol := range core.Volumes {
		if vol.Projected != nil {
			for _, s := range vol.Projected.Sources {
				if s.ServiceAccountToken != nil && s.ServiceAccountToken.Audience == "luma-core-internal" {
					t.Error("core projects a luma-core-internal token")
				}
			}
		}
	}
	for _, m := range append(ct.VolumeMounts, cc.VolumeMounts...) {
		if !m.ReadOnly && m.Name != "data" {
			t.Errorf("volume mount %s at %s is writable", m.Name, m.MountPath)
		}
	}

	// The evals and the reconcile: the conductor's Core-audience token.
	batch := render(t, allFeatures)
	for _, w := range []struct{ kind, name, container string }{
		{"CronJob", "luma-evals-nightly", "evals"}, {"CronJob", "luma-evals-weekly", "evals"},
		{"Job", "luma-evals-gate", "evals"}, {"CronJob", "luma-usage-reconcile", "reconcile"},
	} {
		var spec podSpec
		for _, p := range pods(t, batch) {
			if p.kind == w.kind && p.name == w.name {
				spec = p.spec
			}
		}
		c := spec.container(t, w.container)
		name, mp, ok := c.mountFor("/var/run/secrets/luma/core/token")
		if !ok || mp != "/var/run/secrets/luma/core" {
			t.Errorf("%s: the core token mount = %q at %q, want /var/run/secrets/luma/core", w.name, name, mp)
			continue
		}
		v := spec.volume(t, name)
		if v.Projected == nil || len(v.Projected.Sources) != 1 || v.Projected.Sources[0].ServiceAccountToken == nil {
			t.Errorf("%s volume %s = %+v, want one projected serviceAccountToken", w.name, name, v)
			continue
		}
		if tok := *v.Projected.Sources[0].ServiceAccountToken; tok.Audience != "luma-core-internal" || tok.ExpirationSeconds != 600 || tok.Path != "token" {
			t.Errorf("%s token = %+v, want audience luma-core-internal, 600 s, path token", w.name, tok)
		}
		for _, m := range c.VolumeMounts {
			if !m.ReadOnly && m.Name != "data" {
				t.Errorf("%s: volume mount %s at %s is writable", w.name, m.Name, m.MountPath)
			}
		}
	}
}

func TestCoreTokenReviewBinding(t *testing.T) {
	objs := render(t, minimal)
	got := mustFind(t, objs, "ClusterRoleBinding", "luma-core-tokenreview").tree(t)
	want := map[string]any{
		"apiGroup": "rbac.authorization.k8s.io", "kind": "ClusterRole", "name": "system:auth-delegator",
	}
	if !reflect.DeepEqual(got["roleRef"], want) {
		t.Errorf("roleRef = %v, want %v", got["roleRef"], want)
	}
	wantSubjects := []any{map[string]any{"kind": "ServiceAccount", "name": "luma-core", "namespace": namespace}}
	if !reflect.DeepEqual(got["subjects"], wantSubjects) {
		t.Errorf("subjects = %v, want %v", got["subjects"], wantSubjects)
	}
	for _, kind := range []string{"Role", "ClusterRole", "RoleBinding"} {
		if objs := ofKind(objs, kind); len(objs) > 0 {
			t.Errorf("the chart renders %d %s objects; Core needs only the TokenReview binding", len(objs), kind)
		}
	}
	if n := len(ofKind(objs, "ClusterRoleBinding")); n != 1 {
		t.Errorf("%d ClusterRoleBindings, want 1", n)
	}
}

// ---- Priority ----

func TestServingPodsHaveNoPriorityClass(t *testing.T) {
	for _, values := range ciValues {
		for _, p := range pods(t, render(t, values)) {
			if p.kind == "Deployment" && p.spec.PriorityClassName != "" {
				t.Errorf("%s: %s has priorityClassName %q; serving pods get none (P25)", values, p, p.spec.PriorityClassName)
			}
		}
	}
	got := mustFind(t, render(t, minimal), "PriorityClass", "luma-batch").tree(t)
	for k, want := range map[string]any{"value": -5, "preemptionPolicy": "Never", "globalDefault": false} {
		if !reflect.DeepEqual(got[k], want) {
			t.Errorf("PriorityClass luma-batch %s = %v, want %v", k, got[k], want)
		}
	}
	if _, ok := find(render(t, minimal, "priorityClass.create=false"), "PriorityClass", "luma-batch"); ok {
		t.Error("priorityClass.create=false still renders luma-batch")
	}
}

// ---- Security ----

func TestPodsRestrictedCompliant(t *testing.T) {
	for _, values := range ciValues {
		for _, p := range pods(t, render(t, values)) {
			s := p.spec
			if s.HostNetwork || s.HostPID || s.HostIPC {
				t.Errorf("%s: %s uses a host namespace", values, p)
			}
			if len(s.Unknown) > 0 {
				for k := range s.Unknown {
					if strings.HasPrefix(k, "host") || k == "shareProcessNamespace" {
						t.Errorf("%s: %s sets %s", values, p, k)
					}
				}
			}
			for _, v := range s.Volumes {
				if v.HostPath != nil {
					t.Errorf("%s: %s mounts hostPath volume %s", values, p, v.Name)
				}
			}
			psc := s.SecurityContext
			if psc == nil || psc.RunAsNonRoot == nil || !*psc.RunAsNonRoot {
				t.Errorf("%s: %s pod runAsNonRoot is not true", values, p)
			}
			if psc == nil || psc.SeccompProfile == nil || psc.SeccompProfile.Type != "RuntimeDefault" {
				t.Errorf("%s: %s pod seccompProfile is not RuntimeDefault", values, p)
			}
			if psc != nil && psc.RunAsUser != nil && *psc.RunAsUser == 0 {
				t.Errorf("%s: %s pod runs as uid 0", values, p)
			}
			for _, c := range s.all() {
				sc := c.SecurityContext
				switch {
				case sc == nil:
					t.Errorf("%s: %s container %s has no securityContext", values, p, c.Name)
					continue
				case sc.Privileged != nil && *sc.Privileged:
					t.Errorf("%s: %s container %s is privileged", values, p, c.Name)
				case sc.AllowPrivilegeEscalation == nil || *sc.AllowPrivilegeEscalation:
					t.Errorf("%s: %s container %s allows privilege escalation", values, p, c.Name)
				case sc.ReadOnlyRootFilesystem == nil || !*sc.ReadOnlyRootFilesystem:
					t.Errorf("%s: %s container %s root filesystem is writable", values, p, c.Name)
				case sc.Capabilities == nil || !slices.Equal(sc.Capabilities.Drop, []string{"ALL"}) || len(sc.Capabilities.Add) > 0:
					t.Errorf("%s: %s container %s capabilities = %+v, want drop [ALL], add none", values, p, c.Name, sc.Capabilities)
				case sc.RunAsUser != nil && *sc.RunAsUser == 0:
					t.Errorf("%s: %s container %s runs as uid 0", values, p, c.Name)
				case sc.SeccompProfile != nil && sc.SeccompProfile.Type != "RuntimeDefault":
					t.Errorf("%s: %s container %s seccomp %q", values, p, c.Name, sc.SeccompProfile.Type)
				}
			}
		}
	}
}

type servicePort struct {
	Name       string `yaml:"name"`
	Port       int    `yaml:"port"`
	TargetPort any    `yaml:"targetPort"`
	Protocol   string `yaml:"protocol"`
}

func servicePorts(t *testing.T, objs []object, name string) []int {
	t.Helper()
	var svc struct {
		Spec struct {
			Type     string            `yaml:"type"`
			Selector map[string]string `yaml:"selector"`
			Ports    []servicePort     `yaml:"ports"`
		} `yaml:"spec"`
	}
	mustFind(t, objs, "Service", name).decode(t, &svc)
	if svc.Spec.Type != "" && svc.Spec.Type != "ClusterIP" {
		t.Errorf("Service %s type %s, want ClusterIP", name, svc.Spec.Type)
	}
	var ports []int
	for _, p := range svc.Spec.Ports {
		ports = append(ports, p.Port)
	}
	return ports
}

func TestInternalPortNotInPublicService(t *testing.T) {
	objs := render(t, allFeatures)
	for name, want := range map[string][]int{
		"luma-core":          {8080},
		"luma-core-internal": {8081, 9090},
		"luma-conductor":     {9091},
	} {
		if got := servicePorts(t, objs, name); !slices.Equal(got, want) {
			t.Errorf("Service %s ports = %v, want %v", name, got, want)
		}
	}
	// Core's admin port is loopback-only (C6): never a containerPort or Service port.
	for _, p := range pods(t, objs) {
		for _, c := range p.spec.all() {
			for _, port := range c.Ports {
				if port.ContainerPort == 8082 {
					t.Errorf("%s container %s exposes 8082", p, c.Name)
				}
			}
			if e, ok := c.env("LUMA_ADMIN_LISTEN"); ok {
				t.Errorf("%s container %s sets LUMA_ADMIN_LISTEN=%q; it stays the loopback default", p, c.Name, e.Value)
			}
		}
	}
	// Probes are on the metrics ports, where the programs serve them.
	for name, want := range map[string]int{"core": 9090, "conductor": 9091} {
		c := deploymentPod(t, objs, "luma-"+name).container(t, name)
		for kind, pr := range map[string]*probe{"liveness": c.LivenessProbe, "readiness": c.ReadinessProbe} {
			wantPath := map[string]string{"liveness": "/healthz", "readiness": "/readyz"}[kind]
			if pr == nil || pr.HTTPGet == nil || pr.HTTPGet.Path != wantPath {
				t.Errorf("%s %s probe = %+v, want GET %s", name, kind, pr, wantPath)
				continue
			}
			port := fmt.Sprint(pr.HTTPGet.Port)
			if port != strconv.Itoa(want) && port != "metrics" {
				t.Errorf("%s %s probe port %s, want %d", name, kind, port, want)
			}
		}
		if !slices.ContainsFunc(c.Ports, func(p struct {
			Name          string `yaml:"name"`
			ContainerPort int    `yaml:"containerPort"`
		}) bool {
			return p.Name == "metrics" && p.ContainerPort == want
		}) {
			t.Errorf("%s has no containerPort metrics=%d", name, want)
		}
	}
}

func TestCoreNetworkPolicy(t *testing.T) {
	type rule struct {
		From  []any `yaml:"from"`
		Ports []struct {
			Port     any    `yaml:"port"`
			Protocol string `yaml:"protocol"`
		} `yaml:"ports"`
	}
	type policy struct {
		Spec struct {
			PodSelector struct {
				MatchLabels map[string]string `yaml:"matchLabels"`
			} `yaml:"podSelector"`
			PolicyTypes []string `yaml:"policyTypes"`
			Ingress     []rule   `yaml:"ingress"`
			Egress      []any    `yaml:"egress"`
		} `yaml:"spec"`
	}
	internalPeers := []any{map[string]any{"podSelector": map[string]any{
		"matchLabels": map[string]any{"app.kubernetes.io/name": "luma", "app.kubernetes.io/instance": release},
		"matchExpressions": []any{map[string]any{
			"key": "app.kubernetes.io/component", "operator": "In", "values": []any{"conductor", "evals", "usage-reconcile"},
		}},
	}}}
	traefik := []any{map[string]any{
		"namespaceSelector": map[string]any{"matchLabels": map[string]any{"kubernetes.io/metadata.name": "traefik"}},
		"podSelector":       map[string]any{"matchLabels": map[string]any{"app.kubernetes.io/name": "traefik"}},
	}}
	anyNamespace := []any{map[string]any{"namespaceSelector": map[string]any{}}}

	check := func(label string, objs []object, wantPublic []any) {
		t.Helper()
		nps := ofKind(objs, "NetworkPolicy")
		if len(nps) != 1 || nps[0].Metadata.Name != "luma-core" {
			t.Fatalf("%s: NetworkPolicies %d, want exactly luma-core", label, len(nps))
		}
		var np policy
		nps[0].decode(t, &np)
		coreSel := mustDeployment(t, objs, "luma-core").Spec.Selector.MatchLabels
		if !reflect.DeepEqual(np.Spec.PodSelector.MatchLabels, coreSel) {
			t.Errorf("%s: podSelector %v, want Core's selector %v", label, np.Spec.PodSelector.MatchLabels, coreSel)
		}
		if !slices.Equal(np.Spec.PolicyTypes, []string{"Ingress"}) || np.Spec.Egress != nil {
			t.Errorf("%s: policyTypes %v egress %v, want [Ingress] only", label, np.Spec.PolicyTypes, np.Spec.Egress)
		}
		want := map[int][]any{8081: internalPeers, 8080: wantPublic, 9090: anyNamespace}
		if len(np.Spec.Ingress) != len(want) {
			t.Errorf("%s: %d ingress rules, want %d", label, len(np.Spec.Ingress), len(want))
		}
		for _, r := range np.Spec.Ingress {
			if len(r.Ports) != 1 || r.Ports[0].Protocol != "TCP" {
				t.Errorf("%s: rule ports %+v, want one TCP port per rule", label, r.Ports)
				continue
			}
			port, _ := strconv.Atoi(fmt.Sprint(r.Ports[0].Port))
			peers, ok := want[port]
			if !ok {
				t.Errorf("%s: a rule names port %v (never 15000 or 8082)", label, r.Ports[0].Port)
				continue
			}
			if !reflect.DeepEqual(r.From, peers) {
				t.Errorf("%s: :%d from %v, want %v", label, port, r.From, peers)
			}
			delete(want, port)
		}
		for port := range want {
			t.Errorf("%s: no rule for :%d", label, port)
		}
	}
	check("default", render(t, minimal), traefik)

	// A publicFrom value replaces the 8080 peers.
	out, err := helmTemplate(minimal, "networkPolicy.publicFrom[0].ipBlock.cidr=10.42.0.0/16")
	if err != nil {
		t.Fatal(err)
	}
	check("publicFrom", parse(t, out), []any{map[string]any{"ipBlock": map[string]any{"cidr": "10.42.0.0/16"}}})

	if nps := ofKind(render(t, minimal, "networkPolicy.enabled=false"), "NetworkPolicy"); len(nps) != 0 {
		t.Errorf("networkPolicy.enabled=false renders %d NetworkPolicies", len(nps))
	}
}

// ---- Resources ----

func TestConductorRequestIncludesEmptyDir(t *testing.T) {
	spec := deploymentPod(t, render(t, minimal), "luma-conductor")
	ct := spec.container(t, "conductor")
	name, mp, ok := ct.mountFor("/var/lib/luma")
	if !ok || mp != "/var/lib/luma" {
		t.Fatalf("no mount at /var/lib/luma (got %q at %q)", name, mp)
	}
	v := spec.volume(t, name)
	if v.EmptyDir == nil || v.EmptyDir.Medium != "Memory" || v.EmptyDir.SizeLimit != "512Mi" {
		t.Fatalf("volume %s = %+v, want emptyDir {medium: Memory, sizeLimit: 512Mi}", name, v.EmptyDir)
	}
	req, lim := ct.Resources.Requests["memory"], ct.Resources.Limits["memory"]
	if quantity(t, req) < 2<<30 {
		t.Errorf("conductor memory request %s, want >= 2Gi (the 512Mi emptyDir counts)", req)
	}
	if quantity(t, lim) < quantity(t, req) {
		t.Errorf("conductor memory limit %s is under the request %s", lim, req)
	}
	if lim != "3Gi" || ct.Resources.Requests["cpu"] != "200m" {
		t.Errorf("conductor resources = %+v, want C8's requests 200m/2Gi, limit 3Gi", ct.Resources)
	}
	if g := spec.TerminationGracePeriodSeconds; g == nil || *g != 30 {
		t.Errorf("conductor terminationGracePeriodSeconds = %v, want 30", val(g))
	}
}

// ---- Conductor paths (S34, S35) ----

// cliPods is every pod that runs the CLI: the conductor and the three evals
// pods (Task 26b extends S34 and S35 to the evals).
func cliPods(t *testing.T, objs []object) map[string]container {
	t.Helper()
	out := map[string]container{"Deployment/luma-conductor": deploymentPod(t, objs, "luma-conductor").container(t, "conductor")}
	for _, p := range pods(t, objs) {
		for _, c := range p.spec.all() {
			if c.Name == "evals" {
				out[p.String()] = c
			}
		}
	}
	return out
}

func TestConductorTmpdirInEmptyDir(t *testing.T) {
	objs := render(t, allFeatures)
	cs := cliPods(t, objs)
	if len(cs) != 4 {
		t.Errorf("CLI pods = %v, want the conductor, two eval CronJobs and the gate Job", slices.Sorted(mapKeys(cs)))
	}
	specs := map[string]podSpec{}
	for _, p := range pods(t, objs) {
		specs[p.String()] = p.spec
	}
	for label, ct := range cs {
		tmp := ct.mustEnv(t, "TMPDIR").Value
		if tmp != "/var/lib/luma/tmp" {
			t.Errorf("%s: TMPDIR = %q, want /var/lib/luma/tmp", label, tmp)
		}
		name, _, ok := ct.mountFor(tmp)
		if !ok || specs[label].volume(t, name).EmptyDir == nil {
			t.Errorf("%s: TMPDIR %s is not in an emptyDir (mount %q)", label, tmp, name)
		}
		if d := ct.mustEnv(t, "LUMA_DATA_DIR").Value; !strings.HasPrefix(tmp, d+"/") {
			t.Errorf("%s: TMPDIR %s is not under LUMA_DATA_DIR %s", label, tmp, d)
		}
	}
}

func TestConductorCLIPath(t *testing.T) {
	for _, values := range []string{minimal, allFeatures} {
		for label, ct := range cliPods(t, render(t, values)) {
			p := ct.mustEnv(t, "LUMA_CLI_PATH").Value
			if p != "/opt/claude-cli/claude" {
				t.Errorf("%s: %s LUMA_CLI_PATH = %q, want /opt/claude-cli/claude", values, label, p)
			}
			if strings.Contains(p, "claude.exe") || strings.Contains(p, "node_modules") {
				t.Errorf("%s: %s LUMA_CLI_PATH %q is the npm stub", values, label, p)
			}
			wantArgs := []string{"/app/dist/main.js"}
			if ct.Name == "evals" {
				wantArgs = []string{"/app/dist/evals/main.js"}
			}
			if !slices.Equal(ct.Command, []string{"/nodejs/bin/node"}) || len(ct.Args) == 0 || ct.Args[0] != wantArgs[0] {
				t.Errorf("%s: %s runs %v %v, want /nodejs/bin/node %s", values, label, ct.Command, ct.Args, wantArgs[0])
			}
		}
	}
}

// ---- Switches ----

func TestDisabledRendersNothing(t *testing.T) {
	out, err := helmTemplate(disabled)
	if err != nil {
		t.Fatalf("enabled: false must render without the required values: %v", err)
	}
	if objs := parse(t, out); len(objs) != 0 {
		var have []string
		for _, o := range objs {
			have = append(have, o.Kind+"/"+o.Metadata.Name)
		}
		t.Errorf("enabled: false renders %v", have)
	}
	// Every feature switched on still renders nothing.
	out, err = helmTemplate(allFeatures, "enabled=false")
	if err != nil {
		t.Fatal(err)
	}
	if objs := parse(t, out); len(objs) != 0 {
		t.Errorf("all-features with enabled=false renders %d objects", len(objs))
	}
}

func TestShedScalesToZero(t *testing.T) {
	check := func(label string, objs []object, wantShed bool) {
		t.Helper()
		var deployments, cronJobs int
		for _, o := range objs {
			var w workload
			switch o.Kind {
			case "Deployment":
				deployments++
				o.decode(t, &w)
				if r := w.Spec.Replicas; r == nil || (*r == 0) != wantShed {
					t.Errorf("%s: Deployment %s replicas = %v (shed %v)", label, o.Metadata.Name, val(r), wantShed)
				}
			case "CronJob":
				cronJobs++
				o.decode(t, &w)
				if s := w.Spec.Suspend; (s != nil && *s) != wantShed {
					t.Errorf("%s: CronJob %s suspend = %v (shed %v)", label, o.Metadata.Name, val(s), wantShed)
				}
			case "StatefulSet", "DaemonSet", "ReplicaSet", "Pod":
				t.Errorf("%s: %s %s cannot be shed", label, o.Kind, o.Metadata.Name)
			}
		}
		if deployments < 2 {
			t.Errorf("%s: %d Deployments rendered, want core and conductor at least", label, deployments)
		}
		t.Logf("%s: %d Deployments, %d CronJobs", label, deployments, cronJobs)
	}
	check("shed", render(t, shed), true)
	check("minimal", render(t, minimal), false)
	check("all-features", render(t, allFeatures), false)
}

// ---- Config ----

func TestChartFilesInSync(t *testing.T) {
	cmd := exec.Command("hack/check-chart-sync.sh")
	cmd.Dir = repoRoot // a relative path resolves against Dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("check-chart-sync: %v\n%s", err, out)
	}
	// The chart's own ConfigMap carries the agents and models.yaml, byte for byte.
	var cm struct {
		Data map[string]string `yaml:"data"`
	}
	objs := render(t, minimal)
	mustFind(t, objs, "ConfigMap", "luma-config").decode(t, &cm)
	want := map[string]string{
		"luma.agent.md":       "agents/luma/AGENT.md",
		"deep-think.agent.md": "agents/deep-think/AGENT.md",
		"models.yaml":         "agents/models.yaml",
	}
	if len(cm.Data) != len(want) {
		t.Errorf("luma-config keys = %v, want %v", slices.Sorted(mapKeys(cm.Data)), slices.Sorted(mapKeys(want)))
	}
	for key, src := range want {
		b, err := os.ReadFile(filepath.Join(repoRoot, src))
		if err != nil {
			t.Fatal(err)
		}
		if cm.Data[key] != string(b) {
			t.Errorf("luma-config %s differs from %s", key, src)
		}
	}
	if v := deploymentPod(t, objs, "luma-core").volume(t, "config"); v.ConfigMap == nil || v.ConfigMap.Name != "luma-config" {
		t.Errorf("core config volume = %+v, want ConfigMap luma-config", v.ConfigMap)
	}
}

func mapKeys[V any](m map[string]V) func(func(string) bool) {
	return func(yield func(string) bool) {
		for k := range m {
			if !yield(k) {
				return
			}
		}
	}
}

// ---- Every render ----

// TestCIValuesRender: each ci file renders, and every object carries the
// release's labels.
func TestCIValuesRender(t *testing.T) {
	for _, values := range ciValues {
		for _, o := range render(t, values) {
			if o.Metadata.Labels["app.kubernetes.io/instance"] != release || o.Metadata.Labels["app.kubernetes.io/name"] != "luma" {
				t.Errorf("%s: %s %s labels %v lack the release's", values, o.Kind, o.Metadata.Name, o.Metadata.Labels)
			}
		}
	}
	for _, p := range pods(t, render(t, minimal)) {
		if p.meta.Labels["app.kubernetes.io/component"] == "" {
			t.Errorf("%s pod has no component label", p)
		}
		if e := p.spec.EnableServiceLinks; e == nil || *e {
			t.Errorf("%s enableServiceLinks = %v, want false (no LUMA_*_PORT variables from Services)", p, val(e))
		}
	}
}
