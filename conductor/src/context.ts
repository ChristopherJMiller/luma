import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { CONTEXT_DELIVERY } from './spike-results'

/** A user message content block, as query() takes it. */
export type ContentBlockParam = Exclude<SDKUserMessage['message']['content'], string>[number]

/**
 * The CONTEXT_DELIVERY === 'first-user-turn' fallback (S13, Spike S5): an SDK
 * SessionStart callback never runs for startup, resume or fork, so the
 * conductor puts the profile snapshot (already fenced by Core) in front of a
 * fresh session's first turn, and again in front of the first turn after
 * each compaction, which summarized the earlier one away. A resumed or
 * forked session's transcript already holds it. In session-start mode the
 * hook delivers it (Task 18) and this never prepends.
 */
export class ContextInjector {
  private due: boolean

  constructor(private readonly o: { delivery: typeof CONTEXT_DELIVERY; profileContext: string; fresh: boolean }) {
    this.due = o.fresh
  }

  apply(content: ContentBlockParam[]): ContentBlockParam[] {
    if (this.o.delivery !== 'first-user-turn' || this.o.profileContext === '' || !this.due) return content
    this.due = false
    return [{ type: 'text', text: this.o.profileContext }, ...content]
  }

  onCompactBoundary(): void {
    this.due = true
  }
}
