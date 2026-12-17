import { Extension, Transaction, arkade, isVtxoSpent, type Wallet } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { availablePoolInputs, claimPoolInputs, liquidityJournalKey, liquidityJournalKeys, stageWriter, walletInputOwner } from './poolInputClaims'
import { guardJournal } from './guardJournal'
import { ownedPayoutScripts } from './payoutScripts'
import { liquidityOrderContract, recoverLiquidityOutcome, refundLiquidityOrder, stageLiquidityOrder } from 'arkade-coinflip/liquidity-input'
import { decodeLiquidityOrder, encodeLiquidityOrder, LIQUIDITY_ORDER_PACKET } from 'arkade-coinflip/liquidity-order'
import { MAX_BEACON_FUNDING_INPUTS } from 'arkade-coinflip/beacon-vault'
import {
  buildPoolShareCashRelease, poolInputPolicy, signPoolWalletStage, submitPoolWalletStage,
  type PoolBootstrapStage, type PoolGameDescriptor,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import { holdSavedStage, refreshPoolHolds, releaseFundedPoolInput, stageWithWalletHold, type FundedPoolContext, type SavedStage } from './fundedPoolJournal'

interface Journal {
  version: 2
  stage: PoolBootstrapStage
  collect?: string
  cashRelease?: PoolBootstrapStage
}

export type QueuedLiquidity = {
  revision: string
  kind: 'deposit' | 'withdraw'
  cashOnly?: true
  partialFill?: true
  orderTxid: string
  expires: number
  confirmed: boolean
  amount: string
  minimum: string
  cashRelease?: boolean
}

export type LiquidityOutcome = {
  txid: string
  refunded: boolean
  partial?: { burnShares: bigint; returnedShares: bigint; payoutSats: bigint }
}
type Context = { wallet: Wallet; client: arkade.Arkade; descriptor: PoolGameDescriptor; key: string; record: ReturnType<typeof guardJournal> }
export type ShareLotOutpoint = { txid: string; vout: number }

const decode = (value: string) => Transaction.fromPSBT(base64.decode(value))
const samePoint = (a: { txid: string; vout: number }, b: { txid: string; vout: number }) => a.txid === b.txid && a.vout === b.vout
const seconds = () => Math.floor(Date.now() / 1000)
const active = new Set<string>()

async function indexedCoin(wallet: Wallet, point: { txid: string; vout: number }) {
  const { vtxos } = await wallet.indexerProvider.getVtxos({ outpoints: [point], spendableOnly: false })
  return vtxos.find(value => samePoint(value, point))
}

type VaultKey = Pick<PoolGameDescriptor, 'network' | 'controlAssetId'>
async function operationKey(wallet: Wallet, descriptor: VaultKey) {
  return liquidityJournalKey(descriptor.network, descriptor.controlAssetId, hex.encode(await wallet.identity.xOnlyPublicKey()))
}

async function exclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const guarded = async () => {
    if (active.has(key)) throw new Error('A liquidity operation is already in progress')
    active.add(key)
    try { return await operation() }
    finally { active.delete(key) }
  }
  return globalThis.navigator?.locks ? navigator.locks.request(key, { ifAvailable: true }, lock => {
    if (!lock) throw new Error('A liquidity operation is already in progress in this browser')
    return guarded()
  }) : guarded()
}

function load(key: string, saved = localStorage.getItem(key)): Journal | undefined {
  if (!saved) return undefined
  const journal = JSON.parse(saved) as Journal
  if (!journal.stage || journal.version !== 2) throw new Error('Invalid saved liquidity request')
  return journal
}

function holdInput(wallet: Wallet, key: string, stage: PoolBootstrapStage): string {
  if (!stage.inputOutpoints.length || stage.inputOutpoints.length > MAX_BEACON_FUNDING_INPUTS) throw new Error('Invalid liquidity wallet inputs')
  return holdSavedStage(wallet, key, stage)
}

