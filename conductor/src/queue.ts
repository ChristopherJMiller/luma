/**
 * A held-open queue for query()'s input (SDK #348): the query reads one user
 * message at a time and waits while it is empty, until `end()`. One reader.
 */
export class AsyncQueue<T> implements AsyncIterable<T>, AsyncIterator<T> {
  private readonly items: T[] = []
  private waiter: ((r: IteratorResult<T>) => void) | null = null
  private ended = false

  get closed(): boolean {
    return this.ended
  }

  push(item: T): void {
    if (this.ended) throw new Error('AsyncQueue: push after end')
    const w = this.waiter
    if (w) {
      this.waiter = null
      w({ value: item, done: false })
    } else {
      this.items.push(item)
    }
  }

  /** No more items; the reader sees the end once the queue is drained. */
  end(): void {
    this.ended = true
    const w = this.waiter
    if (w && this.items.length === 0) {
      this.waiter = null
      w({ value: undefined, done: true })
    }
  }

  next(): Promise<IteratorResult<T>> {
    if (this.items.length > 0) return Promise.resolve({ value: this.items.shift() as T, done: false })
    if (this.ended) return Promise.resolve({ value: undefined, done: true })
    return new Promise((ok) => (this.waiter = ok))
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this
  }
}
