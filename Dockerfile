# Luma's images (Task 25). Targets: core (the default, last), conductor,
# smokescreen, and fakeanthropic (e2e only, never published). Build them with
# `nix develop -c make images` (and `make image-fakeanthropic`); the Makefile
# passes the version stamp as LDFLAGS.
#
# Every FROM is pinned by tag and digest (hard rule 4), and the golang: and
# node: tags carry the flake's minors (make check-versions). Every builder
# runs on the build platform and cross-compiles; the final stages only copy,
# so an arm64 image needs no emulation.

# ---- Go: Core, fakeanthropic and smokescreen, CGO off, for the target ----
FROM --platform=$BUILDPLATFORM golang:1.26.12-trixie@sha256:b2c8c53becd3d01a624909c470eb30447fd04bbdd6785b24dfc6ec9842f73045 AS go-toolchain
ARG TARGETOS
ARG TARGETARCH
ENV CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH GOFLAGS=-trimpath

# stripe/smokescreen has no official image (Global Constraints). It builds as
# the tool of hack/smokescreen, whose go.mod raises golang.org/x/net past
# GO-2026-7051 and GO-2026-5026 (smokescreen v0.1.0's own go.mod has v0.56.0).
FROM go-toolchain AS smokescreen-bin
WORKDIR /src/hack/smokescreen
COPY hack/smokescreen/go.mod hack/smokescreen/go.sum ./
RUN go mod download && go mod verify \
	&& go build -ldflags '-s -w' -o /out/smokescreen github.com/stripe/smokescreen

FROM go-toolchain AS go
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify

FROM go AS core-bin
COPY core/ core/
ARG LDFLAGS="-s -w"
RUN go build -ldflags "$LDFLAGS" -o /out/luma-core ./core/cmd/luma-core

FROM go AS fakeanthropic-bin
COPY test/fakeanthropic/ test/fakeanthropic/
RUN go build -ldflags '-s -w' -o /out/fakeanthropic ./test/fakeanthropic/cmd/fakeanthropic

# ---- Node: pnpm, the workspace's dependencies, the PWA and the conductor ----
FROM --platform=$BUILDPLATFORM node:24.22.3-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4 AS node
COPY hack/npm-fetch.sh /usr/local/bin/npm-fetch
# pnpm at package.json's packageManager version (make check-versions), held
# to its registry integrity. Renovate cannot move these two: when the flake's
# pnpm moves, set both by hand (`npm view pnpm@<version> dist.integrity`).
ARG PNPM_VERSION=10.34.7
ARG PNPM_INTEGRITY=sha512-upirxYVTmTM3W1lx9LxtbHOhtLftxKh559EC/lQj0eAjCdZ8YKEfBJVQk6luUhrZw7E4zdZUylvlY/N4s65IvQ==
RUN npm-fetch "pnpm@$PNPM_VERSION" "$PNPM_INTEGRITY" /opt/pnpm \
	&& printf '#!/bin/sh\nexec node /opt/pnpm/bin/pnpm.cjs "$@"\n' >/usr/local/bin/pnpm \
	&& chmod 0755 /usr/local/bin/pnpm
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/protocol/package.json packages/protocol/
COPY conductor/package.json conductor/
COPY web/package.json web/
RUN pnpm install --frozen-lockfile

FROM node AS web-build
COPY packages/protocol/ packages/protocol/
COPY web/ web/
RUN pnpm --filter web build

# dist/main.js and dist/evals/main.js (rolldown.config.ts), then /src/deploy:
# package.json, dist and the production dependencies, without optional ones,
# so neither the SDK's nor claude-code's native CLI rides along. (A deploy
# target outside the workspace gets its virtual store path wrong in pnpm
# 10.34.7.)
FROM node AS conductor-build
COPY packages/protocol/ packages/protocol/
COPY protocol/fixtures/binding-error.txt protocol/fixtures/
COPY conductor/ conductor/
RUN pnpm --filter conductor build \
	&& pnpm --filter conductor deploy --legacy --prod --no-optional /src/deploy

# ---- The CLI: claude-code's linux platform package for the target ----
# Its version is the direct @anthropic-ai/claude-code pin (the single CLI
# source, S19), and its integrity is the lockfile's.
FROM --platform=$BUILDPLATFORM node:24.22.3-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4 AS cli
ARG TARGETARCH
COPY hack/npm-fetch.sh /usr/local/bin/npm-fetch
COPY conductor/package.json pnpm-lock.yaml /src/
RUN set -eu; \
	case "$TARGETARCH" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) echo "no claude-code package for $TARGETARCH" >&2; exit 1 ;; esac; \
	version=$(node -p 'require("/src/package.json").dependencies["@anthropic-ai/claude-code"]'); \
	pkg="@anthropic-ai/claude-code-linux-$arch@$version"; \
	integrity=$(awk -v key="  '$pkg':" '$0 == key { getline; if (match($0, /sha512-[A-Za-z0-9+\/]+=*/)) print substr($0, RSTART, RLENGTH); exit }' /src/pnpm-lock.yaml); \
	if [ -z "$integrity" ]; then echo "pnpm-lock.yaml does not lock $pkg" >&2; exit 1; fi; \
	npm-fetch "$pkg" "$integrity" /out/claude-cli; \
	chmod 0755 /out/claude-cli/claude

# The node binary for the target, the flake's version: distroless nodejs24
# tracks the newest 24.x, which is not the one the tests run on.
FROM node:24.22.3-trixie-slim@sha256:4d00acb4bcc42c454c4eb801526f7ad7f772ea3bd4fd168c5cc2e384abcbb9d4 AS node-runtime

# ---- Final images ----
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5 AS smokescreen
COPY --from=smokescreen-bin /out/smokescreen /smokescreen
USER 65532:65532
ENTRYPOINT ["/smokescreen"]

# e2e only; never published.
FROM gcr.io/distroless/static-debian13:latest@sha256:4c2cd1dee442c9a99924a378c7c126fac8fef14771579ef567c3f2bdd7a5122a AS fakeanthropic
COPY --from=fakeanthropic-bin /out/fakeanthropic /fakeanthropic
ENTRYPOINT ["/fakeanthropic"]

# glibc, libstdc++ and the flake's node: what distroless nodejs24 is, at the
# version the tests run.
FROM gcr.io/distroless/cc-debian13:nonroot@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd AS conductor
COPY --from=node-runtime /usr/local/bin/node /nodejs/bin/node
COPY --from=conductor-build /src/deploy/ /app/
WORKDIR /app
ENV LUMA_CLI_PATH=/opt/claude-cli/claude
USER 65532:65532
ENTRYPOINT ["/nodejs/bin/node"]
CMD ["/app/dist/main.js"]
# The CLI last, in a layer of its own (S35): a CLI bump changes only this
# layer. Nothing may follow it.
COPY --from=cli /out/claude-cli/ /opt/claude-cli/

FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5 AS core
COPY --from=core-bin /out/luma-core /luma-core
COPY --from=web-build /src/web/dist/ /usr/share/luma/web/
USER 65532:65532
ENTRYPOINT ["/luma-core"]
CMD ["serve"]
