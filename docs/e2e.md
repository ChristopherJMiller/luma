# The e2e suite

`nix develop -c make e2e` runs Luma's chart on a one-node kind cluster, with
the images built from this checkout, and drives it the way the PWA does: sign
in, chat over the WebSocket, fork, attach an image, remember. Nothing in it
talks to Anthropic. The model is fakeanthropic, with its thinking-binding
check on, so a request that breaks preserved thinking fails the test just as
it would fail the real API.

CI runs it as the `e2e` job, which `ci-ok` requires.

## What runs

| Piece | Where | Notes |
|---|---|---|
| kind cluster `luma-e2e` | `test/e2e/kind.yaml` | Kubernetes 1.33, node image pinned by digest. NodePorts 30080 (Core) and 30556 (Dex) are published on the host's 127.0.0.1. |
| Postgres 16 | `test/e2e/manifests/postgres.yaml` | TLS on, from a self-signed certificate made by an initContainer. `pg_hba` accepts TLS only. Roles `luma_core` (owns database `luma`) and `luma_conductor`. The data dir is an emptyDir. |
| Dex v2.46.0 | `test/e2e/manifests/dex.yaml` | The `mockCallback` connector (id `mock`) signs in Kilgore Trout (`kilgore@kilgore.trout`) with no form. Issuer `http://dex.e2e.test:30556`. |
| fakeanthropic | `test/e2e/manifests/fakeanthropic.yaml` | The gateway's upstream. Scripts come from `test/e2e/scripts.json`. A `records` sidecar lets the harness copy out every recorded request. |
| Core's NodePort | `test/e2e/manifests/core-nodeport.yaml` | `http://luma.e2e.test:30080`. The chart's own Service stays ClusterIP. |
| The chart | `charts/luma` with `test/e2e/values.yaml` | Images `luma-{core,conductor,smokescreen}:e2e`, loaded into the node. The gateway uses its pinned image. Evals, usage reconcile and NetworkPolicy are off. |

The harness writes what only run time knows (Core's `hostAliases`, which send
`dex.e2e.test` to the node's IP) to `.e2e/values-runtime.yaml`. It also
creates the Secrets a site would create, with obviously fake values
(`e2e-not-a-secret-…`) and fresh random tokens. The test client resolves
every `*.e2e.test` name to 127.0.0.1 and refuses anything else.

## Commands

| Command | What it does |
|---|---|
| `make e2e` | Build the images (`e2e-images`), create a fresh cluster, install, run the suite, then delete the cluster. |
| `LUMA_E2E_REUSE=1 make e2e` | Reuse an existing `luma-e2e` cluster and upgrade the install in place. It restarts the pods that run local images, and restarts the fake so every script starts at its first step. Postgres keeps its data. |
| `LUMA_E2E_KEEP=1 make e2e` | Keep the cluster at the end. |
| `make e2e-up` | Create or reuse the cluster and install, run no tests, keep it. Use it to look around, or for the browser check below. |
| `make e2e-down` | Delete the cluster. |
| `make e2e-images` | Build `luma-{core,conductor,smokescreen,fakeanthropic}:e2e`. Where the docker bridge has no DNS, add `DOCKER_BUILD_FLAGS=--network=host`. |

With the cluster up:

```sh
kubectl --kubeconfig .e2e/kubeconfig -n luma-e2e get pods
```

Pass `.e2e/kubeconfig` explicitly every time. Never merge it into
`~/.kube/config` (CLAUDE.md rule 2).

A failed test, or a setup step that never rolls out, writes the namespace's
objects, events, pod descriptions and logs to `.e2e/diagnostics/`. In CI the
job also runs `kind export logs` and uploads `.e2e/` without the kubeconfig
and caches.

## The tests

| Test | What it proves |
|---|---|
| `TestLoginAndMe` | The OIDC walk through Dex. Over http, the cookies use the dev names `luma_login_dev` and `luma_dev` (S17). `/v1/me` returns the person, the budget and `maintenance: false`. With no cookie the answer is 401. |
| `TestManifestImagesPinned` | Every image in the manifests and `kind.yaml` is pinned by tag and digest (S19). The one exception is the fake's `${FAKEANTHROPIC_IMAGE}`, which the harness fills in. This test has no build tag, so `make test` runs it too. |
| `TestChatStreamsAndReplays` | A turn's frames arrive in C1 order, ending at idle. A reconnect with `since=<mid id>` gets exactly the rest, once. |
| `TestTurnContinuesWithoutClient` | The client leaves mid-turn. The tool turn still completes and is stored. |
| `TestForkEditBranchAfterToolTurn` | After a WebSearch turn, an edit of the next message forks the session there. The fork's first request replays the tool turn's signed thinking, and the fake's binding check accepts it. |
| `TestImageAttachmentDownscaled` | A 3136×2000 PNG reaches the model as a 1568×1000 JPEG. The session is tainted. |
| `TestRememberUpdatesProfileAndNextSessionSnapshot` | A remember in a clean session applies. The next session's first request holds the fenced fact exactly once. |
| `TestRememberHeldAfterWebSearch` | After a WebSearch, a later remember is held as pending and untrusted, and the profile does not change. |
| `TestConductorLinksWithProjectedToken` | The conductor logs `core link up`. A pod with no ServiceAccount token gets 401 with a Bearer challenge on Core's internal port. |

## Scripts

Each test picks its script with a `[[fake:<name>]]` marker in its message, and
every script has its own name. A WebSearch is scripted as a `WebSearch` tool
use whose query carries a second marker. The CLI's nested search request then
gets that script's text as its answer. See `test/fakeanthropic/README.md` for
the step fields.

## The browser check

Task 28a's Stage 1D live check is manual:

1. `make e2e-up`
2. Open `http://luma.e2e.test:30080`. The browser must resolve
   `luma.e2e.test` and `dex.e2e.test` to 127.0.0.1; with Chromium, use
   `--host-resolver-rules="MAP *.e2e.test 127.0.0.1"`.
3. Sign in (Dex's mock connector logs you straight in).
4. Send `Any kites in the park? [[fake:browser]]`. The PWA streams the fake's
   turn and shows the WebSearch tool card.
5. `make e2e-down`

Screenshots belong under `.e2e/`, which is never committed.
