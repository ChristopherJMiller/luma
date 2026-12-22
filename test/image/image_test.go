//go:build image

// The image tests (Task 25) run the built images with `docker run --network
// none` and check what each one ships. Run them with
// `nix develop -c make images image-check`; the Makefile names the images in
// LUMA_IMAGE_{CORE,CONDUCTOR,SMOKESCREEN}.
package image

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// nonroot is distroless's nonroot user and group.
const nonroot = "65532:65532"

// webDir is where Core reads the PWA by default (C6 LUMA_WEB_DIR).
const webDir = "/usr/share/luma/web"

// cliDir is the conductor's last layer: the CLI's platform package (S35).
const cliDir = "/opt/claude-cli"

func image(t *testing.T, name string) string {
	t.Helper()
	v := os.Getenv(name)
	if v == "" {
		t.Fatalf("%s is unset: run the image tests with `make image-check`", name)
	}
	return v
}

type result struct {
	stdout, stderr string
	code           int
}

// docker runs the docker CLI and returns its output and exit code; it fails
// the test only if docker could not be run at all.
func docker(t *testing.T, args ...string) result {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "docker", args...)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	err := cmd.Run()
	var exit *exec.ExitError
	switch {
	case err == nil:
		return result{out.String(), errb.String(), 0}
	case errors.As(err, &exit):
		return result{out.String(), errb.String(), exit.ExitCode()}
	default:
		t.Fatalf("docker %s: %v", strings.Join(args, " "), err)
		return result{}
	}
}

// run is `docker run --rm --network none`, then flags (-e, --entrypoint), the image and its arguments.
func run(t *testing.T, img string, flags []string, args ...string) result {
	t.Helper()
	argv := append([]string{"run", "--rm", "--network", "none"}, flags...)
	return docker(t, append(append(argv, img), args...)...)
}

func inspect(t *testing.T, img, format string) string {
	t.Helper()
	r := docker(t, "image", "inspect", "--format", format, img)
	if r.code != 0 {
		t.Fatalf("docker image inspect %s: %s", img, r.stderr)
	}
	return strings.TrimSpace(r.stdout)
}

// coreEnv is every variable config-check requires, with synthetic values.
func coreEnv(override map[string]string) []string {
	env := map[string]string{
		"LUMA_PUBLIC_URL":          "https://luma.example.test",
		"LUMA_OIDC_ISSUER":         "https://auth.example.test/dex",
		"LUMA_OIDC_CLIENT_ID":      "luma-core",
		"LUMA_OIDC_CLIENT_SECRET":  "synthetic-client-secret",
		"LUMA_SESSION_SIGNING_KEY": base64.StdEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef")),
		"LUMA_INTERNAL_PRINCIPALS": "conductor=system:serviceaccount:luma:luma-conductor,evals=system:serviceaccount:luma:luma-evals,reconcile=system:serviceaccount:luma:luma-usage-reconcile",
		"PGHOST":                   "luma-pg-rw",
		"PGPORT":                   "5432",
		"PGUSER":                   "luma_core",
		"PGPASSWORD":               "synthetic-pg-password",
		"PGSSLMODE":                "require",
	}
	for k, v := range override {
		env[k] = v
	}
	flags := make([]string, 0, 2*len(env))
	for k, v := range env {
		flags = append(flags, "-e", k+"="+v)
	}
	return flags
}

func TestCoreRunsAsNonRoot(t *testing.T) {
	core := image(t, "LUMA_IMAGE_CORE")
	if got := inspect(t, core, "{{.Config.User}}"); got != nonroot {
		t.Errorf("core runs as %q, want %q", got, nonroot)
	}
	if got := inspect(t, core, "{{json .Config.Entrypoint}} {{json .Config.Cmd}}"); got != `["/luma-core"] ["serve"]` {
		t.Errorf("core entrypoint and command: %s", got)
	}
}

