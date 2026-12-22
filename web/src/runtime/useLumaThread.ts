import { type AppendMessage, type AssistantRuntime, ExportedMessageRepository, type ThreadMessage, useExternalStoreRuntime } from '@assistant-ui/react'
import { type BudgetStatus, decodeMe, decodeTree, type Event as LumaEvent, type Message } from '@luma/protocol'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { api, ApiError, CLIENT_COPY } from '@/app/api'
import { loginHref } from '@/app/auth'
import { toRepository } from './convert'
import { activeSession, fromTree, reduce, type TreeState, withBudget, withMessage } from './reducer'
import { interrupt, sendUserMessage } from './send'
import { SessionSocket, type SocketEnd, type SocketState } from './socket'

/** What the thread's own components read beside the messages (`useAuiState((s) => s.thread.extras)`). */
export interface LumaThreadExtras {
  readonly kind: 'luma'
  readonly rootId: string
  readonly tree: TreeState | null
  /** `connecting` until the stream first opens. */
  readonly connection: SocketState | 'connecting'
  readonly ended: SocketEnd | null
  /** The tree could not be read, or a send or stop failed. */
  readonly problem: ApiError | null
}

export const isLumaExtras = (x: unknown): x is LumaThreadExtras => typeof x === 'object' && x !== null && (x as { kind?: unknown }).kind === 'luma'

type Action = { t: 'tree'; s: TreeState } | { t: 'event'; e: LumaEvent } | { t: 'message'; m: Message } | { t: 'budget'; b: BudgetStatus }
/** The budget is kept apart too: GET /v1/me may answer before the tree. */
interface HookState {
  tree: TreeState | null
  budget: BudgetStatus | null
}

function step(s: HookState, a: Action): HookState {
  switch (a.t) {
    case 'tree':
      return { ...s, tree: s.budget === null ? a.s : withBudget(a.s, s.budget) }
    case 'budget':
      return { tree: s.tree === null ? null : withBudget(s.tree, a.b), budget: a.b }
    case 'event':
      return s.tree === null ? s : { ...s, tree: reduce(s.tree, a.e) }
    case 'message':
      return s.tree === null ? s : { ...s, tree: withMessage(s.tree, a.m) }
  }
}

const asApiError = (e: unknown) => (e instanceof ApiError ? e : new ApiError(0, 'unknown', CLIENT_COPY.unknown))
const EMPTY = ExportedMessageRepository.fromArray([])
const textOf = (m: AppendMessage) => m.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n\n')

/**
 * One conversation tree as an assistant-ui runtime (C1): the tree read once,
 * then the active session's event stream from its `last_event_ids` entry,
 * every event through `reduce`. Sends go to the active session (the head's)
 * with a fresh `client_id` that retries reuse; a failed send puts its text
 * back in the composer. A 4401 close goes to sign-in.
 */
export function useLumaThread(rootId: string): AssistantRuntime {
  const [state, dispatch] = useReducer(step, { tree: null, budget: null })
  const [connection, setConnection] = useState<LumaThreadExtras['connection']>('connecting')
  const [ended, setEnded] = useState<SocketEnd | null>(null)
  const [problem, setProblem] = useState<ApiError | null>(null)
  const [sending, setSending] = useState(false)

  const tree = state.tree !== null && state.tree.rootId === rootId ? state.tree : null
  const treeRef = useRef(tree)
  treeRef.current = tree
  const session = tree === null ? null : activeSession(tree)

  const refreshBudget = useCallback(() => {
    api<unknown>('/v1/me').then(
      (raw) => dispatch({ t: 'budget', b: decodeMe(raw).budget }),
      () => {},
    )
  }, [])

  useEffect(() => {
    let live = true
    setProblem(null)
    api<unknown>(`/v1/sessions/${encodeURIComponent(rootId)}/tree`).then(
      (raw) => {
        if (live) dispatch({ t: 'tree', s: fromTree(decodeTree(raw), rootId) })
      },
      (e: unknown) => {
        if (live) setProblem(asApiError(e))
      },
    )
    refreshBudget()
    return () => {
      live = false
    }
  }, [rootId, refreshBudget])

  useEffect(() => {
    if (session === null) return
    setConnection('connecting')
    setEnded(null)
    const socket = new SessionSocket({
      sessionId: session,
      since: treeRef.current?.lastEventId[session] ?? 0,
      onEvent: (e) => {
        dispatch({ t: 'event', e })
        if (e.type === 'usage' || (e.type === 'error' && e.code === 'budget_exhausted')) refreshBudget()
      },
      onState: setConnection,
      onEnd: (why) => {
        setEnded(why)
        if (why === 'signed_out') window.location.assign(loginHref(window.location.pathname))
      },
    })
    return () => socket.close()
  }, [session, refreshBudget])

  const runtimeRef = useRef<AssistantRuntime | null>(null)
  const repository = useMemo(() => (tree === null ? EMPTY : toRepository(tree)), [tree])
  const extras = useMemo<LumaThreadExtras>(() => ({ kind: 'luma', rootId, tree, connection, ended, problem }), [rootId, tree, connection, ended, problem])

  const runtime = useExternalStoreRuntime<ThreadMessage>({
    messageRepository: repository,
    isRunning: (tree?.running ?? false) || sending,
    isLoading: tree === null && problem === null,
    isDisabled: ended !== null,
    extras,
    unstable_capabilities: { copy: true },
    onNew: async (m) => {
      const s = treeRef.current
      if (s === null) return
      const text = textOf(m)
      setProblem(null)
      setSending(true)
      try {
        const stored = await sendUserMessage(activeSession(s), text, [])
        if (stored !== undefined) dispatch({ t: 'message', m: stored })
      } catch (e) {
        setProblem(asApiError(e))
        runtimeRef.current?.thread.composer.setText(text)
      } finally {
        setSending(false)
      }
    },
    onCancel: async () => {
      const s = treeRef.current
      if (s === null) return
      await interrupt(activeSession(s)).catch((e: unknown) => setProblem(asApiError(e)))
    },
  })
  runtimeRef.current = runtime
  return runtime
}
