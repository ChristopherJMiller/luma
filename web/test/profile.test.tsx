// @vitest-environment happy-dom
import type { MemoryWrite, Profile as ProfileBody } from '@luma/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FOOTER, Footer, RetentionNote } from '@/components/Disclosure'
import { Profile } from '@/pages/Profile'
import { button, buttons, click, render, settle, textOf, typeInto } from './dom'
import { fetchStub, T0, write } from './events'

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const profile = (content: string, version: number, pending: MemoryWrite[] = []): ProfileBody => ({ content, version, updated_at: T0, pending })
const open = async () => {
  const r = await render(<Profile />)
  await settle()
  return r.el
}
const box = (el: HTMLElement) => el.querySelector('textarea')

describe('profile', () => {
  it('profile save sends version and shows the 409 copy', async () => {
    const calls = fetchStub([
      { status: 200, body: profile('- Likes kites.\n', 4) },
      { status: 200, body: profile('- Likes kites.\n- Grows mint.\n', 5) },
      { status: 409, body: { code: 'invalid_request', message: 'stale version' } },
    ])
    const el = await open()
    expect(box(el)?.value).toBe('- Likes kites.\n')
    await typeInto(box(el), '- Likes kites.\n- Grows mint.\n')
    await click(button(el, 'Save'))
    expect(calls[1]).toEqual({ url: '/v1/memory/profile', method: 'PUT', body: { content: '- Likes kites.\n- Grows mint.\n', version: 4 } })
    expect(textOf(el.querySelector('[role=status]'))).toBe('Saved.')
    // The next save is at the version Core returned; a stale one shows the PWA's own copy.
    await typeInto(box(el), '- Likes kites.\n')
    await click(button(el, 'Save'))
    expect(calls[2]).toEqual({ url: '/v1/memory/profile', method: 'PUT', body: { content: '- Likes kites.\n', version: 5 } })
    expect(textOf(el.querySelector('[role=alert]'))).toBe('Changed elsewhere — reload to see the latest')
    expect(box(el)?.value).toBe('- Likes kites.\n')
  })

  it('byte counter counts UTF-8 bytes', async () => {
    fetchStub([{ status: 200, body: profile('', 0) }])
    const el = await open()
    const counter = () => textOf(el.querySelector('[data-counter]'))
    expect(counter()).toBe('0 of 6000')
    await typeInto(box(el), 'é')
    expect(counter()).toBe('2 of 6000')
    await typeInto(box(el), '🪁 kites')
    expect(counter()).toBe('10 of 6000')
    // Over the limit: Save is off.
    await typeInto(box(el), 'a'.repeat(6001))
    expect([counter(), button(el, 'Save')?.disabled]).toEqual(['6001 of 6000', true])
  })

  it('pending writes are kept or discarded here, and the profile reloads', async () => {
    const pending = [write('mem_kite', 'pending', { text: 'Owns a kite.' }), write('mem_tea', 'pending', { op: 'forget', text: 'tea', matched: ['- Likes green tea.'] })]
    const calls = fetchStub([
      { status: 200, body: profile('- Likes green tea.\n', 2, pending) },
      { status: 200, body: write('mem_kite', 'applied', { text: 'Owns a kite.' }) },
      { status: 200, body: profile('- Likes green tea.\n- Owns a kite.\n', 3, pending.slice(1)) },
      { status: 200, body: write('mem_tea', 'rejected', { op: 'forget', text: 'tea' }) },
      { status: 200, body: profile('- Likes green tea.\n- Owns a kite.\n', 3) },
    ])
    const el = await open()
    const list = () =>
      [...el.querySelectorAll('[aria-label="Waiting for you"] > li')].map((li) => ({
        copy: textOf(li.querySelector('p')),
        removes: [...li.querySelectorAll('[aria-label="It would remove"] li')].map((x) => textOf(x)),
        buttons: buttons(li),
      }))
    expect(list()).toEqual([
      { copy: 'Luma wants to remember: Owns a kite.', removes: [], buttons: ['Keep', 'Discard'] },
      { copy: 'Luma wants to forget: tea', removes: ['- Likes green tea.'], buttons: ['Keep', 'Discard'] },
    ])
    await click(el.querySelectorAll('[aria-label="Waiting for you"] button')[0])
    expect(calls.slice(1, 3).map((c) => `${c.method} ${c.url}`)).toEqual(['POST /v1/memory/writes/mem_kite/accept', 'GET /v1/memory/profile'])
    // An unedited profile shows what Core now holds.
    expect(box(el)?.value).toBe('- Likes green tea.\n- Owns a kite.\n')
    // An edited draft stays when a decision reloads the profile, at the version it was read at.
    await typeInto(box(el), '- Owns a kite.\n')
    await click(button(el, 'Discard'))
    expect(calls.slice(3).map((c) => `${c.method} ${c.url}`)).toEqual(['POST /v1/memory/writes/mem_tea/reject', 'GET /v1/memory/profile'])
    expect(el.querySelector('[aria-label="Waiting for you"]')).toBeNull()
    expect(box(el)?.value).toBe('- Owns a kite.\n')
  })

  it('delete asks once more, then empties the profile', async () => {
    const calls = fetchStub([
      { status: 200, body: profile('- Likes kites.\n', 4) },
      { status: 200, body: profile('', 5) },
    ])
    const el = await open()
    await click(button(el, 'Delete'))
    expect(calls).toHaveLength(1)
    expect(buttons(el)).toContain('Delete everything')
    await click(button(el, 'Delete everything'))
    expect(calls[1]).toEqual({ url: '/v1/memory/profile', method: 'DELETE', body: undefined })
    expect(box(el)?.value).toBe('')
  })
})

describe('disclosures', () => {
  it('footer text is exactly the mandated copy', async () => {
    expect(FOOTER).toBe('Luma, powered by Claude. You are talking to an AI.')
    const { el } = await render(<Footer />)
    expect(el.textContent).toBe('Luma, powered by Claude. You are talking to an AI.')
  })

  it('retention note is exactly the mandated copy', async () => {
    const { el } = await render(<RetentionNote />)
    expect(el.textContent).toBe(
      "Deleting a conversation removes it from Luma right away. Copies stay in backups for up to about a month before they expire. Luma sends your messages to Anthropic's API to answer them, and Anthropic keeps them for a limited time under its own data-retention policy. Incognito chats use no memory and are deleted a day after you stop using them.",
    )
  })

  it('the profile page carries the retention note and an incognito explainer', async () => {
    fetchStub([{ status: 200, body: profile('', 0) }])
    const el = await open()
    expect(textOf(el)).toContain('Deleting a conversation removes it from Luma right away.')
    expect(textOf(el)).toContain('In an Incognito chat, Luma neither reads nor changes this profile.')
  })
})
