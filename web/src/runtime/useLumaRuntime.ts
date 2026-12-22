import { type AssistantRuntime, useAui, useAuiState, useRemoteThreadListRuntime } from '@assistant-ui/react'
import { useCallback } from 'react'
import { threadListAdapter } from './threadList'
import { useLumaThread } from './useLumaThread'

/** The thread of one list item: its root is the item's remote id, created on the first message. */
function useListThread(): AssistantRuntime {
  const remoteId = useAuiState((s) => s.threadListItem.remoteId)
  const aui = useAui()
  const initialize = useCallback(() => aui.threadListItem().initialize(), [aui])
  // A deleted tree (4404): deleting it again is a 404 the adapter accepts, and drops it from the list.
  const onGone = useCallback(() => void aui.threadListItem().delete(), [aui])
  return useLumaThread(remoteId, { initialize, onGone })
}

export interface LumaRuntimeOptions {
  /** The root to show (from the URL); undefined is a new chat. */
  threadId?: string | undefined
  /** The shown root changed: a thread picked from the list, a new chat, or a new chat's first message. */
  onThreadIdChange?: ((id: string | undefined) => void) | undefined
}

/** The whole PWA's runtime: the history list (C1 sessions) with one Luma thread per root. */
export function useLumaRuntime(o: LumaRuntimeOptions = {}): AssistantRuntime {
  return useRemoteThreadListRuntime({
    runtimeHook: useListThread,
    adapter: threadListAdapter,
    threadId: o.threadId,
    onThreadIdChange: o.onThreadIdChange,
  })
}
