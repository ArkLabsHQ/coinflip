/** Route deadlines bound responses. Work that the SDK cannot cancel keeps its slot until it actually finishes. */
export const TABLE_RESPONSE_TIMEOUT_MS = 4000
export const INDEX_RESPONSE_TIMEOUT_MS = 6000

export async function waitForRead<T>(read: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Beacon read response deadline exceeded')), timeoutMs)
  })
  try {
    return await Promise.race([read, deadline])
  } finally {
    clearTimeout(timer)
  }
}

/** Per-pool, read-only work. Never use this for submissions, finalization or journal writes. */
export class PoolReads {
  private active = 0
  private readonly counts = new Map<string, number>()

  constructor(private readonly timeoutMs: number, private readonly limit: number, private readonly perKey = 2) {}

  async run<T>(key: string, read: () => Promise<T>): Promise<T> {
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
    return waitForRead(work(), this.timeoutMs)
  }
}
