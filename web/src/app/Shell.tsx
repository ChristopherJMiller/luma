import { AssistantRuntimeProvider } from '@assistant-ui/react'
import type { Me } from '@luma/protocol'
import { MenuIcon, XIcon } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { Link, Redirect, Route, Switch, useLocation } from 'wouter'
import { ThreadList } from '@/components/assistant-ui/elements/thread-list.aui'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { Chat } from '@/pages/Chat'
import { useLumaRuntime } from '@/runtime/useLumaRuntime'
import { pathOf, threadIdOf } from './routes'

/**
 * The signed-in app: the history list beside the chat, and the profile.
 * The URL and the runtime's main thread follow each other: `/c/<root>` shows
 * that root, `/` a new chat, and a pick in the list (or a new chat's first
 * message) moves the URL.
 */
export function Shell({ me }: { me: Me }) {
  const [path, navigate] = useLocation()
  const [listOpen, setListOpen] = useState(false)
  const onProfile = path === '/profile'
  const onThreadIdChange = useCallback(
    (id: string | undefined) => {
      setListOpen(false)
      navigate(pathOf(id))
    },
    [navigate],
  )
  const runtime = useLumaRuntime({ threadId: threadIdOf(path), onThreadIdChange })
  useEffect(() => setListOpen(false), [path])

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <div className="flex h-dvh">
        <aside
          className={cn(
            'bg-background absolute inset-y-0 left-0 z-20 w-72 flex-col border-r p-2 md:static md:flex',
            listOpen ? 'flex' : 'hidden',
          )}
          aria-label="Conversations"
        >
          <ThreadList />
        </aside>
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center gap-2 border-b px-4 py-2">
            <Button type="button" variant="ghost" size="icon" className="md:hidden" aria-label={listOpen ? 'Close conversations' : 'Conversations'} onClick={() => setListOpen(!listOpen)}>
              {listOpen ? <XIcon /> : <MenuIcon />}
            </Button>
            <Link href="/" className="flex items-center gap-2">
              <img src="/icon.svg" alt="" className="size-6" />
              <span className="font-semibold">Luma</span>
            </Link>
            <Link href="/profile" className={cn('text-muted-foreground ms-auto text-sm', onProfile && 'text-foreground')}>
              {me.person.display_name}
            </Link>
          </header>
          <main className="flex min-h-0 flex-1 flex-col">
            <Switch>
              <Route path="/profile">
                <p className="text-muted-foreground m-auto">Profile</p>
              </Route>
              <Route path="/">
                <Chat />
              </Route>
              <Route path="/c/:rootId">
                <Chat />
              </Route>
              <Route>
                <Redirect to="/" />
              </Route>
            </Switch>
          </main>
        </div>
      </div>
    </AssistantRuntimeProvider>
  )
}
