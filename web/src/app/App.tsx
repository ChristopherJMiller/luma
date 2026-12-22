import type { Me } from '@luma/protocol'
import { Redirect, Route, Switch, useLocation } from 'wouter'
import { Button } from '@/components/ui/button'
import { TooltipProvider } from '@/components/ui/tooltip'
import { SignIn } from '@/pages/SignIn'
import { useMe } from './auth'

/** The routes: a new chat, a conversation by its root, and the profile. Their pages arrive with Tasks 21–24. */
function Shell({ me }: { me: Me }) {
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="flex items-center gap-2 border-b px-4 py-2">
        <img src="/icon.svg" alt="" className="size-6" />
        <span className="font-semibold">Luma</span>
        <span className="text-muted-foreground ms-auto text-sm">{me.person.display_name}</span>
      </header>
      <main className="flex flex-1 flex-col">
        <Switch>
          <Route path="/">
            <p className="text-muted-foreground m-auto">New chat</p>
          </Route>
          <Route path="/c/:rootId">
            <p className="text-muted-foreground m-auto">Conversation</p>
          </Route>
          <Route path="/profile">
            <p className="text-muted-foreground m-auto">Profile</p>
          </Route>
          <Route>
            <Redirect to="/" />
          </Route>
        </Switch>
      </main>
    </div>
  )
}

export function App() {
  const { me, loading, error, retry } = useMe()
  const [path] = useLocation()
  if (loading) return <div className="min-h-dvh" aria-busy="true" />
  if (error) {
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
        <p>{error.copy}</p>
        <Button variant="outline" onClick={retry}>
          Try again
        </Button>
      </main>
    )
  }
  if (!me) return <SignIn path={path} />
  return (
    <TooltipProvider>
      <Shell me={me} />
    </TooltipProvider>
  )
}
