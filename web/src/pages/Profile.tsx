import { decodeProfile, MAX_PROFILE_BYTES, type MemoryWrite, type Profile as ProfileBody } from '@luma/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, CLIENT_COPY } from '@/app/api'
import { RetentionNote } from '@/components/Disclosure'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { decideWrite, decisionCopy } from '@/runtime/memory'

const PATH = '/v1/memory/profile'
/** C1 answers a save at a stale version with 409; the PWA says it in its own words (Task 24). */
const STALE = 'Changed elsewhere — reload to see the latest'
const bytesOf = (s: string) => new TextEncoder().encode(s).length
const copyOf = (e: unknown) => (e instanceof ApiError ? e.copy : CLIENT_COPY.unknown)

/** A pending write, with Keep and Discard; a forget shows the lines it would remove (S59). */
function PendingWrite({ w, busy, onDecide }: { w: MemoryWrite; busy: boolean; onDecide: (keep: boolean) => void }) {
  return (
    <li className="space-y-2 rounded-lg border px-3 py-2 text-sm">
      <p className="break-words">
        Luma wants to {w.op}: {w.text}
      </p>
      {w.op === 'forget' && w.matched !== null && w.matched.length > 0 ? (
        <div className="text-muted-foreground">
          <span>It would remove:</span>
          <ul aria-label="It would remove" className="ms-4">
            {w.matched.map((line) => (
              <li key={line} className="break-words">
                {line}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="flex gap-2">
        <Button type="button" size="sm" disabled={busy} onClick={() => onDecide(true)}>
          Keep
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onDecide(false)}>
          Discard
        </Button>
      </div>
    </li>
  )
}

/**
 * The profile editor (Task 24, C1 `/v1/memory/profile`): the text Luma knows
 * about the person, saved at the version it was read at; the writes waiting
 * for them; what incognito means; and how long Luma keeps things.
 */
export function Profile() {
  /** What Core last said it holds. */
  const [held, setHeld] = useState<ProfileBody | null>(null)
  const [draft, setDraft] = useState('')
  /** The version a save is made at: the one the draft was read at. */
  const [version, setVersion] = useState(0)
  const [problem, setProblem] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const latest = useRef({ draft, held })
  latest.current = { draft, held }

  /** Takes Core's profile. The draft follows it when forced, or when the person has not edited it. */
  const adopt = useCallback((p: ProfileBody, force: boolean) => {
    const { draft: d, held: h } = latest.current
    if (force || h === null || d === h.content) {
      setDraft(p.content)
      setVersion(p.version)
    }
    setHeld(p)
  }, [])

  const run = useCallback(async (f: () => Promise<void>) => {
    setBusy(true)
    setProblem(null)
    setNote(null)
    try {
      await f()
    } finally {
      setBusy(false)
    }
  }, [])

  const load = useCallback(
    (force: boolean) =>
      run(async () => {
        try {
          adopt(decodeProfile(await api<unknown>(PATH)), force)
        } catch (e) {
          setProblem(copyOf(e))
        }
      }),
    [adopt, run],
  )

  useEffect(() => {
    void load(true)
  }, [load])

  const save = () =>
    run(async () => {
      try {
        adopt(decodeProfile(await api<unknown>(PATH, { method: 'PUT', body: JSON.stringify({ content: draft, version }) })), true)
        setNote('Saved.')
      } catch (e) {
        setProblem(e instanceof ApiError && e.status === 409 ? STALE : copyOf(e))
      }
    })

  const remove = () =>
    run(async () => {
      setConfirming(false)
      try {
        adopt(decodeProfile(await api<unknown>(PATH, { method: 'DELETE' })), true)
        setNote('Deleted.')
      } catch (e) {
        setProblem(copyOf(e))
      }
    })

  const decide = (w: MemoryWrite, keep: boolean) =>
    run(async () => {
      try {
        await decideWrite(w.id, keep)
      } catch (e) {
        setProblem(decisionCopy(e))
        return
      }
      // A kept write changes the profile: read it again. An edited draft stays, at its old version.
      try {
        adopt(decodeProfile(await api<unknown>(PATH)), false)
      } catch (e) {
        setProblem(copyOf(e))
      }
    })

  const bytes = bytesOf(draft)
  const over = bytes > MAX_PROFILE_BYTES
  const pending = held?.pending ?? []

  return (
    <div className="mx-auto w-full max-w-2xl space-y-6 overflow-y-auto p-4">
      <section className="space-y-2">
        <h1 className="text-lg font-semibold">Your profile</h1>
        <p className="text-muted-foreground text-sm">What Luma knows about you. It reads this at the start of each chat.</p>
        <textarea
          aria-label="Your profile"
          className="bg-background min-h-48 w-full rounded-lg border p-3 text-base"
          value={draft}
          disabled={held === null}
          onChange={(e) => {
            setDraft(e.currentTarget.value)
            setNote(null)
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          <span data-counter className={cn('text-muted-foreground me-auto text-sm', over && 'text-destructive')}>
            {bytes} of {MAX_PROFILE_BYTES}
          </span>
          {problem === STALE ? (
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void load(true)}>
              Reload
            </Button>
          ) : null}
          {confirming ? (
            <>
              <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={() => void remove()}>
                Delete everything
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </>
          ) : (
            <Button type="button" variant="ghost" size="sm" disabled={busy || held === null} onClick={() => setConfirming(true)}>
              Delete
            </Button>
          )}
          <Button type="button" size="sm" disabled={busy || over || held === null} onClick={() => void save()}>
            Save
          </Button>
        </div>
        {problem !== null ? (
          <p role="alert" className="text-destructive text-sm">
            {problem}
          </p>
        ) : null}
        {note !== null ? (
          <p role="status" className="text-muted-foreground text-sm">
            {note}
          </p>
        ) : null}
      </section>

      {pending.length > 0 ? (
        <section className="space-y-2">
          <h2 className="font-semibold">Waiting for you</h2>
          <ul aria-label="Waiting for you" className="space-y-2">
            {pending.map((w) => (
              <PendingWrite key={w.id} w={w} busy={busy} onDecide={(keep) => void decide(w, keep)} />
            ))}
          </ul>
        </section>
      ) : null}

      <section className="space-y-2">
        <h2 className="font-semibold">Incognito</h2>
        <p className="text-muted-foreground text-sm">In an Incognito chat, Luma neither reads nor changes this profile.</p>
      </section>

      <section className="space-y-2">
        <h2 className="font-semibold">What Luma keeps</h2>
        <RetentionNote />
      </section>
    </div>
  )
}
