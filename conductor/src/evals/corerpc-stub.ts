import type { MemoryResult } from '@luma/protocol'
import type { CoreRpc } from '../mcp/server'

/** Core's forget needs this much text (Task 13's forget_too_short). */
const FORGET_MIN = 3

/**
 * The evals' memory rpc: Core's remember and forget, applied to one
 * in-memory profile, so a golden task's `remembered_matches` can be checked
 * without a database. As in Core (P9), a write from an untrusted turn is
 * held (`pending`) and changes nothing.
 */
export class InProcessCoreRpc implements CoreRpc {
  private facts: string[] = []
  private writes = 0
  readonly calls: { method: 'memory.remember' | 'memory.forget'; untrusted: boolean }[] = []

  async memory(_sessionId: string, _turnId: string, method: 'memory.remember' | 'memory.forget', params: { text: string; untrusted: boolean }): Promise<MemoryResult> {
    this.calls.push({ method, untrusted: params.untrusted })
    const writeId = `mw_eval_${++this.writes}`
    if (method === 'memory.forget' && params.text.trim().length < FORGET_MIN) return { status: 'rejected', code: 'forget_too_short' }
    if (params.untrusted) return { status: 'pending', write_id: writeId }
    if (method === 'memory.remember') {
      this.facts.push(params.text)
      return { status: 'applied', write_id: writeId, removed: 0 }
    }
    const needle = params.text.trim().toLowerCase()
    const before = this.facts.length
    this.facts = this.facts.filter((f) => !f.toLowerCase().includes(needle))
    return { status: 'applied', write_id: writeId, removed: before - this.facts.length }
  }

  /** The profile as saved facts, one per line. */
  profile(): string {
    return this.facts.join('\n')
  }

  /** A fresh, empty profile (one per golden task). */
  reset(): void {
    this.facts = []
    this.calls.length = 0
  }
}
