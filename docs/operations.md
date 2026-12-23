# Operating Luma

For whoever runs an install of the chart. The examples use the namespace
`luma-system` and the release name `luma`; the objects are named
`luma-<component>`. A site's own runbook (for this author's home cluster,
luma-homeops `docs/luma.md`) adds its alerts, backups and upgrade steps.

## Maintenance mode

Maintenance mode is Core's. While it is on, Core:

- refuses new sessions and turns with `maintenance` (HTTP 503);
- waits for running turns to finish, up to the drain timeout, then
  interrupts the rest; and
- tells the conductor to close every CLI.

The state survives a Core restart (`settings.maintenance` in Postgres). It is
switched only through Core's loopback admin listener (`127.0.0.1:8082`),
from inside the pod. The image is distroless, so give the binary's full path:

```sh
kubectl -n luma-system exec deploy/luma-core -- /luma-core maintenance on --reason "postgres upgrade"
kubectl -n luma-system exec deploy/luma-core -- /luma-core maintenance on --drain-timeout=30s
kubectl -n luma-system exec deploy/luma-core -- /luma-core maintenance status
kubectl -n luma-system exec deploy/luma-core -- /luma-core maintenance off
```

- **`on`** returns after the drain. The default drain timeout is 120 s.
  Interrupted turns then get 10 s to report their spend before their CLIs
  close. Each one ends as `maintenance`, and the person sees "Luma is down
  for maintenance. Try again later."
- **`status`** prints `enabled=<bool> running_turns=<n> open_hosts=<n>`.
- **`off`** accepts turns again. CLIs reopen when a conversation is next
  used, and resume from the store.

`luma_maintenance_enabled` is 1 while it is on. A site should alert when it
has been left on for hours.

## Turning Luma down: `shed` and `enabled`

Two chart values, for a cluster that needs the room or an install that should
be gone:

| Value | Effect |
|---|---|
| `shed: true` | Every Deployment scales to 0 (Core, the conductor, the gateway, smokescreen) and every CronJob (evals, reconcile) is suspended. The objects stay; nothing runs. Set it back to `false` to serve again. |
| `enabled: false` | The chart renders no objects at all (P26). A GitOps controller with pruning deletes every Luma object. Postgres is not the chart's, so the conversations, memory and ledger stay where they are. |

Turn maintenance on before either, so running turns end cleanly rather than
with `conductor_restarted`. Never shed during an upgrade or a drain.

## Metrics

Every component serves Prometheus metrics. With `serviceMonitor.enabled`, the
chart creates a ServiceMonitor for each.

| Service | Port | What |
|---|---|---|
| `luma-core-internal` | 9090 (`metrics`) | Core: turns, tokens, cost, budget, maintenance, memory writes, reconcile drift, evals, the conductor link |
| `luma-conductor` | 9091 (`metrics`) | CLI hosts, spawns (`reason`), RSS, denials (web search, WebFetch, subagents), dropped thinking |
| `luma-gateway` | 15020 | agentgateway's request, token and duration metrics, labelled `person`, `agent`, `tier`, `source`, `request_class` (each from a fixed set, otherwise `other`) |
| `luma-egress-web` | 9810 | smokescreen's ACL decisions (`acl_allow`, `acl_deny`, `acl_report`). These carry no host label: the host is in its log line |

The ones to watch:

| Metric | Meaning |
|---|---|
| `luma_budget_spent_usd`, `luma_budget_cap_usd` | The month's spend against `core.budget.monthlyUsd`. All ledgered spend counts, interactive and ci alike. It warns at `warnRatio` (0.8) and refuses at the cap. |
| `luma_conductor_connected` | 1 while the conductor's link to Core is up. |
| `luma_turns_total{outcome}`, `luma_turn_duration_seconds` | Turn outcomes and latency, by agent and tier. |
| `luma_main_request_tokens_total{type,slo}` | Main-loop prompt tokens by `type` (`input`, uncached; `cache_read`; `cache_creation`); the three sum to the whole prompt. The cache SLO is the share of `cache_read` among turns with `slo="included"`. |
| `luma_thinking_binding_errors_total`, `luma_conductor_thinking_dropped_total` | Preserved-thinking failures. Each one costs a turn's reasoning. |
| `luma_usage_reconcile_drift_usd`, `luma_usage_reconcile_drift_ratio`, `luma_usage_reconcile_last_success_timestamp_seconds` | The ledger against Anthropic's own figure, per target (below). |
| `luma_eval_last_run_success{suite}`, `luma_eval_last_run_timestamp_seconds{suite}`, `luma_eval_cost_usd_total` | Eval results, as the runs report them to Core. |
| `luma_unbound_model_requests_total`, `luma_usage_anomalies_total`, `luma_cost_basis_unexpected_total` | Each should stay at 0. Any increase is something the ledger did not expect. |
| `luma_maintenance_enabled` | 1 while maintenance mode is on. |

