// @vitest-environment happy-dom
import { TextMessagePartProvider } from '@assistant-ui/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Markdown } from '@/components/Markdown'
import { render, textOf } from './dom'

afterEach(() => {
  document.body.innerHTML = ''
})

/** A reply's text, rendered as the thread renders it, without the streaming reveal. */
const md = async (text: string) =>
  (
    await render(
      <TextMessagePartProvider text={text}>
        <Markdown smooth={false} defer={false} />
      </TextMessagePartProvider>,
    )
  ).el

describe('markdown', () => {
  it('markdown renders raw HTML as text', async () => {
    const el = await md('A <b>bold</b> claim.\n\n<script>alert(1)</script>\n\n<img src="https://tracker.example/p.gif">')
    expect(el.querySelector('b, script, img')).toBeNull()
    expect(textOf(el)).toContain('A <b>bold</b> claim.')
    expect(textOf(el)).toContain('<script>alert(1)</script>')
    expect(textOf(el)).toContain('<img src="https://tracker.example/p.gif">')
  })

  it('javascript: and data: links are inert', async () => {
    const el = await md('[run](javascript:alert(1)) [page](data:text/html,hi) [call](tel:123) [home](/v1/me) [mail](mailto:a@example.com)')
    // Only mailto: stays a link; the rest are their text.
    expect([...el.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['mailto:a@example.com'])
    expect(textOf(el)).toBe('run page call home mail')
  })

  it('remote images are not loaded', async () => {
    const el = await md('Look: ![a red kite](https://example.com/kite.png) and ![tracker](javascript:x)')
    expect(el.querySelector('img')).toBeNull()
    const links = [...el.querySelectorAll('a')]
    expect(links.map((a) => [textOf(a), a.getAttribute('href')])).toEqual([['image: a red kite', 'https://example.com/kite.png']])
    expect(textOf(el)).toBe('Look: image: a red kite and image: tracker')
  })

  it('links carry rel noopener noreferrer', async () => {
    const el = await md('See [the guide](https://example.com/guide) or https://example.org/auto.')
    const links = [...el.querySelectorAll('a')]
    expect(links.map((a) => [a.getAttribute('href'), a.getAttribute('target'), a.getAttribute('rel')])).toEqual([
      ['https://example.com/guide', '_blank', 'noopener noreferrer'],
      ['https://example.org/auto', '_blank', 'noopener noreferrer'],
    ])
  })

  it('ordinary markdown still renders', async () => {
    const el = await md('# Shade\n\n- **ferns**\n- `hostas`')
    expect([el.querySelector('h1')?.textContent, el.querySelector('strong')?.textContent, el.querySelector('code')?.textContent]).toEqual(['Shade', 'ferns', 'hostas'])
  })
})
