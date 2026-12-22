import { describe, expect, it } from 'vitest'
import { createMetrics } from '../src/metrics'

// C7's conductor metrics, typed from the plan: name, type and label names.
const C7: Record<string, { type: 'counter' | 'gauge'; labels: string[] }> = {
  luma_conductor_hosts: { type: 'gauge', labels: ['state'] },
  luma_conductor_cli_rss_bytes: { type: 'gauge', labels: [] },
  luma_conductor_cli_spawns_total: { type: 'counter', labels: ['reason'] },
  luma_conductor_mirror_errors_total: { type: 'counter', labels: [] },
  luma_conductor_web_search_denied_total: { type: 'counter', labels: ['scope'] },
  luma_conductor_webfetch_denied_total: { type: 'counter', labels: ['reason'] },
  luma_conductor_subagent_denied_total: { type: 'counter', labels: [] },
  luma_conductor_cli_stderr_bytes_total: { type: 'counter', labels: [] },
  luma_conductor_thinking_dropped_total: { type: 'counter', labels: [] },
}

describe('createMetrics', () => {
  it('every C7 conductor metric is registered', async () => {
    const m = createMetrics()
    const got: typeof C7 = {}
    for (const metric of await m.registry.getMetricsAsJSON()) {
      // labelNames is the metric's configuration, which the client keeps on
      // the object but does not type.
      const single = m.registry.getSingleMetric(metric.name) as unknown as { labelNames?: readonly string[] }
      got[metric.name] = { type: metric.type as 'counter' | 'gauge', labels: [...(single.labelNames ?? [])] }
    }
    expect(got).toEqual(C7)
  })

  it('each fixed label set starts at zero, so a rate has a series from the first scrape', async () => {
    const m = createMetrics()
    const series = (await m.registry.getMetricsAsJSON()).flatMap((metric) =>
      metric.values.map((v) => `${metric.name}{${Object.entries(v.labels).map(([k, x]) => `${k}=${String(x)}`).join(',')}} ${v.value}`),
    )
    expect(series.sort()).toEqual(
      [
        'luma_conductor_cli_rss_bytes{} 0',
        'luma_conductor_cli_spawns_total{reason=fork} 0',
        'luma_conductor_cli_spawns_total{reason=resume} 0',
        'luma_conductor_cli_spawns_total{reason=start} 0',
        'luma_conductor_cli_stderr_bytes_total{} 0',
        'luma_conductor_hosts{state=ready} 0',
        'luma_conductor_hosts{state=running} 0',
        'luma_conductor_hosts{state=starting} 0',
        'luma_conductor_mirror_errors_total{} 0',
        'luma_conductor_subagent_denied_total{} 0',
        'luma_conductor_thinking_dropped_total{} 0',
        'luma_conductor_web_search_denied_total{scope=session} 0',
        'luma_conductor_web_search_denied_total{scope=turn} 0',
      ].sort(),
    )
  })

  it('no metric has a session label (S3)', async () => {
    const m = createMetrics()
    // Every label set the conductor can make, so the walk sees values as well as names.
    m.hosts.inc({ state: 'running' })
    m.cliSpawns.inc({ reason: 'fork' })
    m.webSearchDenied.inc({ scope: 'turn' })
    m.webfetchDenied.inc({ reason: 'scheme' })
    const labels = new Set<string>()
    for (const metric of await m.registry.getMetricsAsJSON()) {
      const single = m.registry.getSingleMetric(metric.name) as unknown as { labelNames?: readonly string[] }
      for (const l of single.labelNames ?? []) labels.add(l)
      for (const v of metric.values) for (const l of Object.keys(v.labels)) labels.add(l)
    }
    expect([...labels].sort()).toEqual(['reason', 'scope', 'state'])
    expect(labels.has('session')).toBe(false)
    expect(labels.has('session_id')).toBe(false)
  })

  it('a fresh registry per call', async () => {
    const a = createMetrics()
    const b = createMetrics()
    a.mirrorErrors.inc()
    expect(a.registry).not.toBe(b.registry)
    expect((await b.registry.getSingleMetricAsString('luma_conductor_mirror_errors_total')).trim().split('\n').at(-1)).toBe(
      'luma_conductor_mirror_errors_total 0',
    )
  })
})
