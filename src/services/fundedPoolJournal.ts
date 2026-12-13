import type { Wallet, VtxoReservation } from '@arkade-os/sdk'

import type { PoolBootstrapStage } from 'arkade-coinflip/dist/pool-game-vault.js'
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

function assertSameInputs(existing: VtxoReservation, outpoints: PoolOutpoint[]) {
  if (existing.outpoints.length !== outpoints.length || existing.outpoints.some((point, index) =>
    point.txid !== outpoints[index].txid || point.vout !== outpoints[index].vout)) {
    throw new Error('Pool operation hold does not match its saved input')
  }
}

export function reserveFundedPoolInputs(wallet: Wallet, id: string, outpoints: PoolOutpoint[]): VtxoReservation {
  let holds = walletHolds.get(wallet)
  if (!holds) { holds = new Map(); walletHolds.set(wallet, holds) }
  const existing = holds.get(id)
  if (existing) {
    assertSameInputs(existing, outpoints)
    return existing
  }
  const hold = wallet.reserveVtxos(outpoints)
  holds.set(id, hold)
  return hold
}

export function releaseFundedPoolInput(wallet: Wallet, id: string, expected?: VtxoReservation): void {
  const holds = walletHolds.get(wallet)
  if (expected && holds?.get(id) !== expected) return
  holds?.get(id)?.release()
  holds?.delete(id)
  journalHolds.get(wallet)?.delete(id)
}

type Stage = Pick<PoolBootstrapStage, 'arkTxid' | 'inputOutpoints' | 'confirmed'>
export type SavedStage = { key: string; stage: Stage }

const readers = new WeakMap<Wallet, () => SavedStage[]>()
const terminalRenewals = new WeakMap<Wallet, () => Promise<void>>()
const journalHolds = new WeakMap<Wallet, Set<string>>()
const funding = new WeakMap<Wallet, Set<string>>()

export function stageId(key: string, stage: Stage) {
  return key + ':' + stage.arkTxid
}

export function holdSavedStage(wallet: Wallet, key: string, stage: Stage) {
  const id = stageId(key, stage)
  reserveFundedPoolInputs(wallet, id, stage.inputOutpoints)
  let ids = journalHolds.get(wallet)
  if (!ids) { ids = new Set(); journalHolds.set(wallet, ids) }
  ids.add(id)
  return id
}

// The library temporarily owns the SDK reservation from selection through
// submission. Don't try to acquire it again on a tab refresh during that call.
export async function stageWithWalletHold<T>(wallet: Wallet, key: string, stage: () => Promise<T>) {
  let keys = funding.get(wallet)
  if (!keys) { keys = new Set(); funding.set(wallet, keys) }
  if (keys.has(key)) throw new Error('Pool funding is already running')
  keys.add(key)
  try { return await stage() }
  finally { keys.delete(key) }
}

// Never act on an event payload or a snapshot taken before an await. Validate
// both journals before releasing any SDK reservation. The transaction ID scopes
// delayed cleanup to the exact generation that created it.
export function reconcilePoolHolds(wallet: Wallet) {
  const read = readers.get(wallet)
  if (!read) return
  const next = new Map<string, SavedStage>()
  for (const entry of read()) {
    const { key, stage } = entry
    if (funding.get(wallet)?.has(key)) continue
    const id = stageId(key, stage)
    const existing = walletHolds.get(wallet)?.get(id)
    if (existing) assertSameInputs(existing, stage.inputOutpoints)
    if (stage.confirmed !== true) next.set(id, entry)
  }
  for (const id of journalHolds.get(wallet) ?? []) {
    if (!next.has(id)) releaseFundedPoolInput(wallet, id)
  }
  for (const { key, stage } of next.values()) holdSavedStage(wallet, key, stage)
}

// IndexedDB writes from another tab do not fire a storage event. Only wallets
// holding a renewal need to wait for the local terminal records before a scan.
export async function refreshPoolHolds(wallet: Wallet) {
  const handles = walletHolds.get(wallet)
  if (handles && [...handles.keys()].some(id => id.startsWith('wallet-renew:'))) {
    await terminalRenewals.get(wallet)?.()
  }
  reconcilePoolHolds(wallet)
}

export async function restorePoolHolds(wallet: Wallet, context: FundedPoolContext): Promise<void> {
  const { restorePoolInputRenewalHolds, releaseTerminalRenewals } = await import('./fundedPoolInputRenewal')
  await restorePoolInputRenewalHolds(wallet, context)
  const { savedLiquidityStages } = await import('./beaconLiquidity')
  const { savedWagerStages } = await import('./beaconTable')
  terminalRenewals.set(wallet, async () => { await releaseTerminalRenewals(wallet, context) })
  readers.set(wallet, () => [...savedLiquidityStages(context), ...savedWagerStages(context)])
  reconcilePoolHolds(wallet)
}
