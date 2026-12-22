import { describe, expect, it } from 'vitest'
import { ApiError } from '@/app/api'
import { notices } from '@/runtime/notices'
import { fromTree, reduce } from '@/runtime/reducer'
import type { LumaThreadExtras } from '@/runtime/useLumaThread'
import { emptyTree, numbered, ROOT, userMessage } from './events'

const base = (o: Partial<LumaThreadExtras> = {}): LumaThreadExtras => ({
  kind: 'luma',
  rootId: ROOT,
  tree: fromTree(emptyTree(), ROOT),
  connection: 'open',
  ended: null,
  problem: null,
  budget: null,
  ...o,
})

describe('notices', () => {
  it('"Reconnecting…" shows only after 3 s of reconnecting', () => {
    expect(notices(base({ connection: 'reconnecting' }), false)).toEqual([])
    expect(notices(base({ connection: 'reconnecting' }), true)).toEqual(['Reconnecting…'])
    expect(notices(base({ connection: 'open' }), true)).toEqual([])
  })

  it('the end of a stream and a failed request show their copy', () => {
    expect(notices(base({ connection: 'closed', ended: 'gone' }), true)).toEqual(["Luma can't find that. It may have been deleted."])
    expect(notices(base({ connection: 'closed', ended: 'unreadable' }), true)).toEqual(['Something went wrong. Try again.'])
    const busy = new ApiError(409, 'busy', 'Luma is still answering in this conversation.')
    expect(notices(base({ problem: busy }), false)).toEqual(['Luma is still answering in this conversation.'])
  })

  it('an error event shows once: in the message when it has one, else above the thread', () => {
    const [user, started, err] = numbered([
      { type: 'message.user', message: userMessage('msg_user000001', 'Hello') },
      { type: 'message.started', message_id: 'msg_asst000001', model: 'claude-haiku-5-5' },
      { type: 'error', code: 'capacity', retryable: true },
    ])
    const fresh = fromTree(emptyTree(), ROOT)
    // The turn's message carries it: the message shows the copy, not the notices.
    const onMessage = [user, started, err].reduce((s, e) => reduce(s, e as never), fresh)
    expect(notices(base({ tree: onMessage }), false)).toEqual([])
    // No message to carry it (Core stored none).
    const bare = reduce(fresh, { ...(err as object), id: 1 } as never)
    expect(notices(base({ tree: bare }), false)).toEqual(['Luma is busy with other conversations. Try again in a minute.'])
  })
})
