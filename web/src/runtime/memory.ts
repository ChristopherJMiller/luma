import { decodeMemoryWrite, type MemoryWrite } from '@luma/protocol'
import { api, ApiError, CLIENT_COPY } from '@/app/api'
import type { ToolResult } from './convert'

export type MemoryOp = MemoryWrite['op']

/** The memory tools by their tool part's name (C1). */
export const MEMORY_TOOLS: Readonly<Record<string, MemoryOp>> = { mcp__luma__remember: 'remember', mcp__luma__forget: 'forget' }

// Task 18's exact result texts (conductor/src/mcp/server.ts), which a memory tool part keeps as its `result` (S15).
const SAVED = 'Saved.'
const HELD: Record<MemoryOp, string> = {
  remember: 'Saved for review: the person will confirm it in Luma.',
  forget: 'Held for review: the person will confirm the removal in Luma.',
}
const REMOVED = /^Removed: (\d+) item\(s\)\.$/

/**
 * What a memory card shows: its copy, and the pending write its Keep and
 * Discard decide (null when there is nothing to decide).
 * - `running`: the tool has not finished;
 * - `applied`: saved or removed;
 * - `pending`: held for the person, and still pending;
 * - `decided`: held, but no longer pending (decided here or elsewhere);
 * - `other`: anything else (memory off, profile full), shown as it is.
 */
export interface MemoryCard {
  readonly state: 'running' | 'applied' | 'pending' | 'decided' | 'other'
  readonly copy: string
  readonly writeId: string | null
}

export interface MemoryCardInput {
  op: MemoryOp
  /** What the tool was called with: the fact, or the text to forget. */
  summary: string
  result: ToolResult | undefined
  /** The message's session and turn: a held write is matched by them. */
  sessionId: string | undefined
  turnId: string | undefined
  pending: readonly MemoryWrite[]
}

/**
 * The card for a memory tool part (Task 24). A held write's Keep and Discard
 * act on the pending write with the same session, turn, op and text.
 */
export function memoryCardOf(i: MemoryCardInput): MemoryCard {
  const card = (state: MemoryCard['state'], copy: string, writeId: string | null = null): MemoryCard => ({ state, copy, writeId })
  if (i.result === undefined) return card('running', `${i.op === 'remember' ? 'Remembering' : 'Forgetting'}: ${i.summary}`)
  const text = i.result.text ?? ''
  if (i.op === 'remember' && text === SAVED) return card('applied', `Remembered: ${i.summary}`)
  const removed = i.op === 'forget' ? REMOVED.exec(text) : null
  if (removed !== null) return card('applied', `Forgot ${removed[1]} item(s)`)
  if (text === HELD[i.op]) {
    const w = i.pending.find((x) => x.status === 'pending' && x.session_id === i.sessionId && x.turn_id === i.turnId && x.op === i.op && x.text === i.summary)
    return w !== undefined ? card('pending', `Luma wants to ${i.op}: ${i.summary}`, w.id) : card('decided', `Luma asked to ${i.op}: ${i.summary}`)
  }
  return card('other', text !== '' ? text : CLIENT_COPY.unknown)
}

/** Keeps (accepts) or discards (rejects) a pending write (C1). */
export async function decideWrite(id: string, keep: boolean): Promise<MemoryWrite> {
  return decodeMemoryWrite(await api<unknown>(`/v1/memory/writes/${encodeURIComponent(id)}/${keep ? 'accept' : 'reject'}`, { method: 'POST' }))
}

/**
 * Why a decision failed, for the person. C3's memory_full copy speaks to the
 * model, so the person gets their own; a 404 is a write decided the other
 * way (or not theirs).
 */
export function decisionCopy(e: unknown): string {
  if (e instanceof ApiError && e.code === 'memory_full') return 'Your profile is full. Make room on the profile page, then keep this.'
  if (e instanceof ApiError && e.status === 404) return 'This was already decided.'
  return e instanceof ApiError ? e.copy : CLIENT_COPY.unknown
}
