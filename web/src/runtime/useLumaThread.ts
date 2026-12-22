import { type AppendMessage, type AssistantRuntime, ExportedMessageRepository, type ThreadMessage, useExternalStoreRuntime } from '@assistant-ui/react'
import { type BudgetStatus, decodeMe, decodeTree, type Event as LumaEvent, type Message } from '@luma/protocol'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { api, ApiError, CLIENT_COPY } from '@/app/api'
import { loginHref } from '@/app/auth'
import { editAsFork, regenerateAsFork, switchBranch } from './branches'
import { toRepository } from './convert'
import { activeSession, fromTree, reduce, type TreeState, withBudget, withMessage } from './reducer'
import { lumaAttachments } from './attachments'
import { interrupt, sendAppended } from './send'
import { SessionSocket, type SocketEnd, type SocketState } from './socket'

/** What the thread's own components read beside the messages (`useAuiState((s) => s.thread.extras)`). */
export interface LumaThreadExtras {
  readonly kind: 'luma'
  /** Undefined for a new chat that has no session yet. */
  readonly rootId: string | undefined
  readonly tree: TreeState | null
  /** `connecting` until the stream first opens. */
  readonly connection: SocketState | 'connecting'
  readonly ended: SocketEnd | null
  /** The tree could not be read, or a send, fork or stop failed. */
  readonly problem: ApiError | null
  /** The month's budget (GET /v1/me), held apart from the tree so a new chat has it too. */
  readonly budget: BudgetStatus | null
}

export const isLumaExtras = (x: unknown): x is LumaThreadExtras => typeof x === 'object' && x !== null && (x as { kind?: unknown }).kind === 'luma'

export interface LumaThreadOptions {
  /** Creates the session of a new chat on its first message (the thread list's `initialize`). */
  initialize?: () => Promise<{ remoteId: string }>
  /** The stream closed with 4404: the tree was deleted. */
  onGone?: () => void
}

type Action =
  | { t: 'tree'; s: TreeState }
  | { t: 'event'; e: LumaEvent }
  | { t: 'message'; m: Message }
  | { t: 'budget'; b: BudgetStatus }
  | { t: 'head'; ids: readonly string[] }
/** The budget is kept apart too: GET /v1/me may answer before the tree. */
interface HookState {
  tree: TreeState | null
  budget: BudgetStatus | null
}

function step(s: HookState, a: Action): HookState {
  switch (a.t) {
    case 'tree':
      // A tree already held for this root is newer than any read: its stream keeps it current.
      if (s.tree?.rootId === a.s.rootId) return s
      return { ...s, tree: s.budget === null ? a.s : withBudget(a.s, s.budget) }
    case 'budget':
      return { tree: s.tree === null ? null : withBudget(s.tree, a.b), budget: a.b }
    case 'event':
      return s.tree === null ? s : { ...s, tree: reduce(s.tree, a.e) }
    case 'message':
      return s.tree === null ? s : { ...s, tree: withMessage(s.tree, a.m) }
    case 'head':
      return s.tree === null ? s : { ...s, tree: switchBranch(s.tree, a.ids) }
  }
}

const asApiError = (e: unknown) => (e instanceof ApiError ? e : new ApiError(0, 'unknown', CLIENT_COPY.unknown))
const EMPTY = ExportedMessageRepository.fromArray([])
const textOf = (m: AppendMessage) => m.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n\n')
const ADAPTERS = { attachments: lumaAttachments }
/** The state of a session just created: nothing in it yet, its stream from the start. */
const created = (id: string) => fromTree({ messages: [], head_id: null, last_event_ids: { [id]: 0 }, pending_writes: [] }, id)

/**
 * One conversation tree as an assistant-ui runtime (C1): the tree read once,
 * then the active session's event stream from its `last_event_ids` entry,
 * every event through `reduce`.
 * - A new chat (no `rootId`) creates its session on the first message.
 * - Sends go to the active session (the head's) with a fresh `client_id`
 *   that retries reuse; a failed send puts its text back in the composer.
 * - Edit and regenerate fork (P4); a branch switch moves the head, and with
 *   it the session the stream follows.
 * - A 4401 close goes to sign-in.
 */