No metric has a session id, a message or a host as a label.

## Error codes

Each failure reaches the PWA as a code, and the PWA shows that code's fixed
copy. The full table, with the exact copy, is C3 in
`docs/plans/phase-1-lean-chat.md`. The ones an operator causes or sees:

| Code | When |
|---|---|
| `maintenance` | maintenance mode is on (503), or turned on under a running turn |
| `conductor_restarted` | the conductor restarted or lost its link mid-turn, or Core started and found a turn still running. The conversation is safe; the person sends the message again |
| `budget_exhausted` | the month's ledger reached `core.budget.monthlyUsd`, or Anthropic refused for spend. The budget month is the UTC calendar month; the copy shows the reset date in `core.timezone` |
| `capacity` | the conductor already runs its cap of CLIs (4) |
| `rate_limited`, `overloaded` | Anthropic answered 429 or 529 |
| `upstream_error` | any other upstream failure |
| `not_invited` | a sign-in from an account that is not on the invite list |

## What is logged

Core and the conductor log metadata only (hard rule 7):

- ids (session, turn, person), tool names, durations, statuses and decisions;
- never message content, memory content, attachment content or tool arguments;
- WebFetch as its host only;
- the CLI's stderr is counted (`luma_conductor_cli_stderr_bytes_total`),
  never forwarded.

Core logs slog text (`INFO sessions: startup sweep running=0 unsettled=0`).
The conductor logs JSON lines.

Smokescreen logs one `CANONICAL-PROXY-DECISION` JSON line per connection, with
the requested host and whether it was allowed. That is the place to see which
host a WebFetch reached. agentgateway's own request log is upstream's
default; Luma has not audited it, so check what it holds before shipping it
anywhere else.

The e2e suite checks the content rule (`TestNoContentInLogs`): no marker from
a conversation appears in any Luma pod's log.

## Keys and rotation

### The internal gateway tokens

Secret `luma-internal` (`internalSecretName`) holds two bearers. Each is the
gateway's credential for one route, and each pod gets only the key it needs:

| Key | Who has it |
|---|---|
| `GATEWAY_TOKEN_INTERACTIVE` | the gateway (route `/interactive`) and the conductor |
| `GATEWAY_TOKEN_CI` | the gateway (route `/ci`) and the evals Jobs |

The gateway pod's init container (`luma-core gateway-token-check`) keeps it
from starting unless both are set and differ. To rotate them:

1. `maintenance on` (above).
2. Replace both values in the Secret, keeping them different. For a site
   using sealed secrets, that means a new SealedSecret through git.
3. Restart the gateway and the conductor: `kubectl -n luma-system rollout
   restart deploy/luma-gateway deploy/luma-conductor`. They read the tokens
   at start. The evals Jobs read them when each Job starts, so the next run
   uses the new ones.
4. `maintenance off`.

Core has no static credential to rotate. The conductor, the evals and the
reconcile reach Core's internal API with projected ServiceAccount tokens
(audience `luma-core-internal`, checked by TokenReview), and the kubelet
rotates those.

### The Anthropic keys