// TestCoreImageHasWebBuild checks the PWA Core serves from LUMA_WEB_DIR's
// default: index.html and every file it names. Serving it needs Postgres and
// the OIDC issuer, so the running check is Task 28a's.
func TestCoreImageHasWebBuild(t *testing.T) {
	core := image(t, "LUMA_IMAGE_CORE")
	files := copyOut(t, core, webDir)
	index, ok := files["index.html"]
	if !ok {
		t.Fatalf("no %s/index.html; the image has %d files there", webDir, len(files))
	}
	if !strings.Contains(index, `<div id="root"></div>`) || !strings.Contains(index, "<title>Luma</title>") {
		t.Errorf("index.html is not the PWA's:\n%s", index)
	}
	named := regexp.MustCompile(`(?:src|href)="/([^"]+)"`).FindAllStringSubmatch(index, -1)
	if len(named) < 3 {
		t.Fatalf("index.html names %d files, want the script, the stylesheet and the manifest", len(named))
	}
	for _, m := range named {
		if _, ok := files[m[1]]; !ok {
			t.Errorf("index.html names /%s, which is not in %s", m[1], webDir)
		}
	}
	for _, f := range []string{"sw.js", "manifest.webmanifest"} {
		if _, ok := files[f]; !ok {
			t.Errorf("no %s/%s", webDir, f)
		}
	}
}

// copyOut returns the regular files under dir in img, by path relative to dir.
func copyOut(t *testing.T, img, dir string) map[string]string {
	t.Helper()
	id := strings.TrimSpace(docker(t, "create", img).stdout)
	if id == "" {
		t.Fatalf("docker create %s failed", img)
	}
	t.Cleanup(func() { docker(t, "rm", id) })
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	out, err := exec.CommandContext(ctx, "docker", "cp", id+":"+dir, "-").Output()
	if err != nil {
		t.Fatalf("docker cp %s: %v", dir, err)
	}
	files := map[string]string{}
	tr := tar.NewReader(bytes.NewReader(out))
	base := filepath.Base(dir) + "/"
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("reading %s: %v", dir, err)
		}
		if h.Typeflag != tar.TypeReg {
			continue
		}
		b, err := io.ReadAll(tr)
		if err != nil {
			t.Fatal(err)
		}
		files[strings.TrimPrefix(h.Name, base)] = string(b)
	}
	return files
}

func TestCoreLoadsTimezoneInDistroless(t *testing.T) {
	core := image(t, "LUMA_IMAGE_CORE")
	r := run(t, core, coreEnv(map[string]string{"LUMA_TIMEZONE": "America/Los_Angeles"}), "config-check")
	if r.code != 0 {
		t.Fatalf("config-check with America/Los_Angeles exited %d:\n%s", r.code, r.stderr)
	}
	// The check is real: a zone that does not exist fails, naming the variable.
	r = run(t, core, coreEnv(map[string]string{"LUMA_TIMEZONE": "America/Nowhere"}), "config-check")
	if r.code == 0 || !strings.Contains(r.stderr, "LUMA_TIMEZONE") {
		t.Errorf("config-check with America/Nowhere exited %d:\n%s", r.code, r.stderr)
	}
}

func TestCoreRefusesEmptySecret(t *testing.T) {
	core := image(t, "LUMA_IMAGE_CORE")
	r := run(t, core, coreEnv(map[string]string{"LUMA_OIDC_CLIENT_SECRET": ""}), "config-check")
	if r.code == 0 || !strings.Contains(r.stderr, "LUMA_OIDC_CLIENT_SECRET") {
		t.Errorf("config-check with an empty secret exited %d:\n%s", r.code, r.stderr)
	}
	if strings.Contains(r.stdout+r.stderr, "synthetic-pg-password") {
		t.Error("config-check printed a secret value")
	}
}

