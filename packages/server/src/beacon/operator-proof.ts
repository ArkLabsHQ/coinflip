// One instance per operator deployment. Only new genesis and manual resumption
// consult this gate. A keeper must always be able to finish an existing spend.
export class OperatorProofGate {
  private readonly unread: Set<string>
  private readonly batches = new Set<string>()
  private lastRejection = 0

  constructor(lanes: string[] = [], private readonly discoveryFailed = false) {
    this.unread = new Set(lanes)
  }

  restored(lane: string, lastRejection: number, rejectedAsset?: string) {
    if (!Number.isSafeInteger(lastRejection) || lastRejection < 0) throw new Error('Invalid proof rejection time')
    this.lastRejection = Math.max(this.lastRejection, lastRejection)
    if (rejectedAsset) this.batches.add(rejectedAsset)
    this.unread.delete(lane)
  }

  reject(asset: string, batch: boolean) {
    this.lastRejection = Math.max(this.lastRejection, Date.now())
    if (batch) this.batches.add(asset)
    return this.lastRejection
  }

  recovered(asset: string) {
    this.batches.delete(asset)
  }

  status() {
    return {
      complete: !this.discoveryFailed && !this.unread.size,
      rejectedBatches: this.batches.size,
      lastRejectedAtMs: this.lastRejection,
    }
  }

  accepts(fundedAt: number) {
    const age = Date.now() - fundedAt
    return this.status().complete && !this.batches.size && Number.isSafeInteger(fundedAt) &&
      fundedAt > this.lastRejection && age >= 0 && age <= 15 * 60_000
  }

  assertCurrent(fundedAt: number) {
    if (!this.status().complete) throw new Error('Waiting for operator proof history from every pool')
    if (this.batches.size) throw new Error('A rejected Quicknet batch still needs verified settlement')
    if (!this.accepts(fundedAt)) throw new Error('A fresh Quicknet check after the last operator rejection is required')
  }
}
