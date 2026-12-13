/** Bound a read observer. The SDK may continue its request until its own timeout. */
export async function waitForRead<T>(read: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort!: () => void
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Beacon read response deadline exceeded')), timeoutMs)
    abort = () => reject(signal?.reason)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
  try {
    const value = await Promise.race([read, deadline])
    signal?.throwIfAborted()
    return value
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

/** Per-pool, read-only work. Never use this for submissions, finalization or journal writes. */
export class PoolReads {
  private active = 0
  private readonly counts = new Map<string, number>()

  constructor(private readonly timeoutMs: number, private readonly limit: number, private readonly perKey = 2) {}

  async run<T>(key: string, read: () => Promise<T>, signal?: AbortSignal, deadline = Infinity): Promise<T> {
    signal?.throwIfAborted()
    const budget = Math.min(this.timeoutMs, deadline - Date.now())
    if (budget <= 0) throw new Error('Beacon read response deadline exceeded')
    const count = this.counts.get(key) ?? 0
    if (this.active >= this.limit || count >= this.perKey) throw new Error('Pool reads are busy')
    this.active++
    this.counts.set(key, count + 1)
    const work = async () => {
      try { return await read() }
      finally {
        this.active--
        const remaining = this.counts.get(key)! - 1
        if (remaining) this.counts.set(key, remaining)
        else this.counts.delete(key)
      }
    }
    return waitForRead(work(), budget, signal)
  }
}
