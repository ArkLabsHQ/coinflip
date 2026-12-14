import { EsploraProvider } from '@arkade-os/sdk'

type HistoryRead = ReturnType<EsploraProvider['getTransactions']>

// The SDK shares watchers for identical address sets. A wallet can have
// overlapping sets after a signer rotation, plus an open Activity view.
export class WalletExplorer extends EsploraProvider {
  private readonly history = new Map<string, { next: number; pending?: HistoryRead }>()

  override getTransactions(address: string) {
    const now = performance.now()
    const entry = this.history.get(address) ?? { next: 0 }
    if (entry.pending) return entry.pending.then(txs => structuredClone(txs))
    for (const [key, read] of this.history) {
      if (!read.pending && read.next <= now) this.history.delete(key)
    }
    // Socket fallback can repeat a completed baseline several times in one
    // second. Queue one fresh read for those callers, never a cached result.
    const load = async () => {
      if (entry.next > now) await new Promise(resolve => setTimeout(resolve, Math.ceil(entry.next - now)))
      entry.next = performance.now() + 1000
      return super.getTransactions(address)
    }
    entry.pending = load().finally(() => { delete entry.pending })
    this.history.set(address, entry)
    return entry.pending
  }
}
