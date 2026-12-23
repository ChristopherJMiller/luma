//go:build e2e

// Package e2e is Luma's kind suite (Task 28a; docs/e2e.md): the chart with
// the locally built images, against TLS Postgres, Dex's mock connector and
// fakeanthropic with its binding check on. Run it with `nix develop -c make
// e2e`.
//
// The harness follows patchbay's (TestMain, a budget under -test.timeout,
// LUMA_E2E_REUSE and LUMA_E2E_KEEP, diagnostics under .e2e/), and drives
// kind, kubectl and helm, all from the flake, as CLIs: no client-go.
// CLAUDE.md rule 2: the only kubeconfig is .e2e/kubeconfig, passed to every
// call, and the only cluster is luma-e2e.
package e2e

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"log"
	"maps"
	"math/big"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

const (
	clusterName = "luma-e2e"
	namespace   = "luma-e2e"
	release     = "luma"

	// The local images `make e2e-images` builds (IMAGE_TAG=e2e). The chart
	// takes the first three from test/e2e/values.yaml; the fake's name goes
	// in place of fakeImagePlaceholder.
	coreImage        = "luma-core:e2e"
	conductorImage   = "luma-conductor:e2e"
	smokescreenImage = "luma-smokescreen:e2e"
	fakeImage        = "luma-fakeanthropic:e2e"

	// What the test client talks to: kind's extraPortMappings publish the
	// NodePorts on the host's 127.0.0.1, and the client resolves every
	// *.e2e.test name there (dialer).
	publicURL = "http://luma.e2e.test:30080"
	issuer    = "http://dex.e2e.test:30556"

	// The mock person: Dex's mockCallback identity, in the registry under
	// connector mock.
	personID    = "kilgore"
	personName  = "Kilgore Trout"
	personEmail = "kilgore@kilgore.trout"

	// Synthetic, and the same in manifests/postgres.yaml and dex.yaml.
	coreDBPassword      = "e2e-not-a-secret-core-db"
	conductorDBPassword = "e2e-not-a-secret-conductor-db"
	dexClientSecret     = "e2e-not-a-secret-dex-client"

	rolloutTimeout    = 5 * time.Minute
	kindCreateTimeout = 10 * time.Minute
)

// The deployments setup waits for, in order: the dependencies, then the
// chart's (chartDeployments).
var deployments = append([]string{"postgres", "dex", "fakeanthropic", "redirector"}, chartDeployments...)

// chartDeployments are the chart's Deployments, in rollout order.
var chartDeployments = []string{"luma-core", "luma-conductor", "luma-gateway", "luma-egress-web"}

// The redirector (manifests/redirector.yaml) stands in for the internet
// (S6): CoreDNS answers its names with its fixed ClusterIP, which
// egress.web.allowRanges lets smokescreen reach.
const (
	redirectorIP = "10.96.100.100"
	publicHost   = "public.e2e.test"
	apiHost      = "api.anthropic.com"
	// caConfigMap holds the e2e CA (conductor.extraCaCertsConfigMap);
	// redirectorTLS the redirector's certificate, from that CA.
	caConfigMap   = "luma-e2e-ca"
	redirectorTLS = "redirector-tls"
)

var h *harness

type harness struct {
	root       string // repository root
	kubeconfig string // <root>/.e2e/kubeconfig, the only kubeconfig used
	diagDir    string // <root>/.e2e/diagnostics
	reuse      bool   // LUMA_E2E_REUSE=1: keep an existing cluster and install
	keep       bool   // LUMA_E2E_KEEP=1: do not delete the cluster at the end
	nodeIP     string // the kind node's InternalIP (Core's hostAliases for Dex)

	// ctx is the suite's: cancelled by a signal or the budget.
	ctx context.Context
	// stoppedDiagnosed is set once diagnostics were saved after the suite
	// was stopped; later failures are only fallout.
	stoppedDiagnosed atomic.Bool
}

func TestMain(m *testing.M) {
	os.Exit(runSuite(m))
}

