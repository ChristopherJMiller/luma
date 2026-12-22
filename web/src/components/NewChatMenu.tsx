import { useAuiState } from '@assistant-ui/react'
import { useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { type NewChatTier, newChatParams, OFFERED_TIERS } from '@/runtime/newChatParams'

const LABEL: Record<NewChatTier, string> = { fast: 'Fast', smart: 'Smart' }
/** Narrower below `sm`, so a 360 px phone fits the attach buttons, this menu and Send on one row. */
const TIGHT = 'px-2 sm:px-3'

/** The new chat's tier (Fast or Smart; never deep) and Incognito. Shown until the chat has a session. */
export function NewChatMenu() {
  const isNew = useAuiState((s) => s.threadListItem.remoteId === undefined && s.thread.messages.length === 0)
  const p = useSyncExternalStore(newChatParams.subscribe, newChatParams.get)
  if (!isNew) return null
  return (
    <div className="flex items-center gap-1">
      <div role="radiogroup" aria-label="Mode" className="flex gap-0.5">
        {OFFERED_TIERS.map((t) => (
          <Button
            key={t}
            type="button"
            size="sm"
            className={TIGHT}
            role="radio"
            aria-checked={p.tier === t}
            variant={p.tier === t ? 'secondary' : 'ghost'}
            onClick={() => newChatParams.set({ tier: t })}
          >
            {LABEL[t]}
          </Button>
        ))}
      </div>
      <Button type="button" size="sm" className={TIGHT} aria-pressed={p.incognito} variant={p.incognito ? 'secondary' : 'ghost'} onClick={() => newChatParams.set({ incognito: !p.incognito })}>
        Incognito
      </Button>
    </div>
  )
}
