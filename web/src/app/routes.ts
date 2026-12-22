const CHAT = /^\/c\/([^/]+)$/

/** The conversation a path shows: `/c/<root>`, or undefined for anything else (`/` is a new chat). */
export function threadIdOf(path: string): string | undefined {
  const m = CHAT.exec(path)
  if (m?.[1] === undefined) return undefined
  try {
    return decodeURIComponent(m[1])
  } catch {
    return undefined
  }
}

/** The path that shows a conversation, or a new chat. */
export const pathOf = (threadId: string | undefined) => (threadId === undefined ? '/' : `/c/${encodeURIComponent(threadId)}`)
