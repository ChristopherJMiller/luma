import { ExportedMessageRepository, type ThreadMessageLike } from '@assistant-ui/react'
import { type BudgetStatus, ERROR_COPY, type ErrorCode } from '@luma/protocol'
import type { TreeState, UiMessage } from './reducer'

/** Where Core serves an attachment's bytes (C1, owner only). */
export const attachmentUrl = (id: string) => `/v1/attachments/${encodeURIComponent(id)}`

/** A finished tool call's result: its result text when the tool has one (memory tools), and whether it failed. */
export interface ToolResult {
  readonly text?: string
  readonly is_error: boolean
}

const toolResult = (p: { result?: string; is_error: boolean }): ToolResult => (p.result !== undefined ? { text: p.result, is_error: p.is_error } : { is_error: p.is_error })

const PLACEHOLDER = /\{[^}]+\}/
const FALLBACK = ERROR_COPY.upstream_error

/**
 * C3 copy for a code that came in a stream event, which carries no rendered
 * message. `{resets_at, local date}` and `{pct}` are filled from the budget
 * (GET /v1/me). A sentence whose placeholder cannot be filled is dropped,
 * so no placeholder is ever shown; a code this build does not know (a newer
 * Core), or copy with nothing left, reads as upstream_error.
 */
export function errorCopy(code: ErrorCode, budget: BudgetStatus | null, locale?: string): string {
  const template: string | undefined = (ERROR_COPY as Record<string, string>)[code]
  if (template === undefined) return FALLBACK
  let text = template
  if (budget !== null) {
    const date = new Date(budget.resets_at).toLocaleDateString(locale, { year: 'numeric', month: 'long', day: 'numeric' })
    text = text.replace('{resets_at, local date}', date).replace('{pct}', String(Math.round(budget.ratio * 100)))
  }
  if (!PLACEHOLDER.test(text)) return text
  const kept = (text.match(/[^.]+\.(\s|$)/g) ?? []).filter((s) => !PLACEHOLDER.test(s))
  return kept.length > 0 ? kept.join('').trim() : FALLBACK
}

type Like = ThreadMessageLike
type Part = Exclude<Like['content'], string>[number]
type LikeAttachment = NonNullable<Like['attachments']>[number]

function status(m: UiMessage, budget: BudgetStatus | null): Like['status'] {
  switch (m.status) {
    case 'running':
      return { type: 'running' }
    case 'complete':
      return { type: 'complete', reason: 'stop' }
    case 'error':
      return { type: 'incomplete', reason: 'error', error: errorCopy(m.error_code ?? 'upstream_error', budget) }
  }
}

/**
 * A stored message as assistant-ui's ThreadMessageLike (C2, S15):
 * - text parts as text;
 * - tool parts as tool calls with `args: {summary}` (what the tool was
 *   called with); a finished one also has `result: ToolResult` (Task 24's
 *   cards read both);
 * - a user message's attachment parts as attachments: images as `image`
 *   parts at `/v1/attachments/<id>`, everything else as `file` parts named
 *   by their filename.
 */
export function convert(m: UiMessage, budget: BudgetStatus | null): Like {
  const content: Part[] = []
  const attachments: LikeAttachment[] = []
  for (const p of m.content) {
    if (p.type === 'text') content.push({ type: 'text', text: p.text })
    else if (p.type === 'tool') {
      const done = m.finished.includes(p.tool_use_id)
      content.push({
        type: 'tool-call',
        toolCallId: p.tool_use_id,
        toolName: p.name,
        args: { summary: p.summary },
        ...(done ? { result: toolResult(p), isError: p.is_error } : {}),
      })
    } else {
      const url = attachmentUrl(p.id)
      const image = p.media_type.startsWith('image/')
      attachments.push({
        id: p.id,
        type: image ? 'image' : 'file',
        name: p.filename,
        contentType: p.media_type,
        status: { type: 'complete' },
        content: [
          image
            ? { type: 'image', image: url, filename: p.filename }
            : { type: 'file', filename: p.filename, data: url, mimeType: p.media_type, sourceType: 'url' },
        ],
      })
    }
  }
  const base = { id: m.id, role: m.role, createdAt: new Date(m.created_at), content }
  if (m.role === 'user') return attachments.length > 0 ? { ...base, attachments } : base
  return {
    ...base,
    status: status(m, budget),
    metadata: { custom: { model: m.model, turnId: m.turn_id, sessionId: m.session_id } },
  }
}

/** Every message of the tree with its parent, so assistant-ui shows forks as branches, and the head. */
export function toRepository(s: TreeState): ExportedMessageRepository {
  return ExportedMessageRepository.fromBranchableArray(
    Object.values(s.messages).map((m) => ({ message: convert(m, s.budget), parentId: s.parentOf[m.id] ?? null })),
    { headId: s.headId },
  )
}