// cliPin is the direct @anthropic-ai/claude-code pin, the single CLI source (S19).
func cliPin(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("../../conductor/package.json")
	if err != nil {
		t.Fatal(err)
	}
	var pkg struct {
		Dependencies map[string]string `json:"dependencies"`
	}
	if err := json.Unmarshal(b, &pkg); err != nil {
		t.Fatal(err)
	}
	v := pkg.Dependencies["@anthropic-ai/claude-code"]
	if v == "" {
		t.Fatal("conductor/package.json pins no @anthropic-ai/claude-code")
	}
	return v
}

func TestConductorCLIVersionMatchesPin(t *testing.T) {
	conductor := image(t, "LUMA_IMAGE_CONDUCTOR")
	pin := cliPin(t)
	// The native binary itself, as the entrypoint: no node, no wrapper.
	r := run(t, conductor, []string{"--entrypoint", cliDir + "/claude"}, "--version")
	if r.code != 0 || !strings.Contains(r.stdout, pin) {
		t.Errorf("claude --version exited %d with %q, want it to contain %s\n%s", r.code, r.stdout, pin, r.stderr)
	}
	if got := inspect(t, conductor, `{{range .Config.Env}}{{println .}}{{end}}`); !strings.Contains("\n"+got+"\n", "\nLUMA_CLI_PATH="+cliDir+"/claude\n") {
		t.Errorf("the image does not set LUMA_CLI_PATH=%s/claude:\n%s", cliDir, got)
	}
}

// TestCLIIsLastLayer: the last layer adds the CLI's platform package and
// nothing else (S35), so a CLI bump changes only that layer.
func TestCLIIsLastLayer(t *testing.T) {
	conductor := image(t, "LUMA_IMAGE_CONDUCTOR")
	history := strings.Split(strings.TrimSpace(docker(t, "history", "--no-trunc", "--format", "{{.CreatedBy}}", conductor).stdout), "\n")
	if len(history) == 0 || !strings.Contains(history[0], cliDir) {
		t.Errorf("the last history entry is %q, want the copy into %s", history[0], cliDir)
	}
	names := lastLayer(t, conductor)
	if len(names) == 0 {
		t.Fatal("the last layer is empty")
	}
	sawBinary := false
	for _, n := range names {
		n = strings.TrimSuffix(n, "/")
		if n != "opt" && n != strings.TrimPrefix(cliDir, "/") && !strings.HasPrefix(n, strings.TrimPrefix(cliDir, "/")+"/") {
			t.Errorf("the last layer adds %s, outside %s", n, cliDir)
		}
		sawBinary = sawBinary || n == strings.TrimPrefix(cliDir, "/")+"/claude"
	}
	if !sawBinary {
		t.Errorf("the last layer has no %s/claude: %v", cliDir, names)
	}
}

// lastLayer lists the paths in img's last layer, read from `docker save`.
func lastLayer(t *testing.T, img string) []string {
	t.Helper()
	saved := filepath.Join(t.TempDir(), "image.tar")
	if r := docker(t, "save", "-o", saved, img); r.code != 0 {
		t.Fatalf("docker save: %s", r.stderr)
	}
	var manifest []struct{ Layers []string }
	if err := json.Unmarshal(readMember(t, saved, "manifest.json"), &manifest); err != nil || len(manifest) != 1 || len(manifest[0].Layers) == 0 {
		t.Fatalf("manifest.json: %v %+v", err, manifest)
	}
	layer := readMember(t, saved, manifest[0].Layers[len(manifest[0].Layers)-1])
	var r io.Reader = bytes.NewReader(layer)
	if len(layer) > 2 && layer[0] == 0x1f && layer[1] == 0x8b {
		zr, err := gzip.NewReader(r)
		if err != nil {
			t.Fatal(err)
		}
		r = zr
	}
	var names []string
	tr := tar.NewReader(bufio.NewReader(r))
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return names
		}
		if err != nil {
			t.Fatalf("reading the last layer: %v", err)
		}
		names = append(names, h.Name)
	}
}

