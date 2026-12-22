import type { AppendMessage } from '@assistant-ui/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { editAsFork, regenerateAsFork, switchBranch } from '@/runtime/branches'
import { activeSession, fromTree } from '@/runtime/reducer'
import { assistantMessage, emptyTree, fetchStub, ROOT, session, userMessage } from './events'

afterEach(() => vi.unstubAllGlobals())
const FORK = 'ses_fork0000000001'
const id = () => '3f2a8c1e-0000-4000-8000-0000000000aa'

/** u1 → a1 → u2 → a2 in the root; the fork's u3 hangs off a1 beside u2. */
const tree = () =>
  fromTree(
    emptyTree({
      messages: [
        { message: userMessage('msg_u1', 'Hello'), parent_id: null, session_id: ROOT },
        { message: assistantMessage('msg_a1', { parent_message_id: 'msg_u1', status: 'complete' }), parent_id: 'msg_u1', session_id: ROOT },
        {
          message: userMessage('msg_u2', 'Describe this', {
            parent_message_id: 'msg_a1',
            turn_id: 'turn_0000000002',
            content: [
              { type: 'text', text: 'Describe this' },
              { type: 'attachment', id: 'att_0000000001', media_type: 'image/png', filename: 'garden.png' },
            ],
          }),
          parent_id: 'msg_a1',
          session_id: ROOT,
        },
        { message: assistantMessage('msg_a2', { parent_message_id: 'msg_u2', turn_id: 'turn_0000000002', status: 'complete' }), parent_id: 'msg_u2', session_id: ROOT },
        { message: userMessage('msg_u3', 'Something else', { session_id: FORK, parent_message_id: 'msg_a1' }), parent_id: 'msg_a1', session_id: FORK },
      ],
      head_id: 'msg_a2',
      last_event_ids: { [ROOT]: 12, [FORK]: 3 },
    }),
    ROOT,
  )

const edit = (sourceId: string, text: string, parentId: string): AppendMessage =>
  ({ role: 'user', content: [{ type: 'text', text }], attachments: [], parentId, sourceId, runConfig: undefined, createdAt: new Date(), metadata: { custom: {} } }) as unknown as AppendMessage

describe('branches', () => {
  it('edit forks at the edited message and sends the new text', async () => {
    const stored = userMessage('msg_u4', 'Describe the garden', { session_id: 'ses_fork0000000002', parent_message_id: 'msg_a1' })
    const calls = fetchStub([
      { status: 201, body: session('ses_fork0000000002', { root_id: ROOT, parent_id: ROOT, fork_at_message_id: 'msg_u2' }) },
      { status: 201, body: { message: stored } },
    ])
    expect(await editAsFork(tree(), edit('msg_u2', 'Describe the garden', 'msg_a1'), { newId: id })).toEqual(stored)
    expect(calls).toEqual([
      { url: `/v1/sessions/${ROOT}/fork`, method: 'POST', body: { at_message: 'msg_u2' } },
      {
        url: '/v1/sessions/ses_fork0000000002/events',
        method: 'POST',
        body: { type: 'user.message', client_id: id(), content: [{ type: 'text', text: 'Describe the garden' }], attachment_ids: [] },
      },
    ])
    // A message of a fork is forked from its own session.
    const again = fetchStub([{ status: 201, body: session('ses_fork0000000003') }, { status: 201, body: {} }])
    await editAsFork(tree(), edit('msg_u3', 'Another thing', 'msg_a1'), { newId: id })
    expect(again[0]).toEqual({ url: `/v1/sessions/${FORK}/fork`, method: 'POST', body: { at_message: 'msg_u3' } })
  })

  it('regenerate forks at the user message and resends its text', async () => {
    const calls = fetchStub([{ status: 201, body: session('ses_fork0000000002') }, { status: 201, body: {} }])
    await regenerateAsFork(tree(), 'msg_u2', { newId: id })
    expect(calls).toEqual([
      { url: `/v1/sessions/${ROOT}/fork`, method: 'POST', body: { at_message: 'msg_u2' } },
      {
        url: '/v1/sessions/ses_fork0000000002/events',
        method: 'POST',
        // Its attachments go again too (S57: they count again).
        body: { type: 'user.message', client_id: id(), content: [{ type: 'text', text: 'Describe this' }], attachment_ids: ['att_0000000001'] },
      },
    ])
    // Only a user message is a fork point (P4).
    await expect(regenerateAsFork(tree(), 'msg_a2')).rejects.toThrow(/user message/)
    await expect(regenerateAsFork(tree(), null)).rejects.toThrow(/user message/)
  })

  it('branch switch moves the active session', () => {
    const s = tree()
    expect(activeSession(s)).toBe(ROOT)
    const toFork = switchBranch(s, ['msg_u1', 'msg_a1', 'msg_u3'])
    expect([toFork.headId, activeSession(toFork)]).toEqual(['msg_u3', FORK])
    const back = switchBranch(toFork, ['msg_u1', 'msg_a1', 'msg_u2', 'msg_a2'])
    expect([back.headId, activeSession(back)]).toEqual(['msg_a2', ROOT])
    // An id the tree does not hold (an optimistic one) is passed over.
    expect(switchBranch(s, ['msg_u1', 'msg_a1', 'msg_u3', '__optimistic_1']).headId).toBe('msg_u3')
    expect(switchBranch(s, [])).toBe(s)
  })
})
