import { describe, expect, it } from 'vitest'
import { type ContentBlockParam, ContextInjector } from '../src/context'
import { AsyncQueue } from '../src/queue'

const PROFILE = '<luma-context>\n- Likes kites.\n</luma-context>'
const hello: ContentBlockParam[] = [{ type: 'text', text: 'Hello' }]

describe('ContextInjector', () => {
  it("first-user-turn: a fresh session's first turn starts with the profile block", () => {
    const c = new ContextInjector({ delivery: 'first-user-turn', profileContext: PROFILE, fresh: true })
    expect(c.apply(hello)).toEqual([
      { type: 'text', text: PROFILE },
      { type: 'text', text: 'Hello' },
    ])
    expect(c.apply(hello)).toEqual(hello)
  })

  it("a resumed session's first turn gets none", () => {
    const c = new ContextInjector({ delivery: 'first-user-turn', profileContext: PROFILE, fresh: false })
    expect(c.apply(hello)).toEqual(hello)
  })

  it('the first turn after compact_boundary gets it again', () => {
    const c = new ContextInjector({ delivery: 'first-user-turn', profileContext: PROFILE, fresh: false })
    c.onCompactBoundary()
    expect(c.apply(hello)).toEqual([
      { type: 'text', text: PROFILE },
      { type: 'text', text: 'Hello' },
    ])
    expect(c.apply(hello)).toEqual(hello)
    // Two compactions before a turn still give one block.
    c.onCompactBoundary()
    c.onCompactBoundary()
    expect(c.apply(hello)).toHaveLength(2)
  })

  it('session-start mode never prepends', () => {
    const c = new ContextInjector({ delivery: 'session-start', profileContext: PROFILE, fresh: true })
    expect(c.apply(hello)).toEqual(hello)
    c.onCompactBoundary()
    expect(c.apply(hello)).toEqual(hello)
  })

  it('an empty profile adds nothing', () => {
    const c = new ContextInjector({ delivery: 'first-user-turn', profileContext: '', fresh: true })
    expect(c.apply(hello)).toEqual(hello)
  })
})

describe('AsyncQueue', () => {
  it('hands items over in order, waits while empty, and ends after draining', async () => {
    const q = new AsyncQueue<number>()
    q.push(1)
    const read: number[] = []
    const reader = (async () => {
      for await (const n of q) read.push(n)
    })()
    await new Promise((ok) => setTimeout(ok, 10))
    expect(read).toEqual([1])
    q.push(2)
    q.push(3)
    q.end()
    await reader
    expect(read).toEqual([1, 2, 3])
    expect(() => q.push(4)).toThrow(/after end/)
  })
})
