# luma - run every target inside the flake's shell:
#   nix develop -c make <target>
# The shell supplies go, node, pnpm, golangci-lint, helm, kind and
# postgresql; nothing here downloads tools.
#
# Targets for later tasks exist now as placeholders that print
# "not yet implemented (Task N)" and succeed, so `ci-ok` composes from the
# start. The task that implements a target replaces its recipe.

SHELL := bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help

MODULE := github.com/ChristopherJMiller/luma

# Version metadata, stamped in with -ldflags. DATE is the commit time, not
# "now", so two builds of one commit are identical.
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
COMMIT  ?= $(shell git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)
DATE    ?= $(shell git log -1 --format=%cI 2>/dev/null || echo unknown)
LDFLAGS := -s -w \
	-X $(MODULE)/core/internal/version.Version=$(VERSION) \
	-X $(MODULE)/core/internal/version.Commit=$(COMMIT) \
	-X $(MODULE)/core/internal/version.Date=$(DATE)

GO_TEST_FLAGS ?= -race -count=1

##@ General

.PHONY: help
help: ## Show this help.
	@awk 'BEGIN {FS = ":.*##"; printf "Usage: nix develop -c make \033[36m<target>\033[0m\n"} \
		/^[a-zA-Z_0-9-]+:.*?##/ { printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2 } \
		/^##@/ { printf "\n\033[1m%s\033[0m\n", substr($$0, 5) }' $(MAKEFILE_LIST)

.PHONY: tools-versions
tools-versions: ## Print the version of every tool in the dev shell.
	@# `sed -n 1p` (not head) reads all input, so no tool dies of SIGPIPE.
	@go version
	@gopls version | sed -n 1p
	@golangci-lint version
	@govulncheck -version | sed -n '/^Scanner:/p'
	@echo "node $$(node --version)"
	@echo "pnpm $$(pnpm --version)"
	@postgres --version
	@kind version
	@kubectl version --client | sed -n 1p
	@echo "helm $$(helm version --short)"
	@docker --version
	@docker buildx version
	@jq --version
	@yq --version
	@echo "actionlint $$(actionlint -version | sed -n 1p)"
	@echo "gitleaks $$(gitleaks version)"
	@openssl version
	@echo "libfaketime: $$LUMA_FAKETIME_LIB"
	@test -f "$$LUMA_FAKETIME_LIB"
	@echo "e2e kubeconfig: $$LUMA_E2E_KUBECONFIG"

##@ Development

.PHONY: fmt
fmt: ## Format Go sources.
	golangci-lint fmt ./...

.PHONY: vet
vet: ## go vet.
	go vet ./...

