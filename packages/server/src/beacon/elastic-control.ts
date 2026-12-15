import type { ElasticKeeper } from 'arkade-coinflip/dist/beacon-vault.js'

const IDLE_MS = 10 * 60_000
export class ElasticControl implements ElasticKeeper {
  private lastUse = Date.now()
  private manual?: boolean[]
  private loaded?: Promise<void>
  private changing = false
  private message = 'Checking capacity'
  private drainUntil = 0
  constructor(
    private readonly load: () => Promise<boolean[] | undefined>,
    private readonly save: (policy: boolean[] | undefined) => Promise<void>,
    private readonly wake: (lane?: number) => void,
  ) {}
  async ready() {
    this.loaded ??= this.load().then(policy => { this.manual = policy }).catch(error => {
      this.loaded = undefined
      throw error
    })
    await this.loaded
    return this
  }
  targets() {
    const hot = Date.now() - this.lastUse < IDLE_MS
    return this.manual?.slice() ?? [true, true, hot, hot]
  }
  used() {
    const cold = !this.manual && !this.targets()[2]
    this.lastUse = Date.now()
    if (cold) this.wake()
  }
  drain(active: boolean) {
    this.drainUntil = active ? Date.now() + 15_000 : 0
  }
  allows(lane: number) {
    return Date.now() >= this.drainUntil && this.targets()[lane]
  }
  report(message: string, changedLane?: number) {
    this.message = message
    if (changedLane !== undefined) this.wake(changedLane)
  }
  status() {
    return { auto: !this.manual, desired: this.targets(), message: this.message, draining: Date.now() < this.drainUntil }
  }
  async change(mode: unknown, lane: unknown) {
    if (mode !== 'auto' && ((mode !== 'close' && mode !== 'open') ||
        typeof lane !== 'number' || !Number.isInteger(lane) || lane < 0 || lane >= 4)) throw new RangeError('Invalid vault')
    if (this.changing) throw new Error('Scale request in progress')
    this.changing = true
    try {
      await this.ready()
      const desired = mode === 'auto' ? undefined : this.targets()
      if (desired) desired[lane as number] = mode === 'open'
      await this.save(desired)
      this.manual = desired
      this.lastUse = Date.now()
      this.report('Capacity change queued')
      this.wake()
      return this.status()
    } finally { this.changing = false }
  }
}
