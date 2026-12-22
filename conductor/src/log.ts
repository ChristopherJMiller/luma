import pino, { type DestinationStream, type Logger } from 'pino'

/**
 * The conductor's logger: JSON lines of level, time, msg and metadata, with
 * no pid or hostname. Metadata only (CLAUDE.md rule 7): ids, tool names,
 * statuses, codes and durations, never message text, memory or tool input.
 */
export function newLogger(dest?: DestinationStream): Logger {
  return dest ? pino({ base: null }, dest) : pino({ base: null })
}
