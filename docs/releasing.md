# CI, dependency updates and releases

## What runs, and when

Everything in `.github/workflows/ci.yml` runs inside the repo's flake
(`nix develop -c make ...`), so a red job reproduces locally with the same
`make` target.

| Job | What it proves | Runs on |
|---|---|---|
| `check` (lint, test, hygiene) | actionlint, `pnpm install --frozen-lockfile`, `go mod verify`, tool versions, hygiene (no binaries, keys or secrets; gitleaks over all history), toolchain and SDK/CLI pin agreement, chart copies of `agents/`, lint, unit tests, chart render tests, govulncheck | every push, PR, weekly |
| `gateway-spike` | Spike G: the pinned agentgateway still routes, authenticates and meters as `docs/spikes/phase-1.md` §G recorded (`make gateway-spike`) | every push, PR, weekly |
| `sdk-spike` | Spike S: the pinned Agent SDK and CLI still behave as §S recorded, against fakeanthropic (`make sdk-spike`) | every push, PR, weekly |
| `image` | the core, conductor and smokescreen images build for amd64 and arm64, and pass `make image-check` (pushes nothing; read-only token) | every push, PR, weekly |
| `e2e` | the kind suite (`make e2e`, `docs/e2e.md`) | every push, PR, weekly |
| `ci-ok` | every job above succeeded | always (the required check) |
| `publish` | pushes the three images, with SBOM, provenance and attestations, to ghcr.io, each primary tag once | pushes to main and `v*` tags only, after `ci-ok`, environment `release` |
| `release` | the chart (all three images pinned by publish's digests), the GitHub release, the Helm index on `gh-pages` | `v*` tags only, after `publish`, environment `release` |

**Publish and release are never in `ci-ok`'s `needs`:** a PR's required
check never waits on, or depends on, a push. They are the only jobs that hold
`packages: write`, `id-token: write` (keyless signing of the attestation),
`attestations: write` or `contents: write`; every other job reads.

`renovate-config.yml` validates `renovate.json` whenever it changes. The weekly
run (Mondays 06:17 UTC, on main) catches what changes without a commit of ours:
a new vulnerability report, a pinned digest that disappeared, a runner image
that moved. It publishes nothing (`publish` runs only on a push).

## The main ruleset and the `release` environment

`main` should have one repository ruleset: the status check **`ci-ok`** is
required, no force pushes, no deletion. Repository admins bypass it, so a
maintainer can push straight to main (that push gets the same CI run).

The **`release`** environment holds the two writing jobs. Its deployment
policy admits only the branch `main` and tags matching `v*`, so a job on any
other ref that names it is refused before it starts, whatever the workflow
file on that ref says. It has no secrets: the jobs use the run's own
`GITHUB_TOKEN`, with the permissions above.

## Renovate

Renovate reads `renovate.json`.

- **Merges itself:** every non-major update once `ci-ok` passes (GitHub does
  the merge), and every vulnerability fix at once. Go modules, npm packages,
  actions and images wait 3 days after a release; npm versions are pinned
  exactly.
- **Waits for a human:** major updates (label `major`); the weekly groups
  `assistant-ui` and `agentgateway`; and `agent-sdk` (the Agent SDK and the
  Claude Code CLI, Mondays before 06:00, label `eval-gate`), which goes through
  the eval gate below. `hack/check-versions.sh` requires SDK `0.3.N` and CLI
  `2.1.N` with the same N.
- **Never proposed:** a new Go or Node minor (flake, `go.mod` and Dockerfile
  move together, by hand), our own `ghcr.io/christopherjmiller/luma-*` images,
  kind node images.

## Images

Three images, amd64 and arm64, from the one `Dockerfile`. Every builder stage
runs on the build platform and cross-compiles, so the arm64 build needs no
QEMU.

| Image | Target | What |
|---|---|---|
| `ghcr.io/christopherjmiller/luma-core` | `core` | Core (`/luma-core`) and the PWA it serves, on distroless; also runs `luma-core usage-reconcile` and `luma-core maintenance`; Apache-2.0 |
| `ghcr.io/christopherjmiller/luma-conductor` | `conductor` | the conductor and the evals runner (Node on distroless), with the pinned Claude Agent SDK and Claude Code CLI. Those two are Anthropic's, under its Commercial Terms, not Apache-2.0: the image's `org.opencontainers.image.licenses` says `Apache-2.0 AND LicenseRef-Anthropic-Commercial-Terms`. The CLI is installed and run as published, unmodified |
| `ghcr.io/christopherjmiller/luma-smokescreen` | `smokescreen` | stripe/smokescreen, built from source at the version `hack/smokescreen/go.mod` pins, on distroless: the egress proxy for WebFetch; MIT |

The gateway runs the upstream `ghcr.io/agentgateway/agentgateway` image,
pinned by tag and digest in the chart; Luma publishes no copy of it.

| Event | Tags (all three images) |
|---|---|
| push to main | `sha-<7>`, `main` |
| tag `v1.2.3` (or `v1.2.3-rc.1`) | `1.2.3`, `1.2` (`1.2.3-rc.1` alone: a pre-release moves no `1.2`) |

Only `publish` can push, and only on those two events: PR runs (Renovate's
included) build with a read-only token. Each primary tag (`sha-<7>` on main,
`1.2.3` on a tag) is written once per image: a re-run of the job finds it and
reuses its digest instead of pushing another build under the same name (`main`
and `1.2` move). Core's binary is stamped with the version (`main` or the tag),
the commit and the commit time, never the build time
(`make -s ldflags VERSION=…`).

Deploy by tag **and** digest (`…:sha-abc1234@sha256:…`): the job summary of
each publishing run prints all three pins. Each pushed image carries an SBOM,
a BuildKit provenance record (`mode=max`) and a signed GitHub
build-provenance attestation:

```sh
for image in luma-core luma-conductor luma-smokescreen; do
  gh attestation verify "oci://ghcr.io/christopherjmiller/${image}@sha256:<digest>" \
    --repo ChristopherJMiller/luma
done
```

## Cutting a release

1. On main, with `ci-ok` green:
   `git tag -a v0.1.0-rc.1 -m "Luma 0.1.0-rc.1" && git push origin v0.1.0-rc.1`.
   A `-rc.N` (any `-` suffix) makes a pre-release.
2. CI runs the whole suite on the tag. `publish` pushes the three images
   `0.1.0-rc.1`. `release` then writes their digests into the chart's
   `values.yaml` (`core.image.digest`, `conductor.image.digest`,
   `egress.web.image.digest`), packages it with version and appVersion
   `0.1.0-rc.1`, and fails unless the packaged chart runs exactly the three
   pins, everywhere it names a Luma image: `hack/check-release-images.sh`
   renders it with the required values and again with the evals CronJobs,
   the gate Job and the usage reconcile on. Then it creates the GitHub
   release with the chart attached and generated notes, and adds the chart
   to the Helm index on `gh-pages`.
3. Install from the repository:

   ```sh
   helm repo add luma https://christopherjmiller.github.io/luma
   helm search repo luma --devel     # pre-releases are hidden without --devel
   helm install luma luma/luma --version 0.1.0-rc.1 -n luma-system -f values.yaml
   ```

The chart's default image tags are its appVersion and its digests are the
ones published for that tag, so a released chart always runs exactly the
images built from the same tag, even if the tag were pushed again.
`Chart.yaml` in git keeps a placeholder version; the tag sets the real one.

The Helm index is served by GitHub Pages from the `gh-pages` branch (root),
and the chart archives themselves are release assets. The branch holds only
`index.yaml`; `release` merges each new entry into it.

## The eval gate (`agent-sdk` bumps)

A new Agent SDK and CLI can change what the model sees, how the CLI resumes
and what it costs, and no offline test covers all of it. So an `agent-sdk`
PR is never merged by Renovate, and a site moves to it only through the gate:

1. **Merge on green `ci-ok`.** The spikes and e2e have run the new SDK and CLI
   against fakeanthropic; read the PR's `sdk-spike` result first, which
   fails when a recorded behaviour changed.
2. **Tag `vX.Y.Z-rc.N`** from that commit (above). CI publishes the images
   and the rc chart.
3. **The site runs the rc's gate Job** (luma-homeops, `docs/luma.md`,
   "Upgrading Luma"):

   ```sh
   helm template luma luma/luma --version X.Y.Z-rc.N -n luma-system \
     -f <the site's values> \
     --set evals.gateJob.render=true --show-only templates/evals-gate-job.yaml \
     | kubectl apply -f -
   ```

   Job `luma-evals-gate` runs the `gate` suite with the **rc's** conductor
   image (the evals runner) and the **rc's** gateway, a native sidecar that
   carries only the `ci` route, its key and its bearer, against the site's
   live Core. It reports the run to Core (`luma_eval_last_run_success`
   `{suite="gate"}`) and cleans itself up 10 minutes after it ends.
4. **Bump the site's `targetRevision` only when it passes.** If it fails,
   leave the PR (or the rc) where it is and record why; the site keeps
   running the previous release.