// runSuite sets the suite up, runs it and tears it down, and returns the
// exit code. It returns rather than exiting, so its deferred calls run.
func runSuite(m *testing.M) int {
	flag.Parse() // suiteBudget reads -test.timeout
	var err error
	h, err = newHarness()
	if err != nil {
		log.Printf("e2e: %v", err)
		return 1
	}
	// Belt and braces: a child that ignores --kubeconfig still lands on the
	// e2e kubeconfig, never ~/.kube/config, and kubectl and helm keep their
	// caches under .e2e.
	for k, v := range h.childEnv() {
		if err := os.Setenv(k, v); err != nil {
			log.Printf("e2e: %v", err)
			return 1
		}
	}

	// A signal cancels the suite's context instead of killing the process,
	// so teardown still runs; go test's -timeout alarm panics without
	// teardown, so the suite gives up a margin earlier (suiteBudget).
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if budget := suiteBudget(); budget > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, budget)
		defer cancel()
		log.Printf("suite budget %s (-test.timeout less a margin for teardown)", budget)
	}
	h.ctx = ctx

	code := 1
	if err := h.setup(ctx); err != nil {
		log.Printf("e2e: setup: %v", err)
	} else {
		code = m.Run()
	}
	if ctx.Err() != nil {
		log.Printf("e2e: stopped early: %v", context.Cause(ctx))
		code = max(code, 1)
	}
	if err := h.teardown(context.WithoutCancel(ctx)); err != nil {
		log.Printf("e2e: teardown: %v", err)
		code = max(code, 1)
	}
	return code
}

// suiteBudget is how long the whole suite may run: -test.timeout less a
// margin, or 0 for no limit.
func suiteBudget() time.Duration {
	f := flag.Lookup("test.timeout")
	if f == nil {
		return 0
	}
	getter, ok := f.Value.(flag.Getter)
	if !ok {
		return 0
	}
	d, ok := getter.Get().(time.Duration)
	if !ok || d <= 0 {
		return 0
	}
	margin := min(max(d/10, 30*time.Second), 3*time.Minute, d/2)
	return d - margin
}

func newHarness() (*harness, error) {
	wd, err := os.Getwd() // go test runs in the package directory, test/e2e
	if err != nil {
		return nil, err
	}
	root := filepath.Clean(filepath.Join(wd, "..", ".."))
	if _, err := os.Stat(filepath.Join(root, "charts", "luma", "Chart.yaml")); err != nil {
		return nil, fmt.Errorf("cannot find the repository root from %s: %w", wd, err)
	}
	h := &harness{
		root:       root,
		kubeconfig: filepath.Join(root, ".e2e", "kubeconfig"),
		diagDir:    filepath.Join(root, ".e2e", "diagnostics"),
		reuse:      os.Getenv("LUMA_E2E_REUSE") == "1",
		keep:       os.Getenv("LUMA_E2E_KEEP") == "1",
	}
	// The flake names the kubeconfig too; they must agree.
	if k := os.Getenv("LUMA_E2E_KUBECONFIG"); k != "" && filepath.Clean(k) != h.kubeconfig {
		return nil, fmt.Errorf("LUMA_E2E_KUBECONFIG is %s, want %s", k, h.kubeconfig)
	}
	return h, nil
}

// childEnv is what every child process (kind, kubectl, helm, docker) gets on
// top of the suite's environment.
func (h *harness) childEnv() map[string]string {
	return map[string]string{
		"KUBECONFIG":      h.kubeconfig,
		"KUBECACHEDIR":    filepath.Join(h.root, ".e2e", "kube-cache"),
		"HELM_CACHE_HOME": filepath.Join(h.root, ".e2e", "helm-cache"),
	}
}

