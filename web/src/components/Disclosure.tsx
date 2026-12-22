/** S20: the mandated footer, exactly. */
export const FOOTER = 'Luma, powered by Claude. You are talking to an AI.'

/** S20, S22: the retention note on the profile page, exactly. No "encrypted": the deploy plan does not verify backup encryption. */
export const RETENTION_NOTE =
  "Deleting a conversation removes it from Luma right away. Copies stay in backups for up to about a month before they expire. Luma sends your messages to Anthropic's API to answer them, and Anthropic keeps them for a limited time under its own data-retention policy. Incognito chats use no memory and are deleted a day after you stop using them."

export function Footer() {
  return <p className="text-muted-foreground px-4 pb-2 text-center text-xs">{FOOTER}</p>
}

export function RetentionNote() {
  return <p className="text-muted-foreground text-sm">{RETENTION_NOTE}</p>
}