// readMember returns one file from a tar archive on disk.
func readMember(t *testing.T, archive, name string) []byte {
	t.Helper()
	f, err := os.Open(archive)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	tr := tar.NewReader(f)
	for {
		h, err := tr.Next()
		if err != nil {
			t.Fatalf("%s has no %s: %v", archive, name, err)
		}
		if h.Name == name {
			b, err := io.ReadAll(tr)
			if err != nil {
				t.Fatal(err)
			}
			return b
		}
	}
}

// TestConductorAppHasNoNativeCLI: /app carries the SDK without its optional
// native CLI, and claude-code without its platform binaries; the only CLI is
// the last layer's.
func TestConductorAppHasNoNativeCLI(t *testing.T) {
	conductor := image(t, "LUMA_IMAGE_CONDUCTOR")
	r := run(t, conductor, nil, "-e", "process.stdout.write(require('node:fs').readdirSync('/app/node_modules/.pnpm').join('\\n'))")
	if r.code != 0 {
		t.Fatalf("listing /app/node_modules/.pnpm exited %d: %s", r.code, r.stderr)
	}
	pkgs := strings.Split(r.stdout, "\n")
	sdk := false
	for _, p := range pkgs {
		if strings.HasPrefix(p, "@anthropic-ai+claude-code-") || strings.HasPrefix(p, "@anthropic-ai+claude-agent-sdk-") {
			t.Errorf("/app has %s", p)
		}
		sdk = sdk || strings.HasPrefix(p, "@anthropic-ai+claude-agent-sdk@")
	}
	if !sdk {
		t.Errorf("/app has no @anthropic-ai/claude-agent-sdk: %v", pkgs)
	}
}

// shells are file names no image may hold, wherever they are (a distroless
// debug image keeps busybox's sh under /busybox).
var shells = map[string]bool{"sh": true, "bash": true, "dash": true, "ash": true, "zsh": true, "ksh": true, "mksh": true, "busybox": true}

func TestConductorNoShell(t *testing.T) {
	for _, name := range []string{"LUMA_IMAGE_CONDUCTOR", "LUMA_IMAGE_CORE", "LUMA_IMAGE_SMOKESCREEN"} {
		t.Run(name, func(t *testing.T) {
			img := image(t, name)
			if r := run(t, img, []string{"--entrypoint", "/bin/sh"}, "-c", "true"); r.code == 0 {
				t.Errorf("%s ran /bin/sh", img)
			}
			names := exported(t, img)
			if len(names) < 10 {
				t.Fatalf("%s exports only %v", img, names)
			}
			for _, n := range names {
				if shells[filepath.Base(n)] {
					t.Errorf("%s has %s", img, n)
				}
			}
		})
	}
}

// exported lists every path in a container of img (`docker export`).
func exported(t *testing.T, img string) []string {
	t.Helper()
	id := strings.TrimSpace(docker(t, "create", img).stdout)
	if id == "" {
		t.Fatalf("docker create %s failed", img)
	}
	t.Cleanup(func() { docker(t, "rm", id) })
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "docker", "export", id)
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var names []string
	tr := tar.NewReader(out)
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("docker export %s: %v", img, err)
		}
		names = append(names, h.Name)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatalf("docker export %s: %v", img, err)
	}
	return names
}

func TestConductorRunsAsNonRoot(t *testing.T) {
	conductor := image(t, "LUMA_IMAGE_CONDUCTOR")
	r := run(t, conductor, nil, "-e", "process.stdout.write(process.getuid() + ':' + process.getgid())")
	if r.code != 0 || r.stdout != nonroot {
		t.Errorf("node ran as %q (exit %d), want %s\n%s", r.stdout, r.code, nonroot, r.stderr)
	}
}

