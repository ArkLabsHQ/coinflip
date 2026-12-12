import type { Wallet, VtxoReservation } from '@arkade-os/sdk'

import type { PoolOutpoint } from './fundedPoolTypes'
export interface FundedPoolContext {
  publicKey: string
  network: string
  operatorUrl: string
}

const walletHolds = new WeakMap<Wallet, Map<string, VtxoReservation>>()

export function fundedPoolContextKey(context: FundedPoolContext): string {
  return JSON.stringify([context.publicKey, context.network, context.operatorUrl])
}

export function reserveFundedPoolInput(wallet: Wallet, id: string, outpoint: PoolOutpoint): VtxoReservation {
  return reserveFundedPoolInputs(wallet, id, [outpoint])
}

export function reserveFundedPoolInputs(wallet: Wallet, id: string, outpoints: PoolOutpoint[]): VtxoReservation {
  let holds = walletHolds.get(wallet)
  if (!holds) { holds = new Map(); walletHolds.set(wallet, holds) }
  const existing = holds.get(id)
  if (existing) {
    if (existing.outpoints.length !== outpoints.length || existing.outpoints.some((point, index) =>
      point.txid !== outpoints[index].txid || point.vout !== outpoints[index].vout)) {
      throw new Error('Pool operation hold does not match its saved input')
    }
    return existing
  }
  const hold = wallet.reserveVtxos(outpoints)
  holds.set(id, hold)
  return hold
}

export function releaseFundedPoolInput(wallet: Wallet, id: string): void {
  const holds = walletHolds.get(wallet)
  holds?.get(id)?.release()
  holds?.delete(id)
}

export async function restorePoolHolds(wallet: Wallet, context: FundedPoolContext): Promise<void> {
  const { restorePoolInputRenewalHolds } = await import('./fundedPoolInputRenewal')
  await restorePoolInputRenewalHolds(wallet, context)
  const { restoreBeaconLiquidityHolds } = await import('./beaconLiquidity')
  restoreBeaconLiquidityHolds(wallet, context)
  const { restoreBeaconOrder } = await import('./beaconTable')
  restoreBeaconOrder(wallet, context)
}
