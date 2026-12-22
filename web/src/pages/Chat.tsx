import type { PropsWithChildren } from 'react'
import { Thread } from '@/components/assistant-ui/elements/thread.aui'
import { AttachButtons, AttachmentRefusals } from '@/components/AttachButtons'
import { BudgetBanner } from '@/components/BudgetBanner'
import { Footer } from '@/components/Disclosure'
import { Markdown } from '@/components/Markdown'
import { NewChatMenu } from '@/components/NewChatMenu'
import { ThreadNotices } from '@/components/ThreadNotices'
import { ToolCard } from '@/components/ToolCard'

/**
 * The start of the composer's action row: attachments, then the new chat's
 * choices. One row on a 360 px phone; narrower, the choices wrap below.
 */
function ComposerStart() {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      <div className="flex items-center">
        <AttachButtons />
      </div>
      <NewChatMenu />
    </div>
  )
}

/**
 * A run of tool calls, as their cards in place. assistant-ui folds them into a
 * closed "4 tool calls" group, which would hide a memory confirmation.
 */
function ToolCards({ children }: PropsWithChildren) {
  return <div className="flex flex-col">{children}</div>
}

const COMPONENTS = { ComposerExtra: ComposerStart, ComposerNotice: AttachmentRefusals, ToolFallback: ToolCard, ToolGroup: ToolCards, Text: Markdown }

/** The main thread of the runtime the Shell provides: the budget banner, its notices, then the footer disclosure. */
export function Chat() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <BudgetBanner />
      <ThreadNotices />
      <div className="min-h-0 flex-1">
        <Thread components={COMPONENTS} />
      </div>
      <Footer />
    </div>
  )
}