export function useLumaThread(rootId: string | undefined, o: LumaThreadOptions = {}): AssistantRuntime {
  const [state, dispatch] = useReducer(step, { tree: null, budget: null })
  const [connection, setConnection] = useState<LumaThreadExtras['connection']>('connecting')
  const [ended, setEnded] = useState<SocketEnd | null>(null)
  const [problem, setProblem] = useState<ApiError | null>(null)
  const [busy, setBusy] = useState(false)
  /** The root this hook created, shown before the thread list reports it as `rootId`. */
  const [createdRoot, setCreatedRoot] = useState<string | null>(null)

  const shown = rootId ?? createdRoot
  const tree = state.tree !== null && state.tree.rootId === shown ? state.tree : null
  const treeRef = useRef(tree)
  treeRef.current = tree
  const optsRef = useRef(o)
  optsRef.current = o
  const session = tree === null ? null : activeSession(tree)

  const refreshBudget = useCallback(() => {
    api<unknown>('/v1/me').then(
      (raw) => dispatch({ t: 'budget', b: decodeMe(raw).budget }),
      () => {},
    )
  }, [])

  useEffect(() => {
    refreshBudget()
  }, [refreshBudget])

  useEffect(() => {
    if (rootId === undefined || treeRef.current?.rootId === rootId) return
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
    return () => {
      live = false
    }
  }, [rootId])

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
        if (why === 'gone') optsRef.current.onGone?.()
      },
    })
    return () => socket.close()
  }, [session, refreshBudget])

  /** Runs one request that may add a message; a failure shows its copy and calls `undo`. */
  const act = useCallback(async (f: () => Promise<Message | undefined>, undo?: () => void) => {
    setProblem(null)
    setBusy(true)
    try {
      const stored = await f()
      if (stored !== undefined) dispatch({ t: 'message', m: stored })
    } catch (e) {
      setProblem(asApiError(e))
      undo?.()
    } finally {
      setBusy(false)
    }
  }, [])

  const runtimeRef = useRef<AssistantRuntime | null>(null)
  const repository = useMemo(() => (tree === null ? EMPTY : toRepository(tree)), [tree])
  const extras = useMemo<LumaThreadExtras>(
    () => ({ kind: 'luma', rootId: shown ?? undefined, tree, connection, ended, problem, budget: state.budget }),
    [shown, tree, connection, ended, problem, state.budget],
  )
  const isNew = rootId === undefined && createdRoot === null

  const runtime = useExternalStoreRuntime<ThreadMessage>({
    messageRepository: repository,
    isRunning: (tree?.running ?? false) || busy,
    isLoading: tree === null && !isNew && problem === null,
    isDisabled: ended !== null,
    extras,
    unstable_capabilities: { copy: true },
    adapters: ADAPTERS,
    onNew: async (m) => {
      const text = textOf(m)
      await act(
        async () => {
          let s = treeRef.current
          if (s === null) {
            const init = optsRef.current.initialize
            if (!isNew || init === undefined) return undefined
            const { remoteId } = await init()
            s = created(remoteId)
            dispatch({ t: 'tree', s })
            setCreatedRoot(remoteId)
          }
          return sendAppended(activeSession(s), m)
        },
        () => runtimeRef.current?.thread.composer.setText(text),
      )
    },
    onEdit: async (m) => {
      const s = treeRef.current
      if (s !== null) await act(() => editAsFork(s, m))
    },
    onReload: async (parentId) => {
      const s = treeRef.current
      if (s !== null) await act(() => regenerateAsFork(s, parentId))
    },
    setMessages: (ms) => dispatch({ t: 'head', ids: ms.map((m) => m.id) }),
    onCancel: async () => {
      const s = treeRef.current
      if (s === null) return
      await interrupt(activeSession(s)).catch((e: unknown) => setProblem(asApiError(e)))
    },
  })
  runtimeRef.current = runtime
  return runtime
}
