import type { Tier } from '@luma/protocol'
import { readPrefs, writePrefs } from '@/app/prefs'

/** The tiers the new-chat menu offers. Not `deep`: escalation in the PWA is deep-think (P28). */
export const OFFERED_TIERS = ['fast', 'smart'] as const satisfies readonly Tier[]
export type NewChatTier = (typeof OFFERED_TIERS)[number]
/** The luma agent's first tier, until the person picks one. */
const DEFAULT_TIER: NewChatTier = 'fast'

export interface NewChatParams {
  readonly tier: NewChatTier
  readonly incognito: boolean
}

export interface NewChatParamsStore {
  get(): NewChatParams
  /** A tier the PWA does not offer is ignored. */
  set(p: Partial<NewChatParams>): void
  subscribe(f: () => void): () => void
}

/**
 * The choices for the next new chat. The tier persists in `luma.ui`;
 * incognito lives in memory only, and the thread list resets it once a chat
 * is created.
 */
export function createNewChatParams(): NewChatParamsStore {
  let state: NewChatParams = { tier: readPrefs().tier ?? DEFAULT_TIER, incognito: false }
  const subs = new Set<() => void>()
  return {
    get: () => state,
    set(p) {
      const tier = p.tier !== undefined && (OFFERED_TIERS as readonly string[]).includes(p.tier) ? p.tier : state.tier
      const next = { tier, incognito: p.incognito ?? state.incognito }
      if (next.tier === state.tier && next.incognito === state.incognito) return
      if (next.tier !== state.tier) writePrefs({ tier: next.tier })
      state = next
      for (const f of subs) f()
    },
    subscribe(f) {
      subs.add(f)
      return () => void subs.delete(f)
    },
  }
}

export const newChatParams = createNewChatParams()
