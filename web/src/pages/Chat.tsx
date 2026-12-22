import { AssistantRuntimeProvider } from '@assistant-ui/react'
import { Thread } from '@/components/assistant-ui/elements/thread.aui'
import { ThreadNotices } from '@/components/ThreadNotices'
import { useLumaThread } from '@/runtime/useLumaThread'

/** One conversation, by its root session id. */
export function Chat({ rootId }: { rootId: string }) {
  const runtime = useLumaThread(rootId)
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <div className="flex min-h-0 flex-1 flex-col">
        <ThreadNotices />
        <div className="min-h-0 flex-1">
          <Thread />
        </div>
      </div>
    </AssistantRuntimeProvider>
  )
}
