import { useAuiState } from '@assistant-ui/react'
import type { MemoryWrite } from '@luma/protocol'
import { BrainIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import type { ToolResult } from '@/runtime/convert'
import { decideWrite, decisionCopy, type MemoryCard as Card, type MemoryOp, memoryCardOf } from '@/runtime/memory'
import { isLumaExtras } from '@/runtime/useLumaThread'
import { CardShell } from './CardShell'

/** A memory card: its copy, and Keep and Discard while its write is pending. */
export function MemoryCardView({ card }: { card: Card }) {
  const [decided, setDecided] = useState<'kept' | 'discarded' | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const decide = async (keep: boolean) => {
    if (card.writeId === null) return
    setBusy(true)
    setProblem(null)
    try {
      await decideWrite(card.writeId, keep)
      setDecided(keep ? 'kept' : 'discarded')
    } catch (e) {
      setProblem(decisionCopy(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <CardShell icon={BrainIcon} running={card.state === 'running'}>
      <p className="break-words">{card.copy}</p>
      {decided !== null ? (
        <p role="status" className="text-muted-foreground">
          {decided === 'kept' ? 'Kept.' : 'Discarded.'}
        </p>
      ) : null}
      {problem !== null ? (
        <p role="alert" className="text-destructive">
          {problem}
        </p>
      ) : null}
      {card.writeId !== null && decided === null ? (
        <div className="flex gap-2">
          <Button type="button" size="sm" disabled={busy} onClick={() => void decide(true)}>
            Keep
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void decide(false)}>
            Discard
          </Button>
        </div>
      ) : null}
    </CardShell>
  )
}

const NONE: Readonly<Record<string, MemoryWrite>> = {}
const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

/** A memory tool part in the thread: its message's session and turn, and the tree's pending writes. */
export function MemoryCard({ op, summary, result }: { op: MemoryOp; summary: string; result: ToolResult | undefined }) {
  const custom = useAuiState((s) => s.message.metadata.custom) as Record<string, unknown>
  const pending = useAuiState((s) => {
    const x = s.thread.extras
    return isLumaExtras(x) && x.tree !== null ? x.tree.pendingWrites : NONE
  })
  const card = useMemo(
    () => memoryCardOf({ op, summary, result, sessionId: str(custom.sessionId), turnId: str(custom.turnId), pending: Object.values(pending) }),
    [op, summary, result, custom, pending],
  )
  return <MemoryCardView card={card} />
}
