import { useAuiState } from '@assistant-ui/react'
import { useEffect, useState } from 'react'
import { notices, RECONNECTING_AFTER_MS } from '@/runtime/notices'
import { isLumaExtras } from '@/runtime/useLumaThread'

/** The stream's state and errors above the thread, as C3 copy. */
export function ThreadNotices() {
  const extras = useAuiState((s) => s.thread.extras)
  const connection = isLumaExtras(extras) ? extras.connection : 'connecting'
  const [long, setLong] = useState(false)
  useEffect(() => {
    setLong(false)
    if (connection !== 'reconnecting') return
    const t = setTimeout(() => setLong(true), RECONNECTING_AFTER_MS)
    return () => clearTimeout(t)
  }, [connection])
  if (!isLumaExtras(extras)) return null
  const lines = notices(extras, long)
  if (lines.length === 0) return null
  return (
    <div role="status" className="bg-muted text-muted-foreground mx-auto mt-2 flex w-full max-w-[44rem] flex-col gap-1 rounded-md px-3 py-2 text-sm">
      {lines.map((l) => (
        <p key={l}>{l}</p>
      ))}
    </div>
  )
}
