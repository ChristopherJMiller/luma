import { Button } from '@/components/ui/button'
import { loginHref } from '@/app/auth'

/** The sign-in gate: one button to Core's login, which returns here. */
export function SignIn({ path }: { path: string }) {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 p-6 text-center">
      <img src="/icon.svg" alt="" className="size-16" />
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold">Luma</h1>
        <p className="text-muted-foreground text-sm">Luma, powered by Claude</p>
      </div>
      <Button asChild size="lg">
        <a href={loginHref(path)}>Sign in</a>
      </Button>
    </main>
  )
}
