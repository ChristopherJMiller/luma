import { MarkdownTextPrimitive, memoizeMarkdownComponents } from '@assistant-ui/react-markdown'
import type { ReactNode } from 'react'
import remarkGfm from 'remark-gfm'
import { defaultComponents } from '@/components/assistant-ui/elements/markdown-text'

/** The only URLs a reply may link to; anything else (javascript:, data:, relative paths) is text. */
const SAFE_URL = /^(https?:|mailto:)/i
export const safeUrl = (url: string): string => (SAFE_URL.test(url.trim()) ? url : '')

const LINK = 'aui-md-a text-primary font-medium underline underline-offset-4'
// No rehype-raw: raw HTML in a reply stays the text it is (test/markdown.test.tsx holds it).
const PLUGINS = [remarkGfm]

const LUMA_COMPONENTS = memoizeMarkdownComponents({
  a: ({ href, children }: { href?: string | undefined; children?: ReactNode }) =>
    href ? (
      <a href={href} target="_blank" rel="noopener noreferrer" className={LINK}>
        {children}
      </a>
    ) : (
      <span>{children}</span>
    ),
  // An image is a link to it, never fetched: loading it would tell its host the chat was read.
  img: ({ src, alt }: { src?: string | Blob | undefined; alt?: string | undefined }) => {
    const label = `image: ${alt ?? ''}`
    return typeof src === 'string' && src !== '' ? (
      <a href={src} target="_blank" rel="noopener noreferrer" className={LINK}>
        {label}
      </a>
    ) : (
      <span>{label}</span>
    )
  },
})
const COMPONENTS = { ...defaultComponents, ...LUMA_COMPONENTS }

/**
 * A reply's text as inert markdown (Task 24): no raw HTML, links only to
 * http(s) and mailto (in a new tab, with no opener or referrer), and images
 * as links. Otherwise styled as assistant-ui's markdown. `smooth` and
 * `defer` are assistant-ui's; tests turn them off.
 */
export function Markdown({ smooth = true, defer = true }: { smooth?: boolean; defer?: boolean }) {
  return <MarkdownTextPrimitive remarkPlugins={PLUGINS} urlTransform={safeUrl} className="aui-md" components={COMPONENTS} smooth={smooth} defer={defer} />
}