// exec runs a command from the repository root with stdin, and returns its
// stdout; stderr goes to the error. The command line is logged, never stdin
// (it carries the Secrets). When ctx ends the command gets SIGTERM, and
// SIGKILL 15 s later.
func (h *harness) exec(ctx context.Context, stdin []byte, name string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Dir = h.root
	cmd.Env = os.Environ()
	for k, v := range h.childEnv() {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = 15 * time.Second
	start := time.Now()
	err := cmd.Run()
	log.Printf("$ %s %s  (%s)", name, strings.Join(args, " "), time.Since(start).Round(100*time.Millisecond))
	if err != nil {
		return stdout.Bytes(), fmt.Errorf("%s %s: %w\n%s%s", name, strings.Join(args, " "), err, stdout.Bytes(), stderr.Bytes())
	}
	return stdout.Bytes(), nil
}

func (h *harness) run(ctx context.Context, name string, args ...string) (string, error) {
	out, err := h.exec(ctx, nil, name, args...)
	return string(out), err
}

// kubectl runs kubectl on the e2e kubeconfig, in the e2e namespace.
func (h *harness) kubectl(ctx context.Context, args ...string) (string, error) {
	return h.run(ctx, "kubectl", append([]string{"--kubeconfig", h.kubeconfig, "--namespace", namespace}, args...)...)
}

// apply applies YAML from stdin to the e2e namespace.
func (h *harness) apply(ctx context.Context, yaml []byte) error {
	_, err := h.exec(ctx, yaml, "kubectl", "--kubeconfig", h.kubeconfig, "--namespace", namespace, "apply", "-f", "-")
	return err
}

func (h *harness) setup(ctx context.Context) error {
	steps := []struct {
		name string
		fn   func(context.Context) error
	}{
		{"cluster", h.setupCluster},
		{"dns", h.patchCoreDNS},
		{"images", h.loadImages},
		{"install", h.install},
		{"rollout", h.waitForRollout},
		{"ready", h.ready},
	}
	for _, s := range steps {
		start := time.Now()
		if err := s.fn(ctx); err != nil {
			return fmt.Errorf("%s: %w", s.name, err)
		}
		log.Printf("setup %s done in %s", s.name, time.Since(start).Round(time.Second))
	}
	return nil
}

// setupCluster creates the kind cluster, or reuses it with
// LUMA_E2E_REUSE=1. Without REUSE an existing cluster is deleted first.
func (h *harness) setupCluster(ctx context.Context) error {
	if err := os.MkdirAll(filepath.Dir(h.kubeconfig), 0o700); err != nil {
		return err
	}
	out, err := h.run(ctx, "kind", "get", "clusters")
	if err != nil {
		return err
	}
	exists := false
	for _, c := range strings.Fields(out) {
		exists = exists || c == clusterName
	}
	switch {
	case exists && h.reuse:
		log.Printf("reusing kind cluster %s", clusterName)
		if _, err := h.run(ctx, "kind", "export", "kubeconfig", "--name", clusterName, "--kubeconfig", h.kubeconfig); err != nil {
			return err
		}
	default:
		if exists {
			log.Printf("kind cluster %s exists; deleting it for a fresh run (LUMA_E2E_REUSE=1 reuses it)", clusterName)
			if err := h.deleteCluster(ctx); err != nil {
				return err
			}
		}
		createCtx, cancel := context.WithTimeout(ctx, kindCreateTimeout)
		defer cancel()
		if _, err := h.run(createCtx, "kind", "create", "cluster", "--name", clusterName,
			"--config", filepath.Join("test", "e2e", "kind.yaml"),
			"--kubeconfig", h.kubeconfig, "--wait", "3m"); err != nil {
			return err
		}
	}
	ip, err := h.run(ctx, "kubectl", "--kubeconfig", h.kubeconfig, "get", "nodes",
		"-o", `jsonpath={range .items[*]}{.status.addresses[?(@.type=="InternalIP")].address}{"\n"}{end}`)
	if err != nil {
		return err
	}
	ips := strings.Fields(ip)
	if len(ips) != 1 || net.ParseIP(ips[0]) == nil {
		return fmt.Errorf("want one node with an InternalIP, got %q", ip)
	}
	h.nodeIP = ips[0]
	log.Printf("node InternalIP %s", h.nodeIP)
	return nil
}

// patchCoreDNS adds a hosts block to CoreDNS that answers the redirector's
// names with its ClusterIP, then restarts CoreDNS and waits for it (S6).
// kind's cluster config cannot hold CoreDNS entries. A patched Corefile is
// left as it is.
func (h *harness) patchCoreDNS(ctx context.Context) error {
	sys := []string{"--kubeconfig", h.kubeconfig, "--namespace", "kube-system"}
	corefile, err := h.run(ctx, "kubectl", append(sys, "get", "configmap", "coredns", "-o", "jsonpath={.data.Corefile}")...)
	if err != nil {
		return err
	}
	if !strings.Contains(corefile, publicHost) {
		patched, err := withHostsBlock(corefile)
		if err != nil {
			return err
		}
		cm, err := configMapYAML("coredns", "Corefile", patched)
		if err != nil {
			return err
		}
		if _, err := h.exec(ctx, cm, "kubectl", append(sys, "apply", "-f", "-")...); err != nil {
			return err
		}
		if _, err := h.run(ctx, "kubectl", append(sys, "rollout", "restart", "deployment/coredns")...); err != nil {
			return err
		}
	}
	_, err = h.run(ctx, "kubectl", append(sys, "rollout", "status", "deployment/coredns", "--timeout", rolloutTimeout.String())...)
	return err
}

// withHostsBlock puts the redirector's hosts block ahead of the kubernetes
// plugin in the Corefile's server block. fallthrough sends every other
// name on.
func withHostsBlock(corefile string) (string, error) {
	const anchor = "    kubernetes cluster.local"
	i := strings.Index(corefile, anchor)
	if i < 0 {
		return "", fmt.Errorf("the Corefile has no %q line to put the hosts block before", strings.TrimSpace(anchor))
	}
	block := fmt.Sprintf("    hosts {\n        %s %s %s\n        fallthrough\n    }\n", redirectorIP, publicHost, apiHost)
	return corefile[:i] + block + corefile[i:], nil
}

// loadImages loads the locally built images into the node. Each is saved
// for the host's platform only and loaded as an archive: `kind load
// docker-image` imports every platform an index names, and with Docker's
// containerd image store that fails on layers that were never pulled
// (patchbay's finding).
func (h *harness) loadImages(ctx context.Context) error {
	dir, err := os.MkdirTemp("", "luma-e2e-images")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	platform := "linux/" + runtime.GOARCH
	for i, img := range []string{coreImage, conductorImage, smokescreenImage, fakeImage} {
		if _, err := h.run(ctx, "docker", "image", "inspect", "--format", "{{.Id}}", img); err != nil {
			return fmt.Errorf("image %s is missing locally: run `nix develop -c make e2e-images` (make e2e does): %w", img, err)
		}
		archive := filepath.Join(dir, fmt.Sprintf("image-%d.tar", i))
		if _, err := h.run(ctx, "docker", "save", "--platform", platform, "-o", archive, img); err != nil {
			return fmt.Errorf("saving %s for %s: %w", img, platform, err)
		}
		if _, err := h.run(ctx, "kind", "load", "image-archive", "--name", clusterName, archive); err != nil {
			return err
		}
		_ = os.Remove(archive)
	}
	return nil
}

// install creates the namespace, the site's Secrets (synthetic), the e2e CA
// and the redirector's certificate, the fake's scripts, the e2e manifests
// and the chart, with what only run time knows (Core's hostAliases) in
// .e2e/values-runtime.yaml.
func (h *harness) install(ctx context.Context) error {
	ns := fmt.Sprintf("apiVersion: v1\nkind: Namespace\nmetadata:\n  name: %s\n", namespace)
	if _, err := h.exec(ctx, []byte(ns), "kubectl", "--kubeconfig", h.kubeconfig, "apply", "-f", "-"); err != nil {
		return err
	}
	secrets, err := siteSecrets()
	if err != nil {
		return err
	}
	if err := h.apply(ctx, secrets); err != nil {
		return err
	}
	pki, err := e2ePKI()
	if err != nil {
		return err
	}
	if err := h.apply(ctx, pki); err != nil {
		return err
	}
	scripts, err := os.ReadFile(filepath.Join(h.root, "test", "e2e", "scripts.json"))
	if err != nil {
		return err
	}
	cm, err := configMapYAML("fakeanthropic-scripts", "scripts.json", string(scripts))
	if err != nil {
		return err
	}
	if err := h.apply(ctx, cm); err != nil {
		return err
	}
	manifests, err := filepath.Glob(filepath.Join(h.root, "test", "e2e", "manifests", "*.yaml"))
	if err != nil {
		return err
	}
	for _, f := range manifests {
		raw, err := os.ReadFile(f)
		if err != nil {
			return err
		}
		if err := h.apply(ctx, bytes.ReplaceAll(raw, []byte(fakeImagePlaceholder), []byte(fakeImage))); err != nil {
			return err
		}
	}
	runtimeValues := filepath.Join(h.root, ".e2e", "values-runtime.yaml")
	v := fmt.Sprintf("# Written by the e2e harness: what only run time knows.\ncore:\n  hostAliases:\n    - ip: %q\n      hostnames: [dex.e2e.test]\n", h.nodeIP)
	if err := os.WriteFile(runtimeValues, []byte(v), 0o600); err != nil {
		return err
	}
	if err := h.helmUpgrade(ctx); err != nil {
		return err
	}
	// A reused cluster keeps its pods: restart those that run a local image
	// (rebuilt under the same tag), the gateway (it reads the gateway
	// tokens siteSecrets just rotated only at start: a stale one answers
	// the conductor 401), the fake, whose scripts' step counters live in
	// its process, and the redirector, whose certificate e2ePKI just
	// replaced.
	if h.reuse {
		for _, d := range []string{"fakeanthropic", "redirector", "luma-core", "luma-conductor", "luma-gateway", "luma-egress-web"} {
			if _, err := h.kubectl(ctx, "rollout", "restart", "deployment/"+d); err != nil {
				return err
			}
		}
	}
	return nil
}

// helmUpgrade installs or upgrades the release with the e2e values, the
// run-time values install wrote, and extra (`--set shed=true`).
func (h *harness) helmUpgrade(ctx context.Context, extra ...string) error {
	args := append([]string{"upgrade", "--install", release, filepath.Join("charts", "luma"),
		"--kubeconfig", h.kubeconfig, "--namespace", namespace,
		"-f", filepath.Join("test", "e2e", "values.yaml"), "-f", filepath.Join(h.root, ".e2e", "values-runtime.yaml")}, extra...)
	_, err := h.run(ctx, "helm", args...)
	return err
}

// e2ePKI is a fresh e2e CA, as the ConfigMap the conductor and evals trust
// (conductor.extraCaCertsConfigMap), and the redirector's certificate from
// it for both its names, as a TLS Secret. The keys live only in the
// cluster; the CA's is dropped.
func e2ePKI() ([]byte, error) {
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	ca := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "luma e2e CA"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(7 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, ca, ca, &caKey.PublicKey, caKey)
	if err != nil {
		return nil, err
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		return nil, err
	}
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	leaf := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: publicHost},
		DNSNames:     []string{publicHost, apiHost},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(7 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leaf, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		return nil, err
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(leafKey)
	if err != nil {
		return nil, err
	}
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})
	var b bytes.Buffer
	cm, err := configMapYAML(caConfigMap, "ca.crt", string(caPEM))
	if err != nil {
		return nil, err
	}
	b.Write(cm)
	fmt.Fprintf(&b, "---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: %s\ntype: kubernetes.io/tls\ndata:\n  tls.crt: %s\n  tls.key: %s\n", redirectorTLS,
		base64.StdEncoding.EncodeToString(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER})),
		base64.StdEncoding.EncodeToString(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})))
	return b.Bytes(), nil
}

