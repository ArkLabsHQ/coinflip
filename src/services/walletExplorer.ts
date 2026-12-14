import { EsploraProvider } from '@arkade-os/sdk'

// The SDK shares watchers for identical address sets. A wallet can have
// overlapping sets after a signer rotation, plus an open Activity view.
export class WalletExplorer extends EsploraProvider {
  private readonly history = new Map<string, ReturnType<EsploraProvider['getTransactions']>>()

  override getTransactions(address: string) {
    const ongoing = this.history.get(address)
    if (ongoing) return ongoing.then(txs => structuredClone(txs))
    const request = super.getTransactions(address).finally(() => this.history.delete(address))
    this.history.set(address, request)
    return request
  }
}
