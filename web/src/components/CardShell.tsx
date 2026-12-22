import { XCircleIcon } from 'lucide-react'
import type { ComponentType, ReactNode } from 'react'
import { cn } from '@/lib/utils'

/**
 * The frame of a tool card: an icon, then the card's lines. A running tool
 * is `aria-busy`; a failed one shows a red mark, labelled for screen
 * readers, beside the same copy.
 */
export function CardShell({ icon: Icon, running = false, failed = false, children }: { icon: ComponentType<{ className?: string }>; running?: boolean; failed?: boolean; children: ReactNode }) {
  return (
    <div
      className={cn('aui-tool-card my-2 flex w-full items-start gap-2 rounded-lg border px-3 py-2 text-sm', running && 'animate-pulse motion-reduce:animate-none')}
      aria-busy={running ? true : undefined}
    >
      <span aria-hidden className="text-muted-foreground mt-0.5 shrink-0">
        <Icon className="size-4" />
      </span>
      <div className="min-w-0 flex-1 space-y-1.5">{children}</div>
      {failed ? (
        <span role="img" aria-label="Failed" className="text-destructive mt-0.5 shrink-0">
          <XCircleIcon className="size-4" />
        </span>
      ) : null}
    </div>
  )
}
