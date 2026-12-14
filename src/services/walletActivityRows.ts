import type { Activity } from '@arkade-os/sdk'
import type { WalletActivityDetails } from './walletActivity'

// A funded order and its returned change form one wallet movement. Keep the
// individual wallet rows intact unless both matched transactions are visible.
export function walletActivityRows(history: readonly Activity[], details: ReadonlyMap<string, WalletActivityDetails>) {
  const sources = new Map<string, Activity>()
  for (const act of history) {
    if (act.amount < 0 && act.txs.length === 1 && act.txs[0].key.arkTxid) sources.set(act.txs[0].key.arkTxid, act)
  }
  const combined = new Set<string>()
  const rows = history.map(act => {
    const detail = details.get(act.id)
    const source = detail?.fundingTxid && sources.get(detail.fundingTxid)
    const original = source && details.get(source.id)
    if (!detail || !source || !original || original.poolId !== detail.poolId || combined.has(source.id) ||
        (original.kind !== 'pool-deposit' && original.kind !== 'pool-withdrawal') ||
        (detail.kind !== original.kind && detail.kind !== 'refund')) return { act, detail }
    const amount = source.amount + act.amount
    if (detail.kind === 'refund' ? amount !== 0 : detail.kind === 'pool-deposit' ? amount >= 0 : amount <= 0) return { act, detail }
    combined.add(source.id)
    const label = detail.kind === 'refund' ? 'Pool transfer refunded' : detail.kind === 'pool-deposit' ? 'Pool deposit' : 'Pool withdrawal'
    return {
      act: { ...act, amount, settled: source.settled && act.settled, txs: [...source.txs, ...act.txs] },
      detail: { ...detail, label },
    }
  })
  return rows.filter(({ act }) => !combined.has(act.id))
}
