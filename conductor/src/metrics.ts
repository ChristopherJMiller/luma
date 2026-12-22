import { Counter, Gauge, Registry } from '@prometheus-io/client'

/**
 * Every C7 conductor metric (S3), created before Tasks 18, 19b and 19c use
 * them. No label is a session id; Task 19c's audit maps any value outside a
 * fixed set to `other`.
 */
export interface Metrics {
  hosts: Gauge<'state'>
  cliRssBytes: Gauge
  cliSpawns: Counter<'reason'>
  mirrorErrors: Counter
  webSearchDenied: Counter<'scope'>
  webfetchDenied: Counter<'reason'>
  subagentDenied: Counter
  cliStderrBytes: Counter
  thinkingDropped: Counter
  registry: Registry
}

/** A fresh Registry per call (tests make their own). */
export function createMetrics(): Metrics {
  const registry = new Registry()
  const registers = [registry]
  const m: Metrics = {
    hosts: new Gauge({ name: 'luma_conductor_hosts', help: 'Conversation hosts, by state.', labelNames: ['state'], registers }),
    cliRssBytes: new Gauge({ name: 'luma_conductor_cli_rss_bytes', help: 'Resident memory of the CLI processes, summed.', registers }),
    cliSpawns: new Counter({ name: 'luma_conductor_cli_spawns_total', help: 'CLI processes started, by reason.', labelNames: ['reason'], registers }),
    mirrorErrors: new Counter({ name: 'luma_conductor_mirror_errors_total', help: 'Session store writes that failed.', registers }),
    webSearchDenied: new Counter({
      name: 'luma_conductor_web_search_denied_total',
      help: 'WebSearch calls refused by a per-turn or per-session cap.',
      labelNames: ['scope'],
      registers,
    }),
    webfetchDenied: new Counter({ name: 'luma_conductor_webfetch_denied_total', help: 'WebFetch calls refused, by reason.', labelNames: ['reason'], registers }),
    subagentDenied: new Counter({ name: 'luma_conductor_subagent_denied_total', help: 'Subagent launches refused.', registers }),
    cliStderrBytes: new Counter({ name: 'luma_conductor_cli_stderr_bytes_total', help: 'Bytes the CLIs wrote to stderr (counted, never forwarded).', registers }),
    thinkingDropped: new Counter({ name: 'luma_conductor_thinking_dropped_total', help: 'Thinking blocks the API dropped (input_transformations).', registers }),
    registry,
  }
  // The fixed label sets start at zero, so their series exist from the first scrape.
  for (const state of ['starting', 'ready', 'running'] as const) m.hosts.set({ state }, 0)
  for (const reason of ['start', 'resume', 'fork'] as const) m.cliSpawns.inc({ reason }, 0)
  for (const scope of ['turn', 'session'] as const) m.webSearchDenied.inc({ scope }, 0)
  return m
}