Secret `luma-anthropic` (`gateway.anthropicSecretName`) holds
`ANTHROPIC_KEY_INTERACTIVE` and `ANTHROPIC_KEY_CI`, mounted as files only in
the gateway (and in the gate Job's gateway sidecar). An install with one key
puts the same key in both. To rotate:
create the new key in the Console, replace the Secret, restart
`deploy/luma-gateway`, then revoke the old key. A rename also needs
`usageReconcile.keys` updated, because the reconcile matches keys by name.

### The Admin key and the usage reconcile

The usage reconcile (`usageReconcile.enabled`) is CronJob `luma-usage-reconcile`,
the core image running `luma-core usage-reconcile`. Each run reads Anthropic's
cost for one UTC day per gateway key and posts it to Core, which compares it
with its own ledger. It needs an **organization Admin API key**
(`sk-ant-admin01-…`), and workspace keys are refused. An Admin key can manage
the whole organization. So it lives in its own Secret
(`usageReconcile.adminKeySecretName`, key `ANTHROPIC_ADMIN_KEY`), which only
this CronJob mounts. It is read from `LUMA_ANTHROPIC_ADMIN_KEY_FILE` at each
run, and appears in no log, no error and no request to Core. Creating one
takes the Console's org admin role (Settings → Admin keys).

The schedule is `usageReconcile.schedule`, 07:30 by default in
`usageReconcile.timeZone` (`Etc/UTC`). By default it reads the day two days
back, because the API can take up to 24 h to land a day. Run another day by
hand with `--day YYYY-MM-DD`.

`usageReconcile.keys` maps a target to a Console key name (`LUMA_RECONCILE_KEYS`):

- `luma-interactive` and `luma-ci` (the defaults) compare each key with one
  ledger class;
- `luma-all` compares one key with both classes, for an install with one key
  (`{luma-all: <key name>}`).

What it calls, from `docs/spikes/phase-1.md` §R and §R2 (read from
platform.claude.com on 2026-10-22 and 2026-12-22). §R's first design used the
workspace cost report; §R2's per-key Analytics API replaced it, and is what
runs:

- **Headers:** the Admin key as `x-api-key`, plus `anthropic-version:
  2026-10-21`. The cost call also sends `anthropic-beta:
  analytics-usage-cost-2026-08-24`.
- **Keys:** `GET /v1/organizations/api_keys?status=active&limit=1000[&after_id=<last_id>]`
  returns `{data:[{id:"apikey_…", name, status, scope, …}], has_more, last_id}`.
  Names match exactly. A name with no active key, or with two, fails the run.
- **Cost:** `GET /v1/organizations/analytics/cost?starting_at=<day>T00:00:00Z&ending_at=<day+1>T00:00:00Z&time_bucket_width=1d&group_by[]=api_key_id&api_key_ids[]=<id>…&limit=1000[&page=<next_page>]`
  returns rows `{group:{api_key_id}, cost:{amount, currency:"USD"}}`, plus
  `data_refreshed_at`, `has_more` and `next_page`. A key with no cost has no
  row; it counts as $0.
- **Unit:** `amount` is a decimal string in **cents** (post-discount,
  pre-credit), so `"41280.000000"` is $412.80. The run sums each key's rows
  and divides by 100. Any currency but USD fails the run.
- **Freshness:** a day whose `data_refreshed_at` is null, or earlier than the
  day's end, fails the run: it posts no low figure. Figures can still change
  until about 7 days after the month ends, and a re-run replaces the day's
  row.
- **Paging:** a cursor can expire when the data refreshes (HTTP 410). The run
  restarts from the first page, at most twice.
- **Core's side:** `POST /internal/v1/usage-reconciliations`.
  - `drift_usd = ledger_usd − api_usd`.
  - `drift_ratio = drift_usd / max(api_usd, 0.01)`.
  - Core sets `luma_usage_reconcile_drift_*{workspace}` to the newest day
    stored for each target.
  - Core sets `…_last_success_timestamp_seconds` on each accepted post.
  - Core's 503 is retried 5 times (1, 2, 4, 8, 16 s, or a longer
    `Retry-After`). Any other non-2xx fails the run at once.
- **Not available** to organizations with HIPAA readiness (400).

### When the `ci` key runs out

Evals spend on the `ci` route only (`GATEWAY_TOKEN_CI`, `ANTHROPIC_KEY_CI`).
With two keys, each limited in the Console, the `ci` key can run out on its
own:

- every eval run fails;
- `luma_eval_last_run_success{suite="nightly"}` goes to 0, which a site's
  `LumaEvalFailing` alert watches;
- interactive chat is unaffected, until Core's global cap
  (`core.budget.monthlyUsd`) is reached. That cap counts ci spend as well.

With **one key** in both slots, as on a site whose Console sets a limit only
for the whole account, there is nothing separate to run out. When the account
limit is reached, Anthropic refuses chat and evals alike. Chat ends
`budget_exhausted`, and the evals fail. Set Core's cap below the account limit,
so that chat stops at Core's figure first and the difference is left for the
evals.

## Manual phone checklist

Run on a real phone after a release that changes the PWA, the sign-in or the
stream, and before telling the household. Use Android Chrome; e2e covers
everything except the device itself.

1. **Install:** open the site in Chrome, then use Chrome's menu → *Add to
   Home screen* / *Install app*. It opens standalone, with Luma's icon and
   name.
2. **Sign in once.** Expect Dex's consent page the first time: approve it.
3. **Force-stop and reopen:** Android Settings → Apps → Luma → *Force stop*,
   then open it from the home screen. It is still signed in, with the
   conversation list there.
4. **Background mid-answer:** send a message that takes a while, switch away
   while it streams, wait 60 s, and come back. The answer is complete, with
   no duplicated text and no second copy of the message.
5. **Camera attach:** attach a photo taken with the camera from the composer.
   It uploads, and the answer refers to it.
6. **PDF attach:** attach a PDF from the phone's files. The answer refers to
   its content.
7. **Airplane mode:** turn it on (mid-conversation, or while idle), then off.
   The app reconnects without a reload, and the next message goes through.

Record the date, the release and anything that failed.
