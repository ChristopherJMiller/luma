import { useLocation } from 'wouter'
import { Button } from '@/components/ui/button'
import { TooltipProvider } from '@/components/ui/tooltip'
import { SignIn } from '@/pages/SignIn'
import { useMe } from './auth'
import { Shell } from './Shell'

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
