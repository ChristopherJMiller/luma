import { readFileSync } from 'node:fs'
import type { LinkError } from '@luma/protocol'

/**
 * S9. The binding-error substring, read from its one hand-written file and
 * typed nowhere else. Read at load, so a conductor without the file fails at
 * start, not at its first binding error (Task 25 ships the file at this path
 * relative to the compiled module).
 */
export const BINDING_TEXT = readFileSync(new URL('../../protocol/fixtures/binding-error.txt', import.meta.url), 'utf8').trim()
if (BINDING_TEXT === '') throw new Error('protocol/fixtures/binding-error.txt is empty')

/** An upstream spend limit, workspace or organization (Spike S11's text). */
const USAGE_LIMIT = /\bAPI usage limits\b/

export interface ErrorInput {
  /** The result's api_error_status. */
  status?: number
  /** The result text (or its errors), which holds the API's message. */
  message?: string
  /** The turn's assistant `error` (SDKAssistantMessageError). */
  sdkError?: string
  /** The result's subtype. */
  resultSubtype?: string
}

/**
 * C3 code for a failed turn, from what Spike S11 saw the SDK report: every
 * API failure is a `success` result with `is_error`, `api_error_status` and
 * the API's message in its text, after an assistant message whose `error`
 * names the class (429 `rate_limit`, 529 `server_error`, a workspace limit
 * `unknown`).
 *
 * `retryable` is false only where sending the same message again cannot work
 * before something changes: a spent budget, or the turn running out of turns.
 */
export function mapError(x: ErrorInput): Omit<LinkError, 'type'> {
  const message = x.message ?? ''
  if (message.includes(BINDING_TEXT)) return { code: 'upstream_error', retryable: true, detail: 'thinking_binding' }
  if (x.status === 429 || x.sdkError === 'rate_limit') return { code: 'rate_limited', retryable: true }
  if (x.status === 529 || x.sdkError === 'overloaded') return { code: 'overloaded', retryable: true }
  if (USAGE_LIMIT.test(message) || x.sdkError === 'billing_error') return { code: 'budget_exhausted', retryable: false }
  if (x.resultSubtype === 'error_max_turns') return { code: 'upstream_error', retryable: false }
  return { code: 'upstream_error', retryable: true }
}
