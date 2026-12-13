import { RestIndexerProvider } from '@arkade-os/sdk'

// The SDK shares identical in-flight VTXO reads until the full JSON body arrives.
// Keep coalescing bursts, but give later recovery probes their own HTTP request.
export class PoolIndexer extends RestIndexerProvider {
  private bucket?: { until: number; reader: RestIndexerProvider }

  override getVtxos(opts?: Parameters<RestIndexerProvider['getVtxos']>[0]) {
    const now = performance.now()
    if (!this.bucket || now >= this.bucket.until || this.bucket.reader.serverUrl !== this.serverUrl) {
      this.bucket = { until: now + 1_000, reader: new RestIndexerProvider(this.serverUrl) }
    }
    return this.bucket.reader.getVtxos(opts)
  }
}
