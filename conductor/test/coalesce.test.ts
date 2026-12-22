import type { LinkEvent } from '@luma/protocol'
import { describe, expect, it } from 'vitest'
import { type Clock, coalescedEmitter, DeltaCoalescer } from '../src/coalesce'

/** A clock whose timers fire only when the test advances it. */
class FakeClock implements Clock {
  now = 0
  private timers: { at: number; fn: () => void; id: number }[] = []
  private next = 1
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++
    this.timers.push({ at: this.now + ms, fn, id })
    return id
  }
  clearTimeout(h: unknown): void {
    this.timers = this.timers.filter((t) => t.id !== h)
  }
  advance(ms: number): void {
    this.now += ms
    const due = this.timers.filter((t) => t.at <= this.now)
    this.timers = this.timers.filter((t) => t.at > this.now)
    for (const t of due) t.fn()
  }
  get pending(): number {
    return this.timers.length
  }
}

describe('DeltaCoalescer', () => {
  it('coalescer merges deltas within 100 ms and flushes on demand', () => {
    const clock = new FakeClock()
    const sent: string[] = []
    const c = new DeltaCoalescer(100, (t) => sent.push(t), clock)
    c.push('Hel')
    c.push('lo')
    clock.advance(99)
    expect(sent).toEqual([])
    clock.advance(1)
    expect(sent).toEqual(['Hello'])
    c.push(', wor')
    c.push('ld')
    c.flush()
    expect(sent).toEqual(['Hello', ', world'])
    // The flush cancelled the timer; an empty flush sends nothing.
    expect(clock.pending).toBe(0)
    c.flush()
    clock.advance(500)
    expect(sent).toEqual(['Hello', ', world'])
    c.push('')
    clock.advance(500)
    expect(sent).toEqual(['Hello', ', world'])
  })

  it('the emitter coalesces text_delta and flushes before any other event', () => {
    const clock = new FakeClock()
    const out: LinkEvent[] = []
    const e = coalescedEmitter((ev) => out.push(ev), 100, clock)
    e.emit({ type: 'text_delta', text: 'a' })
    e.emit({ type: 'text_delta', text: 'b' })
    e.emit({ type: 'tool_started', tool_use_id: 'tu_1', name: 'WebSearch', summary: 'q' })
    e.emit({ type: 'text_delta', text: 'c' })
    clock.advance(100)
    e.emit({ type: 'text_delta', text: 'd' })
    e.flush()
    expect(out).toEqual([
      { type: 'text_delta', text: 'ab' },
      { type: 'tool_started', tool_use_id: 'tu_1', name: 'WebSearch', summary: 'q' },
      { type: 'text_delta', text: 'c' },
      { type: 'text_delta', text: 'd' },
    ])
  })
})