export function savedLiquidityStages(context: FundedPoolContext) {
  const stages: SavedStage[] = []
  for (const key of liquidityJournalKeys(context)) {
    const journal = load(key)
    if (!journal) continue
    for (const stage of [journal.stage, journal.cashRelease]) {
      if (!stage) continue
      const points = stage.inputOutpoints
      if (!/^[0-9a-f]{64}$/.test(stage.arkTxid) || !Array.isArray(points) || !points.length || points.length > MAX_BEACON_FUNDING_INPUTS ||
          points.some(p => !p || !/^[0-9a-f]{64}$/.test(p.txid) || !Number.isSafeInteger(p.vout) || p.vout < 0) ||
          new Set(points.map(p => p.txid + ':' + p.vout)).size !== points.length) throw new Error('Invalid liquidity wallet inputs')
      stages.push({ key, stage })
    }
  }
  return stages
}

// Include wallet, network, vault and every persisted stage. The view receives
// only a digest. It never needs a copy of the signed transactions.
async function revisionOf(key: string, raw: string) {
  const bytes = new TextEncoder().encode(key + '\n' + raw)
  return hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
}

const changed = 'The saved transfer changed. Review the current request before continuing.'

export async function captureLiquidityRequest(wallet: Wallet, descriptor: PoolGameDescriptor, expected: string) {
  const key = await operationKey(wallet, descriptor)
  const raw = localStorage.getItem(key)
  if (!raw || !expected || await revisionOf(key, raw) !== expected || localStorage.getItem(key) !== raw) throw new Error(changed)
  return () => localStorage.getItem(key) === raw
}

export async function pendingVaultLiquidity(wallet: Wallet, descriptor: VaultKey): Promise<boolean> {
  return localStorage.getItem(await operationKey(wallet, descriptor)) !== null
}

export function spendablePoolCoins(wallet: Wallet) {
  return wallet.getSpendableVtxos({ withRecoverable: false, requireSynced: true, genericallySpendableOnly: true })
}

// Elastic may need four successive merges before the final LP transaction.
// The signed deadline bounds the wait even if a game never settles.
export const LIQUIDITY_WINDOW_SECONDS = 120

export async function vaultLiquidityCoins(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor,
  readCoins = () => spendablePoolCoins(wallet)) {
  const available = await readCoins()
  const now = Date.now()
  // stageLiquidityOrder requires an extra minute of input lifetime past expiry.
  const horizon = now + (poolInputPolicy(client).minTTL + LIQUIDITY_WINDOW_SECONDS + 60) * 1000
  const timed = available.filter(coin => !isVtxoSpent(coin) && !coin.isSwept && !coin.isUnrolled &&
    coin.expiresAtHeight === undefined && coin.expiresAt && coin.expiresAt.getTime() > now)
  const fresh = timed.filter(coin => coin.expiresAt!.getTime() >= horizon)
  const renewable = timed.filter(coin => !coin.assets?.length && coin.expiresAt!.getTime() < horizon)
  const plainCoins = fresh.filter(coin => !coin.assets?.length).sort((a, b) => a.value - b.value)
  const shareLots = timed.filter(coin => coin.assets?.length === 1 && coin.assets[0].assetId === descriptor.shareAssetId)
    .sort((a, b) => {
      const difference = b.assets![0].amount - a.assets![0].amount
      return difference === 0n ? a.txid.localeCompare(b.txid) || a.vout - b.vout : difference > 0n ? 1 : -1
    })
  const shareCoins = shareLots.filter(coin => coin.expiresAt!.getTime() >= horizon)
  const agingShareCoins = shareLots.filter(coin => coin.expiresAt!.getTime() < horizon)
  return { plainCoins, renewable, shareCoins, agingShareCoins, largestShareLot: shareCoins[0]?.assets?.[0].amount ?? 0n }
}

