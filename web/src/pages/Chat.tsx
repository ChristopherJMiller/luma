import { Thread } from '@/components/assistant-ui/elements/thread.aui'
import { NewChatMenu } from '@/components/NewChatMenu'
import { ThreadNotices } from '@/components/ThreadNotices'

const COMPONENTS = { ComposerExtra: NewChatMenu }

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