// siteSecrets is what a site creates before the chart (charts/luma
// README), with synthetic values; tokens and the signing key are fresh.
func siteSecrets() ([]byte, error) {
	signing := make([]byte, 32)
	if _, err := rand.Read(signing); err != nil {
		return nil, err
	}
	interactive, err := randomHex(16)
	if err != nil {
		return nil, err
	}
	ci, err := randomHex(16)
	if err != nil {
		return nil, err
	}
	registry := fmt.Sprintf("people:\n  %s:\n    display_name: %s\n    tier: admin\n    emails:\n      mock: [%s]\n", personID, personName, personEmail)
	var b bytes.Buffer
	for _, s := range []struct {
		name string
		data map[string]string
	}{
		{"luma-core", map[string]string{"OIDC_CLIENT_SECRET": dexClientSecret, "SESSION_SIGNING_KEY": base64.StdEncoding.EncodeToString(signing)}},
		{"luma-registry", map[string]string{"registry.yaml": registry}},
		{"luma-core-db", map[string]string{"username": "luma_core", "password": coreDBPassword}},
		{"luma-conductor-db", map[string]string{"username": "luma_conductor", "password": conductorDBPassword}},
		{"luma-internal", map[string]string{"GATEWAY_TOKEN_INTERACTIVE": "e2e-not-a-secret-interactive-" + interactive, "GATEWAY_TOKEN_CI": "e2e-not-a-secret-ci-" + ci}},
		{"luma-anthropic", map[string]string{"ANTHROPIC_KEY_INTERACTIVE": "e2e-not-a-secret-anthropic-interactive", "ANTHROPIC_KEY_CI": "e2e-not-a-secret-anthropic-ci"}},
	} {
		fmt.Fprintf(&b, "---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: %s\ntype: Opaque\ndata:\n", s.name)
		for _, k := range slices.Sorted(maps.Keys(s.data)) {
			fmt.Fprintf(&b, "  %s: %s\n", k, base64.StdEncoding.EncodeToString([]byte(s.data[k])))
		}
	}
	return b.Bytes(), nil
}