async function releaseShareCash(ctx: Context, journal: Journal, txid: string): Promise<void> {
  const { wallet, descriptor, client, key } = ctx
  if (!journal.cashRelease) {
    const point = { txid, vout: 1 }
    const indexed = await indexedCoin(wallet, point)
    if (!indexed) throw new Error('Liquidity confirmed. Waiting for the wallet change output to be indexed')
    if (indexed.value < 660 || indexed.assets?.length !== 1 || indexed.assets[0].assetId !== descriptor.shareAssetId || isVtxoSpent(indexed)) return
    let coin
    for (let attempt = 0; attempt < 8 && !coin; attempt++) {
      coin = (await wallet.getVtxos({ withRecoverable: false })).find(item => samePoint(item, point))
      if (!coin) await new Promise(resolve => setTimeout(resolve, 250))
    }
    if (!coin) throw new Error('Liquidity was applied. Share change is waiting for wallet sync')
    ctx.record.assertCurrent()
    const built = buildPoolShareCashRelease(coin, descriptor.shareAssetId, client.checkpoint)
    journal.cashRelease = await signPoolWalletStage(wallet, built)
    await claimPoolInputs(await walletInputOwner(wallet), journal.cashRelease.inputOutpoints, () => ctx.record.save(journal))
  }
  const stage = journal.cashRelease
  const hold = holdInput(wallet, key, stage)
  await submitPoolWalletStage(wallet, stage, async next => {
    journal.cashRelease = next
    ctx.record.save(journal)
  }, ctx.record.assertCurrent)
  releaseFundedPoolInput(wallet, hold)
}

function requestTerms(stage: PoolBootstrapStage) {
  const tx = decode(stage.arkTx)
  const packet = Extension.fromTx(tx).getPacketByType(LIQUIDITY_ORDER_PACKET)?.serialize()
  if (!packet || tx.id !== stage.arkTxid || !stage.inputOutpoints.length || stage.inputOutpoints.length > MAX_BEACON_FUNDING_INPUTS ||
      stage.inputOutpoints.length !== tx.inputsLength || stage.checkpointTxs.length !== tx.inputsLength) {
    throw new Error('Invalid saved liquidity request')
  }
  return decodeLiquidityOrder(packet)
}

function summary(journal: Journal, revision: string): QueuedLiquidity {
  const { kind, expires, amount, minimum, cashOnly, partialFill } = requestTerms(journal.stage)
  return { revision, kind, expires, amount: String(amount), minimum: String(minimum),
    ...(cashOnly && { cashOnly }),
    ...(partialFill && { partialFill }),
    orderTxid: journal.stage.arkTxid, confirmed: journal.stage.confirmed === true,
    ...(journal.collect ? { cashRelease: true } : {}) }
}

export async function readLiquidityRequest(wallet: Wallet, descriptor: PoolGameDescriptor) {
  const key = await operationKey(wallet, descriptor)
  const raw = localStorage.getItem(key)
  if (!raw) return
  const journal = load(key, raw)!
  const revision = await revisionOf(key, raw)
  return { revision, order: summary(journal, revision) }
}

export async function queueVaultLiquidity(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor,
  kind: QueuedLiquidity['kind'], amount: bigint, minimum: bigint, shareLot?: ShareLotOutpoint, mode?: true | 'partial'): Promise<QueuedLiquidity> {
  const key = await operationKey(wallet, descriptor)
  return exclusive(key, async () => {
    if (load(key)) throw new Error('Recover the pending liquidity operation before starting another')
    const record = guardJournal(key, null, changed)
    const owner = await walletInputOwner(wallet)
    await refreshPoolHolds(wallet)
    const available = await availablePoolInputs(owner)
    let saved: Journal | undefined
    const persist = stageWriter(owner, stage => {
      const next: Journal = { version: 2, stage }
      record.save(next)
      saved = next
    })
    try {
      await stageWithWalletHold(wallet, key, () =>
        stageLiquidityOrder(wallet, client, descriptor, kind, amount, minimum, persist,
          LIQUIDITY_WINDOW_SECONDS, shareLot, record.assertCurrent, available, mode))
      if (!saved) throw new Error('Missing liquidity funding transaction')
      return summary(saved, await revisionOf(key, JSON.stringify(saved)))
    } finally {
      // The staging call owns the reservations until it unwinds.
      if (saved && !saved.stage.confirmed) holdInput(wallet, key, saved.stage)
    }
  })
}

