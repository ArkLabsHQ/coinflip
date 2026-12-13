import type { IndexerProvider, Wallet } from '@arkade-os/sdk'
import { PoolReads } from './pool-reads'

// Isolate vault maintenance from wallet-owned inputs, including when the same
// wallet sponsors a vault. A lost provider call retains its physical slot.
const owners = new WeakMap<Wallet, { vault: PoolReads; wallet: PoolReads }>()
const requestBudgetMs = 8_000
const scanBudgetMs = 120_000

export function renewalReads(wallet: Wallet, role: 'vault' | 'wallet', key: string, signal?: AbortSignal) {
  let owner = owners.get(wallet)
  if (!owner) {
    owner = { vault: new PoolReads(requestBudgetMs, 16), wallet: new PoolReads(requestBudgetMs, 16) }
    owners.set(wallet, owner)
  }
  const slots = owner[role]
  const deadline = Date.now() + scanBudgetMs
  // Only provider reads go here. Never detach a signature, a storage write
  // or a continuation that could release a reservation or register an intent.
  const read = <T>(method: string, request: () => Promise<T>) =>
    slots.run(key + ':' + method, request, signal, deadline)
  const indexer: Pick<IndexerProvider, 'getVtxos' | 'getVirtualTxs' | 'getCommitmentTx'> = {
    getVtxos: (...args) => read('vtxos', () => wallet.indexerProvider.getVtxos(...args)),
    getVirtualTxs: (...args) => read('txs', () => wallet.indexerProvider.getVirtualTxs(...args)),
    getCommitmentTx: (...args) => read('commitment', () => wallet.indexerProvider.getCommitmentTx(...args)),
  }
  return { read, indexer }
}
export type RenewalReads = ReturnType<typeof renewalReads>
