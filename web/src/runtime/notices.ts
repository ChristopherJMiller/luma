import { ERROR_COPY } from '@luma/protocol'
import { CLIENT_COPY } from '@/app/api'
import { errorCopy } from './convert'
import type { LumaThreadExtras } from './useLumaThread'

export const RECONNECTING = 'Reconnecting…'
/** A drop shorter than this shows nothing: most reconnects finish first. */
export const RECONNECTING_AFTER_MS = 3000

/**
 * What the thread shows above its messages, in order:
 * - "Reconnecting…" once the stream has been reconnecting for 3 s;
 * - the end of the stream: a deleted tree reads as not_found, a log that can
 *   never be read as the client's unknown copy (a 4401 has gone to sign-in);
 * - a failed tree read, send or stop, as its copy;
 * - the latest error event, unless the head message shows it already.
 */
export function notices(x: LumaThreadExtras, reconnectingLong: boolean): string[] {
  const out: string[] = []
  if (x.connection === 'reconnecting' && reconnectingLong && x.ended === null) out.push(RECONNECTING)
  if (x.ended === 'gone') out.push(ERROR_COPY.not_found)
  if (x.ended === 'unreadable') out.push(CLIENT_COPY.unknown)
  if (x.problem !== null) out.push(x.problem.copy)
  const t = x.tree
  if (t?.error) {
    const head = t.headId === null ? undefined : t.messages[t.headId]
    if (!(head?.status === 'error' && head.error_code === t.error.code)) out.push(errorCopy(t.error.code, t.budget))
  }
  return [...new Set(out)]
}