async function resolveQueued(ctx: Context, journal: Journal, observation?: { raw: string; signal: AbortSignal }): Promise<LiquidityOutcome | undefined> {
  const { wallet, client, descriptor, key } = ctx
  const { stage } = journal, terms = requestTerms(stage)
  const script = '5120' + hex.encode(terms.payout), tx = decode(stage.arkTx)
  const scripts = await ownedPayoutScripts(wallet)
  if (wallet.network.name !== descriptor.network || client.network.name !== descriptor.network ||
      !scripts.has(script) ||
      hex.encode(tx.getOutput(0).script!) !== hex.encode(liquidityOrderContract(client, descriptor).pkScript) ||
      hex.encode(decode(stage.checkpointTxs[0]).getInput(0).witnessUtxo!.script) !== script ||
      (tx.outputsLength !== 3 && (tx.outputsLength !== 4 || hex.encode(tx.getOutput(1).script!) !== script))) {
    throw new Error('Liquidity request does not match this wallet and vault')
  }
  if (!stage.confirmed) {
    if (observation) return
    ctx.record.assertCurrent()
    const hold = holdInput(wallet, key, stage)
    if (!stage.submitted && terms.expires <= seconds()) {
      releaseFundedPoolInput(wallet, hold)
      ctx.record.remove()
      return
    }
    await submitPoolWalletStage(wallet, stage, async next => {
      journal.stage = next
      ctx.record.save(journal)
    }, ctx.record.assertCurrent)
    releaseFundedPoolInput(wallet, hold)
  }
  const check = () => recoverLiquidityOutcome(client, descriptor, stage.arkTxid)
  let result = await check()
  if (!result && !observation && terms.expires <= seconds()) {
    await refundLiquidityOrder(client, descriptor, stage.arkTxid, undefined, ctx.record.assertCurrent)
    result = await check()
  }
  if (!result) return
  const { txid, refunded, order, memberShares, memberSats } = result
  if (hex.encode(encodeLiquidityOrder(order)) !== hex.encode(encodeLiquidityOrder(terms))) throw new Error('Liquidity terms changed')
  const collect = !refunded && order.kind === 'withdraw' && memberShares > 0n && memberSats >= 660n
  const partial = !refunded && order.partialFill && result.burnShares !== undefined
    ? { burnShares: result.burnShares, returnedShares: memberShares, payoutSats: memberSats - tx.getOutput(0).amount! }
    : undefined
  const finish = async () => {
    if (observation && (observation.signal.aborted || localStorage.getItem(key) !== observation.raw)) return
    ctx.record.assertCurrent()
    if (collect) {
      if (!journal.collect) {
        ctx.record.save({ ...journal, collect: txid })
        return
      }
      if (observation) return
      if (journal.collect !== txid) throw new Error('Withdrawal transaction changed')
      await releaseShareCash(ctx, journal, txid)
    }
    ctx.record.remove()
    return { txid, refunded, ...(partial && { partial }) }
  }
  return observation ? exclusive(key, finish) : finish()
}

export async function checkVaultLiquidity(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor,
  signal: AbortSignal, current?: () => boolean) {
  const key = await operationKey(wallet, descriptor), raw = localStorage.getItem(key)
  if (!raw || signal.aborted || (current && !current())) return
  const journal = load(key, raw)
  if (journal?.stage.confirmed && !journal.collect) {
    return resolveQueued({ wallet, client, descriptor, key, record: guardJournal(key, raw, changed) }, journal, { raw, signal })
  }
}

export async function recoverVaultLiquidity(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor,
  current?: () => boolean): Promise<LiquidityOutcome | undefined> {
  const key = await operationKey(wallet, descriptor)
  return exclusive(key, async () => {
    if (current && !current()) throw new Error(changed)
    const raw = localStorage.getItem(key)
    const journal = load(key, raw)
    if (!journal) return undefined
    const ctx = { wallet, client, descriptor, key, record: guardJournal(key, raw, changed) }
    return resolveQueued(ctx, journal)
  })
}
