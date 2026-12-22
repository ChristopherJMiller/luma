import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'

// Tests that render React run in happy-dom (`// @vitest-environment happy-dom`) and drive it through act.
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Renders into a fresh element under document.body. */
export async function render(node: ReactNode): Promise<{ el: HTMLElement; unmount: () => Promise<void> }> {
  const el = document.createElement('div')
  document.body.append(el)
  const root = createRoot(el)
  await act(async () => root.render(node))
  return {
    el,
    unmount: async () => {
      await act(async () => root.unmount())
      el.remove()
    },
  }
}

/** Lets pending promises (stubbed fetches, then state updates) run to the end. */
export const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((ok) => setTimeout(ok, 0))
  })

export async function click(el: Element | null | undefined): Promise<void> {
  if (!(el instanceof HTMLElement)) throw new Error('nothing to click')
  await act(async () => el.click())
  await settle()
}

/** Types into a React-controlled field: the native setter, then an input event React sees as a change. */
export async function typeInto(el: Element | null, value: string): Promise<void> {
  if (!(el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)) throw new Error('no field to type into')
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set
  await act(async () => {
    set?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** The visible text, whitespace collapsed. */
export const textOf = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
export const buttons = (el: ParentNode) => [...el.querySelectorAll('button')].map((b) => textOf(b))
export const button = (el: ParentNode, name: string) => [...el.querySelectorAll('button')].find((b) => textOf(b) === name) ?? null
