package e2e

// No build tag: `make test` runs this check too, with no cluster.

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// fakeImagePlaceholder stands in manifests/fakeanthropic.yaml for the
// locally built fake, which the harness loads into kind and names
// (fakeImage); it is never pulled, so it has no registry digest.
const fakeImagePlaceholder = "${FAKEANTHROPIC_IMAGE}"

// pinned is name:tag@sha256:<64 hex>, the form CLAUDE.md rule 4 requires.
var pinned = regexp.MustCompile(`^[a-z0-9][a-z0-9./_-]*(:[0-9]+)?(/[a-z0-9._-]+)*:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$`)

var imageLine = regexp.MustCompile(`^\s*(?:-\s+)?image:\s*(\S+)`)

// TestManifestImagesPinned (S19): every image in kind.yaml and the e2e
// manifests is pinned by tag and digest, but the fake's placeholder.
func TestManifestImagesPinned(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("manifests", "*.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	files = append(files, "kind.yaml")
	if len(files) < 4 {
		t.Fatalf("found only %v", files)
	}
	seen := 0
	for _, f := range files {
		for _, bad := range unpinnedImages(t, f) {
			t.Errorf("%s: image %q is not pinned by tag and digest", f, bad)
		}
		seen += len(imagesIn(t, f))
	}
	// postgres (2), dex, the fake and its records sidecar, the kind node.
	if seen < 6 {
		t.Fatalf("found %d image lines; the scan is broken", seen)
	}
}

// TestUnpinnedImagesAreCaught keeps the check honest: a tag without a
// digest, a digest without a tag and a short digest are all reported.
func TestUnpinnedImagesAreCaught(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, "x.yaml")
	body := strings.Join([]string{
		"containers:",
		"  - image: postgres:16.16-trixie",
		"  - image: postgres@sha256:8c56a5f8982cf54400049fdfa1887ac6c3894f9a3c2e1c96646a69a7b9751084",
		"  - image: postgres:16.16-trixie@sha256:8c56a5f8",
		"  - image: postgres:16.16-trixie@sha256:8c56a5f8982cf54400049fdfa1887ac6c3894f9a3c2e1c96646a69a7b9751084",
		"  - name: x",
		"    image: ghcr.io/dexidp/dex:v2.46.0@sha256:933fcd3f523338c847b88ef84a7145fb2fcb7b9917f08418612afeaaa2001777",
		"  - image: " + fakeImagePlaceholder,
		"nodes:",
		"  - role: control-plane",
		"    image: kindest/node:v1.33.12",
	}, "\n")
	if err := os.WriteFile(f, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	got := unpinnedImages(t, f)
	want := []string{
		"postgres:16.16-trixie",
		"postgres@sha256:8c56a5f8982cf54400049fdfa1887ac6c3894f9a3c2e1c96646a69a7b9751084",
		"postgres:16.16-trixie@sha256:8c56a5f8",
		"kindest/node:v1.33.12",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("unpinned = %q, want %q", got, want)
	}
}

func imagesIn(t *testing.T, path string) []string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var images []string
	for line := range strings.SplitSeq(string(raw), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "#") {
			continue
		}
		if m := imageLine.FindStringSubmatch(line); m != nil {
			images = append(images, strings.Trim(m[1], `"'`))
		}
	}
	return images
}

func unpinnedImages(t *testing.T, path string) []string {
	t.Helper()
	var bad []string
	for _, img := range imagesIn(t, path) {
		if img != fakeImagePlaceholder && !pinned.MatchString(img) {
			bad = append(bad, img)
		}
	}
	return bad
}
