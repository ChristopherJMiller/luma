import type { EvalResult, EvalRun } from '@luma/protocol'
import { round } from './golden'

export interface RunInfo {
  suite: string
  sdkVersion: string
  cliVersion: string
  /** LUMA_IMAGE (S6). */
  image: string
  startedAt: Date
  finishedAt: Date
}

/** C10's eval-run body: the counts and cost of every result. */
export function buildRun(info: RunInfo, results: readonly EvalResult[]): EvalRun {
  const passed = results.filter((r) => r.passed).length
  return {
    suite: info.suite,
    sdk_version: info.sdkVersion,
    cli_version: info.cliVersion,
    image: info.image,
    started_at: info.startedAt.toISOString(),
    finished_at: info.finishedAt.toISOString(),
    passed,
    failed: results.length - passed,
    cost_usd: round(results.reduce((s, r) => s + r.cost_usd, 0)),
    results: results.map((r) => ({ ...r, failures: [...r.failures] })),
  }
}

/** The process's exit code: non-zero on any failed result, or on none at all. */
export function exitCode(run: EvalRun): number {
  return run.failed > 0 || run.passed === 0 ? 1 : 0
}