func configMapYAML(name, key, value string) ([]byte, error) {
	if strings.Contains(value, "\r") {
		return nil, errors.New("configMapYAML: CR in value")
	}
	var b bytes.Buffer
	fmt.Fprintf(&b, "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: %s\ndata:\n  %s: |\n", name, key)
	for line := range strings.SplitSeq(strings.TrimRight(value, "\n"), "\n") {
		fmt.Fprintf(&b, "    %s\n", line)
	}
	return b.Bytes(), nil
}

func (h *harness) waitForRollout(ctx context.Context) error {
	for _, d := range deployments {
		start := time.Now()
		if _, err := h.kubectl(ctx, "rollout", "status", "deployment/"+d, "--timeout", rolloutTimeout.String()); err != nil {
			path := h.saveDiagnostics(context.WithoutCancel(ctx), "setup-"+d)
			return fmt.Errorf("deployment %s did not roll out: %w; diagnostics: %s", d, err, path)
		}
		log.Printf("deployment %s rolled out in %s", d, time.Since(start).Round(time.Second))
	}
	return nil
}

// ready waits until the test client reaches Core and Dex through the
// NodePorts: Core answers /v1/me (401 with no session), Dex its discovery.
func (h *harness) ready(ctx context.Context) error {
	c := &http.Client{Transport: transport(), Timeout: 5 * time.Second}
	for _, probe := range []struct {
		url    string
		status int
	}{
		{publicURL + "/v1/me", http.StatusUnauthorized},
		{issuer + "/.well-known/openid-configuration", http.StatusOK},
	} {
		deadline := time.Now().Add(2 * time.Minute)
		for {
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, probe.url, nil)
			if err != nil {
				return err
			}
			resp, err := c.Do(req)
			if err == nil {
				_ = resp.Body.Close()
				if resp.StatusCode == probe.status {
					break
				}
				err = fmt.Errorf("status %d", resp.StatusCode)
			}
			if time.Now().After(deadline) || ctx.Err() != nil {
				return fmt.Errorf("%s never answered %d: %w; diagnostics: %s", probe.url, probe.status, err, h.saveDiagnostics(context.WithoutCancel(ctx), "setup-ready"))
			}
			time.Sleep(time.Second)
		}
	}
	return nil
}

