import type { ToolCallMessagePartComponent } from '@assistant-ui/react'
import { GlobeIcon, SearchIcon, SparklesIcon, WrenchIcon } from 'lucide-react'
import { useState } from 'react'
import type { ToolResult } from '@/runtime/convert'
import { MEMORY_TOOLS } from '@/runtime/memory'
import { CardShell } from './CardShell'
import { MemoryCard } from './MemoryCard'

/** How many characters of a URL a WebFetch card shows before it is tapped, "…" included. */
export const URL_SHOWN = 48

/** A URL cut to `max` characters (code points), the last being "…". */
export function truncateUrl(url: string, max = URL_SHOWN): string {
  const cps = Array.from(url)
  return cps.length <= max ? url : `${cps.slice(0, max - 1).join('')}…`
}

/** "Read {url}": the URL truncated, the whole of it on tap. Never a link: the model chose it. */
function WebFetchCard({ url, running, failed }: { url: string; running: boolean; failed: boolean }) {
  const [open, setOpen] = useState(false)
  const short = truncateUrl(url)
  return (
    <CardShell icon={GlobeIcon} running={running} failed={failed}>
      {short === url ? (
        <p className="break-all">Read {url}</p>
      ) : (
        <button type="button" aria-expanded={open} className="text-start break-all" onClick={() => setOpen((o) => !o)}>
          Read {open ? url : short}
        </button>
      )}
    </CardShell>
  )
}

export interface ToolCardProps {
  toolName: string
  /** What the tool was called with (C1's tool part `summary`). */
  summary: string
  /** Undefined until the tool finishes. */
  result: ToolResult | undefined
}

/** The card of a tool that is not a memory tool (Task 24's copy). */
export function ToolCardView({ toolName, summary, result }: ToolCardProps) {
  const running = result === undefined
  const failed = result?.is_error === true
  switch (toolName) {
    case 'WebSearch':
      return (
        <CardShell icon={SearchIcon} running={running} failed={failed}>
          <p className="break-words">Searched the web for “{summary}”</p>
        </CardShell>
      )
    case 'WebFetch':
      return <WebFetchCard url={summary} running={running} failed={failed} />
    case 'deep-think':
      return (
        <CardShell icon={SparklesIcon} running={running} failed={failed}>
          <p>Thought it through</p>
        </CardShell>
      )
    default:
      return (
        <CardShell icon={WrenchIcon} running={running} failed={failed}>
          <p className="break-words">Used {toolName}</p>
        </CardShell>
      )
  }
}

/** Every tool part in the thread (the Thread's `ToolFallback`): a switch on the tool's name. */
export const ToolCard: ToolCallMessagePartComponent = ({ toolName, args, result }) => {
  const raw = (args as { summary?: unknown }).summary
  const summary = typeof raw === 'string' ? raw : ''
  const done = result as ToolResult | undefined
  const op = MEMORY_TOOLS[toolName]
  return op !== undefined ? <MemoryCard op={op} summary={summary} result={done} /> : <ToolCardView toolName={toolName} summary={summary} result={done} />
}
