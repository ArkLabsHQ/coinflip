import type { VirtualCoin } from '@arkade-os/sdk'
import { selectWagerBatch, type WagerCandidate } from '@arkade-os/spellbook/odds'
import { beaconBatchLimits } from './beacon-market'

export type QueuePoint = Pick<VirtualCoin, 'createdAt' | 'txid' | 'vout'>

function fundedAt(point: QueuePoint) {
  const ms = point.createdAt?.getTime()
  return Number.isSafeInteger(ms) && ms > 0 ? ms : Number.MAX_SAFE_INTEGER
}

export function compareFunding(a: QueuePoint, b: QueuePoint) {
  return fundedAt(a) - fundedAt(b) || (a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : a.vout - b.vout)
}

export function planMixedBatch<T extends WagerCandidate & { order: { coin: QueuePoint } }>(
  policy: Parameters<typeof beaconBatchLimits>[0], candidates: readonly T[], navSats: number,
  liquidity?: { lp: { coin: QueuePoint }; navSats: number },
) {
  const ordinary = selectWagerBatch(candidates, beaconBatchLimits(policy, navSats))
  if (liquidity) {
    const mixed = selectWagerBatch(candidates, beaconBatchLimits(policy, liquidity.navSats))
    // Earlier wagers that still fit alongside the LP are not competing with it.
    const displacesOlder = ordinary.some(wager =>
      !mixed.includes(wager) && compareFunding(wager.order.coin, liquidity.lp.coin) < 0)
    if (!displacesOlder) return { wagers: mixed, includeLiquidity: true }
  }
  return { wagers: ordinary, includeLiquidity: false }
}