// TestConductorNodeIsTheFlakes: the image's node has the minor every test
// runs on, the flake's (hard rule 1), not whatever a distroless digest
// carries. Patches may differ: Renovate moves the image's, nixpkgs the flake's.
func TestConductorNodeIsTheFlakes(t *testing.T) {
	conductor := image(t, "LUMA_IMAGE_CONDUCTOR")
	flake, err := exec.CommandContext(context.Background(), "node", "--version").Output()
	if err != nil {
		t.Fatalf("node --version (run inside the flake): %v", err)
	}
	minor := regexp.MustCompile(`^v\d+\.\d+\.`)
	want := minor.FindString(string(flake))
	r := run(t, conductor, nil, "--version")
	if r.code != 0 || want == "" || minor.FindString(r.stdout) != want {
		t.Errorf("the image's node is %q, the flake's %q", r.stdout, flake)
	}
}

func TestEvalsEntrypointRuns(t *testing.T) {
	conductor := image(t, "LUMA_IMAGE_CONDUCTOR")
	r := run(t, conductor, nil, "/app/dist/evals/main.js", "--help")
	if r.code != 0 || !strings.HasPrefix(r.stdout, "usage: main.js run --suite ") {
		t.Errorf("evals --help exited %d:\n%s%s", r.code, r.stdout, r.stderr)
	}
}

// TestConductorLoadsAndChecksConfig: every module of dist/main.js loads from
// /app/node_modules, and with no configuration the conductor names what is
// missing. LUMA_CLI_PATH is not among it: the image sets it.
func TestConductorLoadsAndChecksConfig(t *testing.T) {
	conductor := image(t, "LUMA_IMAGE_CONDUCTOR")
	r := run(t, conductor, nil)
	if r.code != 1 {
		t.Fatalf("the conductor with no configuration exited %d, want 1:\n%s%s", r.code, r.stdout, r.stderr)
	}
	var line struct {
		Msg string `json:"msg"`
		Err string `json:"err"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(r.stdout)), &line); err != nil {
		t.Fatalf("not one JSON log line: %v\n%s%s", err, r.stdout, r.stderr)
	}
	if line.Msg != "conductor failed to start" || !strings.Contains(line.Err, "LUMA_GATEWAY_URL is required") || strings.Contains(line.Err, "LUMA_CLI_PATH") {
		t.Errorf("startup failure: %+v", line)
	}
}

// TestSmokescreenVersion: smokescreen v0.1.0, built from hack/smokescreen, so
// with that module's golang.org/x/net rather than smokescreen's own (a plain
// `go install …@v0.1.0` prints the same version).
func TestSmokescreenVersion(t *testing.T) {
	smokescreen := image(t, "LUMA_IMAGE_SMOKESCREEN")
	r := run(t, smokescreen, nil, "--version")
	if r.code != 0 || !strings.Contains(r.stdout, "v0.1.0") {
		t.Errorf("smokescreen --version exited %d: %q\n%s", r.code, r.stdout, r.stderr)
	}
	bin := filepath.Join(t.TempDir(), "smokescreen")
	if err := os.WriteFile(bin, []byte(copyOut(t, smokescreen, "/smokescreen")["smokescreen"]), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := exec.CommandContext(context.Background(), "go", "version", "-m", bin).Output()
	if err != nil {
		t.Fatalf("go version -m: %v", err)
	}
	mod, err := os.ReadFile("../../hack/smokescreen/go.mod")
	if err != nil {
		t.Fatal(err)
	}
	xnet := regexp.MustCompile(`golang\.org/x/net (v\S+)`).FindSubmatch(mod)
	if xnet == nil {
		t.Fatal("hack/smokescreen/go.mod requires no golang.org/x/net")
	}
	for _, want := range []string{"\tmod\tgithub.com/stripe/smokescreen\tv0.1.0\t", "\tdep\tgolang.org/x/net\t" + string(xnet[1]) + "\t"} {
		if !strings.Contains(string(info), want) {
			t.Errorf("the image's smokescreen lacks %q:\n%s", strings.TrimSpace(want), info)
		}
	}
	if got := inspect(t, smokescreen, "{{.Config.User}}"); got != nonroot {
		t.Errorf("smokescreen runs as %q, want %q", got, nonroot)
	}
}