// diagnose saves cluster diagnostics after a failed test (t.Cleanup).
// Once the suite has been stopped only the first failure gets them.
func (h *harness) diagnose(t *testing.T) {
	t.Helper()
	t.Cleanup(func() {
		if !t.Failed() {
			return
		}
		if h.ctx.Err() != nil && h.stoppedDiagnosed.Swap(true) {
			t.Logf("suite stopped (%v); no further diagnostics", context.Cause(h.ctx))
			return
		}
		t.Logf("diagnostics: %s", h.saveDiagnostics(context.WithoutCancel(h.ctx), t.Name()))
	})
}

// saveDiagnostics writes the namespace's state (objects, events, pod
// descriptions, every container's logs) to a file under .e2e/diagnostics
// and returns its path. Never Secrets' contents. Luma's own logs are
// metadata only (CLAUDE.md rule 7).
func (h *harness) saveDiagnostics(ctx context.Context, label string) string {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	var b strings.Builder
	for _, args := range [][]string{
		{"get", "all,configmaps,events", "-o", "wide"},
		{"get", "secrets"},
		{"describe", "pods"},
		{"logs", "-l", "app.kubernetes.io/instance=" + release, "--all-containers", "--prefix", "--tail=300"},
		{"logs", "-l", "app.kubernetes.io/instance=" + release, "--all-containers", "--prefix", "--previous", "--tail=100"},
		{"logs", "-l", "app.kubernetes.io/name in (postgres,dex,fakeanthropic,redirector)", "--all-containers", "--prefix", "--tail=200"},
		{"get", "events", "--all-namespaces", "--sort-by=.lastTimestamp"},
	} {
		out, err := h.kubectl(ctx, args...)
		fmt.Fprintf(&b, "\n===== kubectl %s\n%s", strings.Join(args, " "), out)
		if err != nil && out == "" {
			fmt.Fprintf(&b, "(error: %v)\n", err)
		}
	}
	name := strings.NewReplacer("/", "_", " ", "_").Replace(label)
	path := filepath.Join(h.diagDir, fmt.Sprintf("%s-%s.log", time.Now().Format("20060102-150405"), name))
	if err := os.MkdirAll(h.diagDir, 0o700); err == nil {
		if err := os.WriteFile(path, []byte(b.String()), 0o600); err != nil {
			path = fmt.Sprintf("(not saved: %v)", err)
		}
	}
	return path
}

// teardown deletes the cluster unless LUMA_E2E_KEEP=1.
func (h *harness) teardown(ctx context.Context) error {
	if h.keep {
		log.Printf("LUMA_E2E_KEEP=1: keeping kind cluster %s (kubeconfig %s; `make e2e-down` deletes it)", clusterName, h.kubeconfig)
		return nil
	}
	return h.deleteCluster(ctx)
}

func (h *harness) deleteCluster(ctx context.Context) error {
	_, err := h.run(ctx, "kind", "delete", "cluster", "--name", clusterName, "--kubeconfig", h.kubeconfig)
	return err
}

// transport dials every *.e2e.test name at 127.0.0.1, where kind's
// extraPortMappings publish the NodePorts; nothing else is reachable.
func transport() *http.Transport {
	d := &net.Dialer{Timeout: 10 * time.Second}
	return &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			if !strings.HasSuffix(host, ".e2e.test") {
				return nil, fmt.Errorf("e2e client: refusing to dial %s", addr)
			}
			return d.DialContext(ctx, network, net.JoinHostPort("127.0.0.1", port))
		},
		ForceAttemptHTTP2:   false,
		MaxIdleConnsPerHost: 4,
	}
}

func randomHex(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}
