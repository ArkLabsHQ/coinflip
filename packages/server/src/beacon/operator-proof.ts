import type { Drand } from './proof.js'

// Only new genesis and manual resumption consult this gate. The signer may
// support one drand chain even when a batch using the other chain is rejected.
export class OperatorProofGate {
  private readonly unread: Set<string>
  private readonly quicknet = { batches: new Set<string>(), lastRejection: 0 }
  private readonly evmnet = { batches: new Set<string>(), lastRejection: 0 }

  private chain(drand: Drand) { return drand === 'evmnet' ? this.evmnet : this.quicknet }

  constructor(lanes: string[] = [], private readonly discoveryFailed = false) {
    this.unread = new Set(lanes)
  }

  restored(lane: string, lastRejection: number, rejectedAsset?: string, drand?: Drand) {
    if (!Number.isSafeInteger(lastRejection) || lastRejection < 0) throw new Error('Invalid proof rejection time')
    const chain = this.chain(drand)
    chain.lastRejection = Math.max(chain.lastRejection, lastRejection)
    if (rejectedAsset) chain.batches.add(rejectedAsset)
    this.unread.delete(lane)
  }

  reject(asset: string, batch: boolean, drand?: Drand) {
    const chain = this.chain(drand)
    chain.lastRejection = Math.max(chain.lastRejection, Date.now())
    if (batch) chain.batches.add(asset)
    return chain.lastRejection
  }

  recovered(asset: string, drand?: Drand) { this.chain(drand).batches.delete(asset) }
  cutoff(drand?: Drand) { return this.chain(drand).lastRejection }

  status() {
    return {
      complete: !this.discoveryFailed && !this.unread.size,
      rejectedBatches: this.quicknet.batches.size + this.evmnet.batches.size,
      lastRejectedAtMs: Math.max(this.quicknet.lastRejection, this.evmnet.lastRejection),
    }
  }

  chainStatus(drand?: Drand) {
    const chain = this.chain(drand)
    return { complete: this.status().complete, rejectedBatches: chain.batches.size, lastRejectedAtMs: chain.lastRejection }
  }

  accepts(fundedAt: number, drand?: Drand) {
    const age = Date.now() - fundedAt
    const chain = this.chain(drand)
    return this.status().complete && !chain.batches.size && Number.isSafeInteger(fundedAt) &&
      fundedAt > chain.lastRejection && age >= 0 && age <= 15 * 60_000
  }

  assertCurrent(fundedAt: number, drand?: Drand) {
    if (!this.status().complete) throw new Error('Waiting for operator proof history from every pool')
    const label = drand === 'evmnet' ? 'drand evmnet' : 'Quicknet'
    if (this.chain(drand).batches.size) throw new Error('A rejected ' + label + ' batch still needs verified settlement')
    if (!this.accepts(fundedAt, drand)) throw new Error('A fresh ' + label + ' check after the last operator rejection is required')
  }
}
