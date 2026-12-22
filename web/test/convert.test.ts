import type { BudgetStatus } from '@luma/protocol'
import { describe, expect, it } from 'vitest'
import { convert, errorCopy, toRepository } from '@/runtime/convert'
import { fromTree, reduce } from '@/runtime/reducer'
import { assistantMessage, emptyTree, ROOT, T0, userMessage } from './events'

const ui = <M extends object>(m: M, finished: string[] = []) => ({ ...m, finished })

describe('convert', () => {
  it('convert maps tool parts and attachments', () => {
    const user = convert(
      ui(
        userMessage('msg_user000001', 'What is in these?', {
          content: [
            { type: 'text', text: 'What is in these?' },
            { type: 'attachment', id: 'att_0000000001', media_type: 'image/jpeg', filename: 'garden.jpg' },
            { type: 'attachment', id: 'att_0000000002', media_type: 'application/pdf', filename: 'recipe card.pdf' },
          ],
        }),
      ),
      null,
    )
    expect(user).toEqual({
      id: 'msg_user000001',
      role: 'user',
      createdAt: new Date(T0),
      content: [{ type: 'text', text: 'What is in these?' }],
      attachments: [
        {
          id: 'att_0000000001',
          type: 'image',
          name: 'garden.jpg',
          contentType: 'image/jpeg',
          status: { type: 'complete' },
          content: [{ type: 'image', image: '/v1/attachments/att_0000000001', filename: 'garden.jpg' }],
        },
        {
          id: 'att_0000000002',
          type: 'file',
          name: 'recipe card.pdf',
          contentType: 'application/pdf',
          status: { type: 'complete' },
          content: [{ type: 'file', filename: 'recipe card.pdf', data: '/v1/attachments/att_0000000002', mimeType: 'application/pdf', sourceType: 'url' }],
        },
      ],
    })

    const asst = convert(
      ui(
        assistantMessage('msg_asst000001', {
          content: [
            { type: 'text', text: 'Let me look.' },
            { type: 'tool', tool_use_id: 'toolu_01', name: 'WebSearch', summary: 'green tea', is_error: false },
            { type: 'tool', tool_use_id: 'toolu_02', name: 'WebFetch', summary: 'https://example.com/tea', is_error: true },
            { type: 'tool', tool_use_id: 'toolu_03', name: 'mcp__luma__remember', summary: 'Likes green tea', is_error: false },
            { type: 'tool', tool_use_id: 'toolu_04', name: 'mcp__luma__forget', summary: 'tea', result: 'Removed: 2 item(s).', is_error: false },
          ],
        }),
        ['toolu_01', 'toolu_02', 'toolu_04'],
      ),
      null,
    )
    expect(asst).toEqual({
      id: 'msg_asst000001',
      role: 'assistant',
      createdAt: new Date(T0),
      status: { type: 'running' },
      content: [
        { type: 'text', text: 'Let me look.' },
        { type: 'tool-call', toolCallId: 'toolu_01', toolName: 'WebSearch', args: { summary: 'green tea' }, result: { is_error: false }, isError: false },
        { type: 'tool-call', toolCallId: 'toolu_02', toolName: 'WebFetch', args: { summary: 'https://example.com/tea' }, result: { is_error: true }, isError: true },
        // Not finished yet: no result, so it shows as running.
        { type: 'tool-call', toolCallId: 'toolu_03', toolName: 'mcp__luma__remember', args: { summary: 'Likes green tea' } },
        // A memory tool keeps what it was called with, and its result text beside it.
        { type: 'tool-call', toolCallId: 'toolu_04', toolName: 'mcp__luma__forget', args: { summary: 'tea' }, result: { text: 'Removed: 2 item(s).', is_error: false }, isError: false },
      ],
      metadata: { custom: { model: 'claude-haiku-5-5', turnId: 'turn_0000000001', sessionId: ROOT } },
    })
  })

  it('a finished message reads as complete, and an errored one carries C3 copy', () => {
    const done = convert(ui(assistantMessage('msg_asst000001', { status: 'complete', content: [{ type: 'text', text: 'Hi.' }] })), null)
    expect(done.status).toEqual({ type: 'complete', reason: 'stop' })
    const failed = convert(ui(assistantMessage('msg_asst000001', { status: 'error', error_code: 'conductor_restarted' })), null)
    expect(failed.status).toEqual({ type: 'incomplete', reason: 'error', error: 'Luma restarted while answering. Your conversation is safe — send your message again.' })
  })

  it('error copy fills the budget date and never shows a placeholder', () => {
    const budget: BudgetStatus = { spent_usd: 30, cap_usd: 30, ratio: 1, warn: true, exhausted: true, resets_at: '2027-01-01T12:00:00Z' }
    expect(errorCopy('budget_exhausted', budget, 'en-US')).toBe("Luma has used this month's budget. It will be back on January 1, 2027.")
    expect(errorCopy('budget_exhausted', null)).toBe("Luma has used this month's budget.")
    expect(errorCopy('budget_warning', { ...budget, ratio: 0.834, exhausted: false })).toBe("Luma has used 83% of this month's budget.")
    expect(errorCopy('overloaded', null)).toBe('Claude is overloaded right now. Try again in a minute.')
    // A code from a newer Core.
    expect(errorCopy('quota_rebalanced' as never, null)).toBe('Something went wrong talking to Claude. Try again.')
    expect(errorCopy('pdf_too_long', null)).toBe('Something went wrong talking to Claude. Try again.')
  })

  it('the repository keeps branches and the head', () => {
    const FORK = 'ses_fork0000000001'
    const s = fromTree(
      emptyTree({
        messages: [
          { message: userMessage('msg_user000001', 'Hello'), parent_id: null, session_id: ROOT },
          { message: assistantMessage('msg_asst000001', { status: 'complete', content: [{ type: 'text', text: 'Hi!' }] }), parent_id: 'msg_user000001', session_id: ROOT },
          { message: userMessage('msg_user000002', 'Tell me a joke', { parent_message_id: 'msg_asst000001' }), parent_id: 'msg_asst000001', session_id: ROOT },
          { message: userMessage('msg_user000003', 'Tell me a fact', { session_id: FORK, parent_message_id: 'msg_asst000001' }), parent_id: 'msg_asst000001', session_id: FORK },
        ],
        head_id: 'msg_user000003',
        last_event_ids: { [ROOT]: 9, [FORK]: 1 },
      }),
      ROOT,
    )
    const repo = toRepository(s)
    expect(repo.headId).toBe('msg_user000003')
    expect(repo.messages.map((m) => [m.message.id, m.parentId, m.message.role])).toEqual([
      ['msg_user000001', null, 'user'],
      ['msg_asst000001', 'msg_user000001', 'assistant'],
      ['msg_user000002', 'msg_asst000001', 'user'],
      ['msg_user000003', 'msg_asst000001', 'user'],
    ])
    // A new message lands at the end of the repository and becomes the head.
    const next = reduce(s, { id: 2, session_id: FORK, created_at: T0, type: 'message.started', message_id: 'msg_asst000002', model: 'claude-haiku-5-5' })
    const r2 = toRepository(next)
    expect(r2.headId).toBe('msg_asst000002')
    expect(r2.messages.at(-1)?.parentId).toBe('msg_user000003')
  })
})