.PHONY: lint
lint: check-chart-sync ## golangci-lint, tsc typecheck, then helm lint over every chart CI values file.
	golangci-lint run ./...
	@# The typecheck is the exhaustiveness check for `satisfies` tables (S20).
	pnpm -r --if-present run typecheck
	@shopt -s nullglob; for f in charts/luma/ci/*-values.yaml; do \
		echo "helm lint --strict -f $$f"; \
		helm lint --strict charts/luma -f "$$f"; \
	done

##@ Test

.PHONY: test
test: test-go test-ts ## Go and TypeScript unit tests (never the spikes).

.PHONY: test-go
test-go: ## Go tests with the race detector, then the PDF page counter's memory limit (it cannot apply under -race).
	go test $(GO_TEST_FLAGS) ./...
	go test -count=1 -run '^TestPdfChildMemoryLimit$$' ./core/internal/attachments/

.PHONY: test-ts
test-ts: fakeanthropic ## TypeScript tests in every workspace package (spike files are excluded by their packages' configs; the conductor's int tests run bin/fakeanthropic).
	pnpm -r test

.PHONY: check-hygiene
check-hygiene: ## Fail on tracked binaries, big files, secret-type files or secrets in history.
	hack/check-hygiene.sh

.PHONY: check-versions
check-versions: ## Fail unless go.mod, the Dockerfile and the SDK/CLI pins agree with the flake.
	hack/check-versions.sh

.PHONY: check-chart-sync
check-chart-sync: ## Chart copies of agents/ equal the originals (fix: hack/check-chart-sync.sh --write).
	hack/check-chart-sync.sh

.PHONY: vulncheck
vulncheck: ## Known vulnerabilities in code Luma calls (govulncheck), and in the smokescreen it builds.
	govulncheck ./...
	govulncheck -C hack/smokescreen github.com/stripe/smokescreen

##@ Build

.PHONY: build
build: ## Build every Go package, version-stamped.
	go build -ldflags '$(LDFLAGS)' ./...

.PHONY: ldflags
ldflags: ## Print the -ldflags the build stamps (CI's publish job passes VERSION).
	@echo '$(LDFLAGS)'

# Images (Task 25), loaded into the local docker as <name>:$(IMAGE_TAG), with
# the same version stamp as `make build`.
# DOCKER_BUILD_FLAGS adds flags to every build: --platform=linux/arm64, or
# --network=host where the docker bridge has no DNS.
IMAGE_TAG ?= dev
LUMA_IMAGE_CORE ?= luma-core:$(IMAGE_TAG)
LUMA_IMAGE_CONDUCTOR ?= luma-conductor:$(IMAGE_TAG)
LUMA_IMAGE_SMOKESCREEN ?= luma-smokescreen:$(IMAGE_TAG)
LUMA_IMAGE_FAKEANTHROPIC ?= luma-fakeanthropic:$(IMAGE_TAG)
DOCKER_BUILD_FLAGS ?=
DOCKER_BUILD = docker buildx build --load $(DOCKER_BUILD_FLAGS) --build-arg 'LDFLAGS=$(LDFLAGS)'

.PHONY: image-core
image-core: ## The core image: luma-core and the PWA.
	$(DOCKER_BUILD) --target core -t $(LUMA_IMAGE_CORE) .

.PHONY: image-conductor
image-conductor: ## The conductor image: dist/main.js, dist/evals/main.js, then the CLI as the last layer.
	$(DOCKER_BUILD) --target conductor -t $(LUMA_IMAGE_CONDUCTOR) .

.PHONY: image-smokescreen
image-smokescreen: ## The smokescreen image (stripe/smokescreen, built from source).
	$(DOCKER_BUILD) --target smokescreen -t $(LUMA_IMAGE_SMOKESCREEN) .

.PHONY: image-fakeanthropic
image-fakeanthropic: ## The fakeanthropic image (e2e only; never published).
	$(DOCKER_BUILD) --target fakeanthropic -t $(LUMA_IMAGE_FAKEANTHROPIC) .

.PHONY: images
images: image-core image-conductor image-smokescreen ## Build the core, conductor and smokescreen images.

.PHONY: image-check
image-check: ## The image tests, against the images `make images` built.
	LUMA_IMAGE_CORE='$(LUMA_IMAGE_CORE)' LUMA_IMAGE_CONDUCTOR='$(LUMA_IMAGE_CONDUCTOR)' \
	LUMA_IMAGE_SMOKESCREEN='$(LUMA_IMAGE_SMOKESCREEN)' \
	go test -tags image -count=1 -timeout 15m -v ./test/image/

.PHONY: chart-test
chart-test: ## Render and assert on the Helm chart (`make test` runs these too).
	go test -count=1 ./test/chart/

##@ End to end (kind + the chart + TLS Postgres + Dex + fakeanthropic; docs/e2e.md)

E2E_CLUSTER    := luma-e2e
# The ONLY kubeconfig e2e uses (CLAUDE.md rule 2). Never ~/.kube/config.
E2E_KUBECONFIG := $(CURDIR)/.e2e/kubeconfig
# kubectl and helm cache discovery here, not in the shared ~/.kube/cache.
E2E_KUBECACHE  := $(CURDIR)/.e2e/kube-cache
E2E_TIMEOUT    ?= 30m
E2E_GO_TEST     = KUBECONFIG=$(E2E_KUBECONFIG) KUBECACHEDIR=$(E2E_KUBECACHE) \
	go test -tags e2e -count=1 -timeout $(E2E_TIMEOUT) -v ./test/e2e/

.PHONY: e2e
e2e: e2e-images ## The kind suite. LUMA_E2E_REUSE=1 reuses the cluster; LUMA_E2E_KEEP=1 keeps it.
	$(E2E_GO_TEST)

.PHONY: e2e-up
e2e-up: e2e-images ## Create (or reuse) the e2e cluster and install the chart, run no tests, keep it.
	LUMA_E2E_REUSE=1 LUMA_E2E_KEEP=1 $(E2E_GO_TEST) -run '^$$'

.PHONY: e2e-down
e2e-down: ## Delete the luma-e2e kind cluster.
	kind delete cluster --name $(E2E_CLUSTER) --kubeconfig $(E2E_KUBECONFIG)

.PHONY: e2e-images
e2e-images: ## The core, conductor, smokescreen and fakeanthropic images, tagged e2e (the harness loads them into kind).
	$(MAKE) images image-fakeanthropic IMAGE_TAG=e2e

##@ Spikes

# Spike G's gateway, pinned by tag and index digest (Renovate moves both).
AGENTGATEWAY_IMAGE ?= ghcr.io/agentgateway/agentgateway:v1.6.0@sha256:9d3e6044ddcdc0878b1787f77bd401252b95e22684203fb5e874c4c42d2ed90c

.PHONY: gateway-spike
gateway-spike: ## Spike G: agentgateway passthrough (docker; host ports 8080, 15000, 15020, 15021; ~4 min).
	AGENTGATEWAY_IMAGE='$(AGENTGATEWAY_IMAGE)' go test $(GO_TEST_FLAGS) -tags gateway -timeout 15m -v ./test/gateway/

.PHONY: fakeanthropic
fakeanthropic: ## Build the fake Messages API binary (bin/fakeanthropic).
	go build -o bin/fakeanthropic ./test/fakeanthropic/cmd/fakeanthropic

.PHONY: sdk-spike
sdk-spike: fakeanthropic ## Spike S: the pinned Agent SDK and CLI against the fake (offline, no key; ~1 min).
	pnpm --filter conductor exec vitest run -c vitest.spike.config.ts

.PHONY: transcript-fixture
transcript-fixture: fakeanthropic ## Write test/fixtures/transcripts/cli-<pinned CLI>.jsonl: the pinned CLI's synthetic transcript, against the fake.
	pnpm --filter conductor exec vitest run -c vitest.fixture.config.ts
