import { Thread } from '@/components/assistant-ui/elements/thread.aui'
import { AttachButtons, AttachmentRefusals } from '@/components/AttachButtons'
import { NewChatMenu } from '@/components/NewChatMenu'
import { ThreadNotices } from '@/components/ThreadNotices'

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

const COMPONENTS = { ComposerExtra: ComposerStart, ComposerNotice: AttachmentRefusals }

/** The main thread of the runtime the Shell provides, with its notices. */
export function Chat() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ThreadNotices />
      <div className="min-h-0 flex-1">
        <Thread components={COMPONENTS} />
      </div>
    </div>
  )
}
