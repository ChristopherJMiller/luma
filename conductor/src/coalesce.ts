import type { LinkEvent } from '@luma/protocol'

/** Timers, so tests can drive them. */
export interface Clock {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const realClock: Clock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

/**
 * P24. Text deltas are merged for `flushMs` from the first unsent one, then
 * sent as one; `flush()` sends what is held at once. Nothing is sent empty.
 */
export class DeltaCoalescer {
  private held = ''
  private timer: unknown = null

  constructor(
    private readonly flushMs: number,
    private readonly send: (text: string) => void,
    private readonly clock: Clock = realClock,
  ) {}

  push(text: string): void {
    if (text === '') return
    this.held += text
    if (this.timer === null) {
      this.timer = this.clock.setTimeout(() => {
        this.timer = null
        this.flush()
      }, this.flushMs)
    }
  }

  flush(): void {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer)
      this.timer = null
    }
    if (this.held === '') return
    const text = this.held
    this.held = ''
    this.send(text)
  }
}

/**
 * The host's event path: `text_delta` goes through a DeltaCoalescer, and any
 * other event flushes the held text first, so the link keeps the SDK's order
 * (a turn_result never overtakes its last delta).
 */
export function coalescedEmitter(
  emit: (e: LinkEvent) => void,
  flushMs = 100,
  clock: Clock = realClock,
): { emit(e: LinkEvent): void; flush(): void } {
  const deltas = new DeltaCoalescer(flushMs, (text) => emit({ type: 'text_delta', text }), clock)
  return {
    emit(e) {
      if (e.type === 'text_delta') {
        deltas.push(e.text)
        return
      }
      deltas.flush()
      emit(e)
    },
    flush: () => deltas.flush(),
  }
}
