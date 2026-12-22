// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryCardView } from '@/components/MemoryCard'
import { ToolCardView } from '@/components/ToolCard'
import { memoryCardOf } from '@/runtime/memory'
import { button, buttons, click, render, textOf } from './dom'
import { fetchStub, ROOT, write } from './events'

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const TURN = 'turn_0000000001'
const OTHER_SESSION = 'ses_fork00000000001'
const HELD_REMEMBER = 'Saved for review: the person will confirm it in Luma.'
const HELD_FORGET = 'Held for review: the person will confirm the removal in Luma.'
const done = (text?: string, is_error = false) => (text === undefined ? { is_error } : { text, is_error })

describe('tool cards', () => {
  it('WebFetch card shows the full URL truncated and expandable', async () => {
    const url = 'https://example.com/garden/2026/12/shade-plants-for-a-north-facing-bed?page=2'
    const { el } = await render(<ToolCardView toolName="WebFetch" summary={url} result={done()} />)
    // 48 characters: the first 47 of the URL, then "…".
    expect(textOf(el)).toBe('Read https://example.com/garden/2026/12/shade-plants…')
    expect(el.querySelector('a')).toBeNull()
    await click(button(el, 'Read https://example.com/garden/2026/12/shade-plants…'))
    expect(textOf(el)).toBe(`Read ${url}`)
    expect(el.querySelector('a')).toBeNull()
    // A short URL is shown whole.
    const short = await render(<ToolCardView toolName="WebFetch" summary="https://example.com/tea" result={done()} />)
    expect([textOf(short.el), short.el.querySelector('a, button')]).toEqual(['Read https://example.com/tea', null])
  })

  it('WebSearch, deep-think and an unknown tool', async () => {
    expect(textOf((await render(<ToolCardView toolName="WebSearch" summary="shade plants" result={done()} />)).el)).toBe('Searched the web for “shade plants”')
    expect(textOf((await render(<ToolCardView toolName="deep-think" summary="thinking" result={done()} />)).el)).toBe('Thought it through')
    // Still running: the same copy, marked busy.
    const running = await render(<ToolCardView toolName="deep-think" summary="thinking" result={undefined} />)
    expect([textOf(running.el), running.el.querySelector('[aria-busy="true"]') !== null]).toEqual(['Thought it through', true])
  })

  it('deep-think card renders "Thought it through"', async () => {
    const { el } = await render(<ToolCardView toolName="deep-think" summary="thinking" result={done()} />)
    expect(textOf(el)).toBe('Thought it through')
  })

  it('pending remember shows Keep and Discard and calls accept', async () => {
    const pending = [
      write('mem_other_turn', 'pending', { turn_id: 'turn_0000000002', text: 'Likes kites.' }),
      write('mem_other_session', 'pending', { session_id: OTHER_SESSION, text: 'Likes kites.' }),
      write('mem_forget', 'pending', { op: 'forget', text: 'Likes kites.' }),
      write('mem_kites', 'pending', { text: 'Likes kites.' }),
    ]
    const card = memoryCardOf({ op: 'remember', summary: 'Likes kites.', result: done(HELD_REMEMBER), sessionId: ROOT, turnId: TURN, pending })
    expect(card).toEqual({ state: 'pending', copy: 'Luma wants to remember: Likes kites.', writeId: 'mem_kites' })
    const calls = fetchStub([{ status: 200, body: write('mem_kites', 'applied', { text: 'Likes kites.' }) }])
    const { el } = await render(<MemoryCardView card={card} />)
    expect([textOf(el.querySelector('p')), buttons(el)]).toEqual(['Luma wants to remember: Likes kites.', ['Keep', 'Discard']])
    await click(button(el, 'Keep'))
    expect(calls).toEqual([{ url: '/v1/memory/writes/mem_kites/accept', method: 'POST', body: undefined }])
    expect([buttons(el), textOf(el.querySelector('p')), textOf(el.querySelector('[role=status]'))]).toEqual([[], 'Luma wants to remember: Likes kites.', 'Kept.'])
  })

  it('pending forget shows the text and calls accept', async () => {
    const pending = [write('mem_tea', 'pending', { op: 'forget', text: 'green tea', matched: ['- Likes green tea.'] })]
    const card = memoryCardOf({ op: 'forget', summary: 'green tea', result: done(HELD_FORGET), sessionId: ROOT, turnId: TURN, pending })
    expect(card).toEqual({ state: 'pending', copy: 'Luma wants to forget: green tea', writeId: 'mem_tea' })
    const calls = fetchStub([{ status: 200, body: write('mem_tea', 'applied', { op: 'forget', text: 'green tea' }) }])
    const { el } = await render(<MemoryCardView card={card} />)
    await click(button(el, 'Keep'))
    expect(calls).toEqual([{ url: '/v1/memory/writes/mem_tea/accept', method: 'POST', body: undefined }])
    // Discard rejects.
    const calls2 = fetchStub([{ status: 200, body: write('mem_tea', 'rejected', { op: 'forget', text: 'green tea' }) }])
    const again = await render(<MemoryCardView card={card} />)
    await click(button(again.el, 'Discard'))
    expect(calls2).toEqual([{ url: '/v1/memory/writes/mem_tea/reject', method: 'POST', body: undefined }])
    expect([buttons(again.el), textOf(again.el.querySelector('[role=status]'))]).toEqual([[], 'Discarded.'])
  })

  it('a full profile, or a write decided elsewhere, shows its copy and keeps the card', async () => {
    const card = memoryCardOf({ op: 'remember', summary: 'Likes kites.', result: done(HELD_REMEMBER), sessionId: ROOT, turnId: TURN, pending: [write('mem_kites', 'pending', { text: 'Likes kites.' })] })
    fetchStub([
      { status: 409, body: { code: 'memory_full', message: 'x' } },
      { status: 404, body: { code: 'not_found', message: 'x' } },
    ])
    const { el } = await render(<MemoryCardView card={card} />)
    await click(button(el, 'Keep'))
    expect([textOf(el.querySelector('[role=alert]')), buttons(el)]).toEqual(['Your profile is full. Make room on the profile page, then keep this.', ['Keep', 'Discard']])
    await click(button(el, 'Keep'))
    expect(textOf(el.querySelector('[role=alert]'))).toBe('This was already decided.')
  })

  it('applied forget shows the count from the result text', async () => {
    const base = { sessionId: ROOT, turnId: TURN, pending: [] }
    expect(memoryCardOf({ ...base, op: 'forget', summary: 'tea', result: done('Removed: 2 item(s).') })).toEqual({ state: 'applied', copy: 'Forgot 2 item(s)', writeId: null })
    expect(memoryCardOf({ ...base, op: 'forget', summary: 'tea', result: done('Removed: 0 item(s).') })).toEqual({ state: 'applied', copy: 'Forgot 0 item(s)', writeId: null })
    expect(memoryCardOf({ ...base, op: 'remember', summary: 'Likes kites.', result: done('Saved.') })).toEqual({ state: 'applied', copy: 'Remembered: Likes kites.', writeId: null })
    // A held write that is no longer pending was decided: no buttons, and the copy says it was asked.
    expect(memoryCardOf({ ...base, op: 'remember', summary: 'Likes kites.', result: done(HELD_REMEMBER) })).toEqual({ state: 'decided', copy: 'Luma asked to remember: Likes kites.', writeId: null })
    expect(memoryCardOf({ ...base, op: 'forget', summary: 'tea', result: done(HELD_FORGET) })).toEqual({ state: 'decided', copy: 'Luma asked to forget: tea', writeId: null })
    // Any other text (memory off, profile full) is shown as it is.
    const off = 'Memory is off in this conversation.'
    expect(memoryCardOf({ ...base, op: 'remember', summary: 'Likes kites.', result: done(off, true) })).toEqual({ state: 'other', copy: off, writeId: null })
    // Not finished yet.
    expect(memoryCardOf({ ...base, op: 'remember', summary: 'Likes kites.', result: undefined })).toEqual({ state: 'running', copy: 'Remembering: Likes kites.', writeId: null })
    const { el } = await render(<MemoryCardView card={memoryCardOf({ ...base, op: 'forget', summary: 'tea', result: done('Removed: 2 item(s).') })} />)
    expect([textOf(el), buttons(el)]).toEqual(['Forgot 2 item(s)', []])
  })
})
