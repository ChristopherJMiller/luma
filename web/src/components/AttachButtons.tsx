import { useAui, useAuiState } from '@assistant-ui/react'
import { CameraIcon, ImageIcon, PaperclipIcon } from 'lucide-react'
import { type ComponentType, useRef } from 'react'
import { TooltipIconButton } from '@/components/assistant-ui/elements/tooltip-icon-button'
import { ACCEPT_FILE, ACCEPT_PHOTO, refusalsOf } from '@/runtime/attachments'

interface PickProps {
  label: string
  icon: ComponentType<{ className?: string }>
  accept: string
  capture?: 'environment'
  multiple?: boolean
  onFiles: (files: File[]) => void
}

/** A button that opens the browser's picker for one kind of file. */
function Pick({ label, icon: Icon, accept, capture, multiple = false, onFiles }: PickProps) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <TooltipIconButton tooltip={label} side="top" type="button" className="size-8 rounded-full p-1.5" onClick={() => input.current?.click()}>
        <Icon className="size-5" />
      </TooltipIconButton>
      <input
        ref={input}
        type="file"
        hidden
        accept={accept}
        multiple={multiple}
        {...(capture !== undefined ? { capture } : {})}
        onChange={(e) => {
          onFiles(Array.from(e.currentTarget.files ?? []))
          e.currentTarget.value = ''
        }}
      />
    </>
  )
}

/** Photo, Camera (the back camera on a phone) and File (PDF or text) for the composer (Task 23). */
export function AttachButtons() {
  const aui = useAui()
  const add = (files: File[]) => {
    for (const f of files) void aui.composer().addAttachment(f)
  }
  return (
    <>
      <Pick label="Photo" icon={ImageIcon} accept={ACCEPT_PHOTO} multiple onFiles={add} />
      <Pick label="Camera" icon={CameraIcon} accept={ACCEPT_PHOTO} capture="environment" onFiles={add} />
      <Pick label="File" icon={PaperclipIcon} accept={ACCEPT_FILE} multiple onFiles={add} />
    </>
  )
}

/**
 * Why each refused file was refused, under the composer's attachments.
 * assistant-ui shows it only in a hover tooltip, which a phone never opens.
 */
export function AttachmentRefusals() {
  const lines = useAuiState((s) => refusalsOf(s.composer.attachments).join('\n'))
  if (lines === '') return null
  return (
    <div role="alert" className="text-destructive px-2.5 text-sm">
      {lines.split('\n').map((l) => (
        <p key={l}>{l}</p>
      ))}
    </div>
  )
}
