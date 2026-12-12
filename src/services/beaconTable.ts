import { arkade, ArkAddress, DefaultContractHandler, DelegateContractHandler, ExecutorContractHandler, type Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { timeOfRound } from '@arkade-os/spellbook/quicknet'
import {
  beaconOrderContract, createBeaconReceiptReader, executeBeaconStep, gameForBet, MAX_BEACON_FUNDING_INPUTS, maxBeaconStake, MIN_STAKE, recoverBeaconReceipt, refundExpiredBeaconOrder, settlementDelayed, stageBeaconOrder, verifyFlipReceipt,
  type BeaconAdmission, type BeaconSettlementAttempt, type BeaconSettlementIssue, type FlipReceipt, type Side,
} from 'arkade-coinflip/beacon-vault'
import {
  createPoolGameVault, readPoolSnapshot, submitPoolWalletStage, verifyPoolBootstrap,
  type PoolBootstrapStage, type PoolGameDescriptor, type PoolGameSnapshot,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import {
  depositVaultLiquidity, pendingVaultLiquidity, recoverVaultLiquidity, vaultLiquidityCoins, withdrawVaultLiquidity, type ShareLotOutpoint,
} from './beaconLiquidity'
import { nextReceiptCheckMs, scanBeaconQueue, shouldAssistQueue } from './beaconQueue'
import { readWagerHistory, rememberWager, wagerHistoryKey } from './wagerHistory'
import { releaseFundedPoolInput, reserveFundedPoolInputs, type FundedPoolContext } from './fundedPoolJournal'

export type { BeaconAdmission, FlipReceipt }
type ShareLot = ShareLotOutpoint & { shares: bigint; ready: boolean }
export interface TableStatus {
  poolHead?: string
  available: boolean
  settlementDelayed?: boolean
  draw?: { round: number; admittedAt?: number; issue?: BeaconSettlementIssue; delayed: boolean }
  missingSnapshot?: 'unconfigured' | 'offline' | 'indexing'
  reason?: string
  navSats: number
  supply: bigint
  shareLots: ShareLot[]
  minStakeSats: number
  maxStakeSats: number
  maxStakeBps?: number
  edgeBps: number
  depositFeeBps: number
  withdrawalFeeBps: number
  busy: boolean
  shareAssetId: string
  expiresAt?: number
  /** Public candidates only. Check the draw and edge before displaying any result. */
  recent: FlipReceipt[]
  funding?: { fresh: number[]; renewable: number[] }
  pending?: string
  liquidityPending?: boolean
}
interface PublicState {
  settlementIssue?: BeaconSettlementIssue
  status?: 'unconfigured' | 'ready' | 'busy' | 'delayed' | 'unavailable'
  descriptor: PoolGameDescriptor | null
  snapshot: PoolGameSnapshot | null
  recent: FlipReceipt[]
}
interface SavedOrder { descriptor: PoolGameDescriptor; stage: PoolBootstrapStage }
const prefix = 'coinflip:beacon-order:v1:'
const active = new Set<string>()
const table = new WeakMap<Wallet, PoolGameDescriptor>()
const unavailable: TableStatus = { available: false, navSats: 0, supply: 0n, shareLots: [], minStakeSats: MIN_STAKE,
  maxStakeSats: 0, edgeBps: 0, depositFeeBps: 0, withdrawalFeeBps: 0, busy: false, shareAssetId: '', recent: [] }

async function orderKey(wallet: Wallet) {
  return prefix + wallet.network.name + ':' + hex.encode(await wallet.identity.xOnlyPublicKey())
}
function saved(key: string, raw = localStorage.getItem(key)): SavedOrder | undefined {
  if (!raw) return
  const order = JSON.parse(raw) as SavedOrder
  if (order?.descriptor?.beacon && order.descriptor.beacon.games !== 2) return
  const inputs = order?.stage?.inputOutpoints
  if (order?.descriptor?.beacon?.games !== 2 || !/^[0-9a-f]{64}$/.test(order.stage?.arkTxid) || !Array.isArray(inputs) ||
      inputs.length < 1 || inputs.length > MAX_BEACON_FUNDING_INPUTS ||
      inputs.some(point => !point || !/^[0-9a-f]{64}$/.test(point.txid) || !Number.isSafeInteger(point.vout) || point.vout < 0) ||
      new Set(inputs.map(point => `${point.txid}:${point.vout}`)).size !== inputs.length) {
    throw new Error('Saved wager needs recovery. Keep this browser profile.')
  }
  return order
}
function cachedVault(raw: string | null): PoolGameDescriptor | undefined {
  try {
    const descriptor = JSON.parse(raw ?? 'null') as PoolGameDescriptor | null
    if (descriptor?.beacon?.games === 2 && typeof descriptor.controlAssetId === 'string') return descriptor
  } catch { /* An unreadable descriptor cannot be used for recovery. */ }
}
function writeVaultCache(entry: string, raw: string): boolean {
  try {
    if (localStorage.getItem(entry) !== raw) localStorage.setItem(entry, raw)
    return true
  } catch { return false }
}
function completeWager(key: string, order: SavedOrder) {
  const { descriptor, stage } = order
  writeVaultCache(`${key}:vault:${descriptor.controlAssetId}`, JSON.stringify(descriptor))
  rememberWager(key, stage.arkTxid)
  localStorage.removeItem(key)
}
export function restoreBeaconOrder(wallet: Wallet, context: FundedPoolContext) {
  const key = prefix + context.network + ':' + context.publicKey
  const order = saved(key)
  if (order && !order.stage.confirmed) reserveFundedPoolInputs(wallet, key, order.stage.inputOutpoints)
}
async function connect(wallet: Wallet) {
  return arkade.Arkade.connect({ arkade: wallet.arkProvider, indexer: wallet.indexerProvider, network: wallet.network })
}
function readableReceipt(receipt: FlipReceipt) {
  if (!receipt || !/^[0-9a-f]{64}$/.test(receipt.orderTxid) ||
    ![receipt.round, receipt.stakeSats, receipt.payoutSats, receipt.slot, receipt.edgeBps].every(Number.isSafeInteger)) return false
  if (!Number.isInteger(receipt.roll) || receipt.roll < 0 || receipt.roll > 63) return false
  try { gameForBet(receipt.code); return true } catch { return false }
}

async function publicState(): Promise<PublicState> {
  const response = await fetch((process.env.VUE_APP_API_URL || '') + '/api/beacon', { signal: AbortSignal.timeout(8000), cache: 'no-store' })
  if (!response.ok || !response.headers.get('content-type')?.includes('json')) throw new Error('The beacon table is offline.')
  return response.json()
}
export async function readTable(wallet?: Wallet): Promise<TableStatus> {
  const key = wallet && await orderKey(wallet)
  const pending = key ? saved(key)?.stage.arkTxid : undefined
  const cached = key ? localStorage.getItem(key + ':vault') : null
  const known = cachedVault(cached)
  let state: PublicState, direct = false
  try { state = await publicState() } catch (error) {
    if (!known) {
      if (!pending) throw error
      return { ...unavailable, pending, missingSnapshot: 'offline', reason: 'Table offline. You can still recover your wager.' }
    }
    state = { descriptor: null, snapshot: null, recent: [] }
  }
  if (wallet && known && known.network === wallet.network.name &&
      (state.descriptor?.beacon?.games !== 2 || (state.descriptor.controlAssetId !== known.controlAssetId &&
        (await pendingVaultLiquidity(wallet, known) || (await wallet.getVtxos()).some(coin =>
          coin.assets?.some(asset => asset.assetId === known.shareAssetId)))))) {
    state = { descriptor: known, snapshot: null, recent: [] }
    direct = true
  }
  const { descriptor, recent } = state
  if (descriptor?.beacon?.games !== 2) {
    if (!descriptor && state.status === 'unconfigured') {
      return { ...unavailable, pending, missingSnapshot: 'unconfigured', reason: 'The Arcade pool is waiting for its initial funding.' }
    }
    return { ...unavailable, pending, reason: 'No Arcade vault is open on this network.' }
  }
  let funding: TableStatus['funding']
  const shareLots: ShareLot[] = []
  let snapshot = state.snapshot, liquidityPending = false
  if (wallet) {
    const client = await connect(wallet)
    try {
      if (descriptor.network !== wallet.network.name) throw new Error('Select the vault’s network to play.')
      const contract = createPoolGameVault(client, descriptor)
      const prior = table.get(wallet)
      if (!prior || JSON.stringify(prior) !== JSON.stringify(descriptor)) {
        await verifyPoolBootstrap(contract, descriptor, wallet.indexerProvider)
      }
      const [indexed, coins] = await Promise.all([
        readPoolSnapshot(contract, descriptor, wallet.indexerProvider),
        vaultLiquidityCoins(wallet, client, descriptor),
      ])
      snapshot = indexed ?? null
      for (const [lots, ready] of [[coins.shareCoins, true], [coins.agingShareCoins, false]] as const) {
        for (const { txid, vout, assets } of lots) shareLots.push({ txid, vout, shares: assets![0].amount, ready })
      }
      funding = { fresh: coins.plainCoins.map(c => c.value), renewable: coins.renewable.map(c => c.value) }
      liquidityPending = await pendingVaultLiquidity(wallet, descriptor)
      table.set(wallet, descriptor)
      if (key) {
        const entry = key + ':vault', raw = JSON.stringify(descriptor)
        if (snapshot && raw !== cached) {
          const previous = known?.network === descriptor.network && known.controlAssetId !== descriptor.controlAssetId ? known : undefined
          if (!previous || writeVaultCache(`${entry}:${previous.controlAssetId}`, JSON.stringify(previous))) {
            writeVaultCache(entry, raw)
          }
        }
        writeVaultCache(`${entry}:${descriptor.controlAssetId}`, raw)
      }
    } finally { client.dispose() }
  }
  if (!snapshot) return { ...unavailable, pending, liquidityPending, shareAssetId: descriptor.shareAssetId,
    edgeBps: descriptor.minHouseEdgeBps, missingSnapshot: 'indexing', reason: 'Waiting for the indexed vault.' }
  const navSats = Number(snapshot.navSats), maxStakeSats = maxBeaconStake(navSats, descriptor.maxStakeBps)
  const sameBatch = snapshot.phase === 'funded' && snapshot.batch && state.snapshot?.batch?.round === snapshot.batch.round &&
    state.snapshot.outpoint?.txid === snapshot.outpoint?.txid && state.snapshot.outpoint?.vout === snapshot.outpoint?.vout
  const issue = sameBatch && snapshot.outpoint ? state.settlementIssue : undefined
  const delayed = !!snapshot.batch && (settlementDelayed(snapshot.batch.round) || (state.status === 'delayed' && !!sameBatch))
  const reason = issue === 'unsupported-proof' ? 'The operator could not verify the draw signature. The original round stays locked while settlement retries.'
    : issue === 'proof-unavailable' ? 'Waiting for a verified draw from Quicknet. The original round stays locked.'
      : 'Settlement is delayed. New wagers and pool transfers are paused. Saved tickets can still be checked.'
  return {
    poolHead: snapshot.outpoint?.txid, available: snapshot.readyForOperations && !delayed, settlementDelayed: delayed,
    draw: snapshot.phase === 'funded' && snapshot.batch && Number.isSafeInteger(snapshot.batch.round) &&
      snapshot.batch.round > 0 && snapshot.batch.round <= 0xffffffff
      ? { round: snapshot.batch.round, admittedAt: snapshot.admittedAt, issue, delayed } : undefined,
    reason: delayed ? reason : snapshot.recoveryReason ??
      (direct ? 'Using your saved vault. Your wallet connects directly to Arkade.' : undefined),
    navSats, maxStakeSats, minStakeSats: MIN_STAKE, maxStakeBps: descriptor.maxStakeBps,
    shareLots, supply: BigInt(snapshot.supply), busy: snapshot.phase !== 'idle', shareAssetId: descriptor.shareAssetId,
    edgeBps: descriptor.minHouseEdgeBps, depositFeeBps: descriptor.beacon.depositFeeBps,
    withdrawalFeeBps: descriptor.beacon.withdrawalFeeBps, expiresAt: snapshot.expiresAt ?? undefined,
    pending, liquidityPending, funding, recent: Array.isArray(recent) ? recent.slice(0, 30).filter(readableReceipt) : [],
  }
}

async function exclusive<T>(key: string, operation: () => Promise<T>) {
  const run = async () => {
    if (active.has(key)) throw new Error('A wager is already in progress.')
    active.add(key)
    try { return await operation() } finally { active.delete(key) }
  }
  return navigator.locks ? navigator.locks.request(key, { ifAvailable: true }, lock => {
    if (!lock) throw new Error('A wager is open in another tab.')
    return run()
  }) : run()
}
function selected(wallet: Wallet) {
  const descriptor = table.get(wallet)
  if (!descriptor) throw new Error('Refresh the table before confirming.')
  return descriptor
}
export function drawProgress(round: number, now: number) {
  if (settlementDelayed(round, now)) return 'Settlement delayed · ticket saved'
  if (now >= timeOfRound(round) * 1000) return 'Waiting for settlement…'
  return 'Awaiting draw ' + round.toLocaleString() + '…'
}

async function finish(wallet: Wallet, client: arkade.Arkade, key: string, progress: (text: string) => void, verified?: PoolGameDescriptor) {
  const order = saved(key)
  if (!order) throw new Error('No pending wager for this wallet.')
  const { descriptor, stage } = order
  // A fresh order already verified this descriptor before it signed. Recheck every resumed or changed journal.
  if (!verified || JSON.stringify(verified) !== JSON.stringify(descriptor)) {
    await verifyPoolBootstrap(createPoolGameVault(client, descriptor), descriptor, wallet.indexerProvider)
  }
  if (!stage.confirmed) {
    await submitPoolWalletStage(wallet, stage, next => {
      localStorage.setItem(key, JSON.stringify({ descriptor, stage: next }))
      return Promise.resolve()
    })
  }
  releaseFundedPoolInput(wallet, key)
  const assist = new AbortController()
  try { return await observeOrder(wallet, client, key, order, progress, assist.signal) }
  finally { assist.abort() }
}

async function assistDraw(wallet: Wallet, descriptor: PoolGameDescriptor, expectedRound: number, signal: AbortSignal,
  onSettlement: (attempt: BeaconSettlementAttempt) => void) {
  await scanBeaconQueue(descriptor, async () => {
    if (signal.aborted) return
    const helper = await connect(wallet)
    try { await executeBeaconStep(helper, descriptor, { expectedRound, signal, onSettlement }) }
    finally { helper.dispose() }
  })
}

async function observeOrder(wallet: Wallet, client: arkade.Arkade, key: string, order: SavedOrder,
  progress: (text: string) => void, signal: AbortSignal) {
  const { descriptor, stage } = order
  const start = Date.now()
  let lastAttempt = start
  let round: number | undefined, assistedRound: number | undefined
  let rejected: BeaconSettlementAttempt | undefined
  progress('Joining a batch…')
  while (Date.now() - start < 75000) {
    // A racing keeper could still settle. Check the index *after* our own rejection.
    const failure = rejected
    let headTxid: string | undefined
    const receipt = await recoverBeaconReceipt(client, descriptor, stage.arkTxid, event => {
      round = event.round
      headTxid = event.headTxid
      progress(event.phase === 'verifying' ? 'Verifying payout…' : drawProgress(event.round, Date.now()))
    })
    if (receipt) {
      if (receipt !== 'refunded' && !verifyFlipReceipt(receipt)) throw new Error('The indexed draw could not be verified.')
      completeWager(key, order)
      return receipt === 'refunded' ? undefined : receipt
    }
    if (failure && failure.round === round && failure.txid === headTxid && failure.vout === 0) {
      throw new Error('The operator could not verify the draw signature. Your wager is saved and will be checked automatically.')
    }
    // Let the player leave a stalled draw after trying settlement and rechecking the index.
    // Orders still awaiting admission keep polling through the unfilled-order refund window.
    if (round !== undefined && assistedRound === round && settlementDelayed(round)) break
    const roundAt = round === undefined ? undefined : timeOfRound(round) * 1000
    if (shouldAssistQueue(lastAttempt, roundAt, Date.now())) {
      lastAttempt = Date.now()
      assistedRound = round
      if (round !== undefined) {
        // A slow relay or competing submit must not hold up the indexed receipt.
        void assistDraw(wallet, descriptor, round, signal, attempt => {
          if (!signal.aborted && attempt.issue === 'unsupported-proof') rejected = attempt
        }).catch(() => {})
      } else {
        try {
          if ((await refundExpiredBeaconOrder(client, descriptor, stage.arkTxid)).action === 'waiting') {
            await scanBeaconQueue(descriptor, () => executeBeaconStep(client, descriptor))
          }
        } catch { /* Check the index again if another keeper spent the order first. */ }
      }
    }
    const delay = nextReceiptCheckMs(start, roundAt, Date.now())
    await new Promise(resolve => setTimeout(resolve, delay))
  }
  throw new Error(round === undefined
    ? 'Your order is saved. Resume to check the indexed outcome or return the unfilled stake.'
    : 'Your ticket is in the draw. Settlement is delayed. Resume this wager to check again without paying twice.')
}
export async function playTable(wallet: Wallet, stake: number, side: Side | number, progress: (text: string) => void): Promise<FlipReceipt> {
  const key = await orderKey(wallet)
  return exclusive(key, async () => {
    if (saved(key)) throw new Error('Resume your previous wager first.')
    const descriptor = selected(wallet), client = await connect(wallet)
    try {
      const retired = localStorage.getItem(key)
      if (retired) {
        localStorage.setItem(`${key}:retired:${crypto.randomUUID()}`, retired)
        localStorage.removeItem(key)
      }
      progress('Funding order…')
      await stageBeaconOrder(wallet, client, descriptor, stake, side, async stage => {
        localStorage.setItem(key, JSON.stringify({ descriptor, stage }))
        progress(stage.confirmed ? 'Joining a batch…' : 'Submitting wager…')
      })
      const receipt = await finish(wallet, client, key, progress, descriptor)
      if (!receipt) throw new Error('No batch accepted this wager. Your stake was returned.')
      return receipt
    } catch (error) {
      const order = saved(key)
      if (order && !order.stage.confirmed) reserveFundedPoolInputs(wallet, key, order.stage.inputOutpoints)
      throw error
    } finally { client.dispose() }
  })
}
export async function resumeTable(wallet: Wallet, progress: (text: string) => void) {
  const key = await orderKey(wallet)
  return exclusive(key, async () => {
    const client = await connect(wallet)
    try { return await finish(wallet, client, key, progress) } finally { client.dispose() }
  })
}
export type SavedWagerOutcome = { orderTxid: string; receipt?: FlipReceipt }

/** Poll a confirmed journal without submitting funding, refunds or settlement transactions. */
export async function checkSavedWager(wallet: Wallet, publish: (result: SavedWagerOutcome) => boolean,
  onAdmission?: (admission: BeaconAdmission) => void): Promise<'pending' | 'done' | 'none'> {
  const key = await orderKey(wallet), raw = localStorage.getItem(key)
  const order = saved(key, raw)
  if (!order || order.stage.confirmed !== true) return 'none'
  const { descriptor, stage: { arkTxid: orderTxid } } = order
  if (descriptor.network !== wallet.network.name) throw new Error('Select the vault’s network to recover your wager.')
  const client = await connect(wallet)
  try {
    let admission: BeaconAdmission | undefined
    const result = await recoverBeaconReceipt(client, descriptor, orderTxid, onAdmission ? event => {
      admission = event.admission
    } : undefined)
    if (!result) {
      if (admission && admission.orderTxid === orderTxid && onAdmission) {
        await verifyPoolBootstrap(createPoolGameVault(client, descriptor), descriptor, wallet.indexerProvider)
        if (localStorage.getItem(key) !== raw) return 'none'
        onAdmission(admission)
      }
      return 'pending'
    }
    if (result !== 'refunded' && (result.orderTxid !== orderTxid || !verifyFlipReceipt(result))) {
      throw new Error('The saved wager could not be verified.')
    }
    await verifyPoolBootstrap(createPoolGameVault(client, descriptor), descriptor, wallet.indexerProvider)
    // Slow reads must never lock out a manual resume. Only lock the final journal comparison.
    return await exclusive(key, async () => {
      if (localStorage.getItem(key) !== raw) return 'none' as const
      if (!publish({ orderTxid, receipt: result === 'refunded' ? undefined : result })) return 'pending' as const
      completeWager(key, order)
      return 'done' as const
    })
  } finally { client.dispose() }
}
async function ownedPayoutScripts(wallet: Wallet) {
  const scripts = new Set([wallet.defaultContractScript, hex.encode(ArkAddress.decode(await wallet.getAddress()).pkScript)])
  const pubKey = hex.encode(await wallet.identity.xOnlyPublicKey())
  const manager = await wallet.getContractManager()
  const contracts = await manager.getContracts({ type: ['default', 'delegate', 'executor'] })
  for (const { type, params } of contracts) {
    try {
      if (type === 'executor') {
        if (params.template === 'renewal' && params.owner?.slice(2) === pubKey) {
          scripts.add(hex.encode(ExecutorContractHandler.createScript(params).pkScript))
        }
      } else if (params.pubKey === pubKey && (type === 'default' || type === 'delegate')) {
        const handler = type === 'default' ? DefaultContractHandler : DelegateContractHandler
        scripts.add(hex.encode(handler.createScript(params).pkScript))
      }
    } catch { /* Skip local contract records that cannot be reconstructed. */ }
  }
  return scripts
}

function receiptVaultResolver(wallet: Wallet, client: arkade.Arkade, key: string, localOnly: boolean) {
  const archive = key + ':vault:'
  const current = table.get(wallet)
  const candidates = [current, cachedVault(localStorage.getItem(key + ':vault')),
    ...Object.keys(localStorage).filter(entry => entry.startsWith(archive)).map(entry => cachedVault(localStorage.getItem(entry)))]
  const verified = new Map<string, Promise<PoolGameDescriptor>>()
  async function resolve(script: string) {
    const matchesOrder = (descriptor: PoolGameDescriptor | undefined): descriptor is PoolGameDescriptor => {
      if (descriptor?.beacon?.games !== 2 || descriptor.network !== wallet.network.name) return false
      try { return hex.encode(beaconOrderContract(client, descriptor).pkScript) === script }
      catch { return false }
    }
    let descriptor = candidates.find(matchesOrder)
    if (!descriptor) {
      const originalVault = saved(key)?.descriptor
      if (matchesOrder(originalVault)) descriptor = originalVault
    }
    if (!descriptor && !current && !localOnly) {
      await readTable(wallet)
      const activeVault = table.get(wallet)
      if (matchesOrder(activeVault)) descriptor = activeVault
    }
    if (!descriptor) throw new Error('This browser has no saved vault for that wager.')
    if (descriptor !== table.get(wallet)) {
      await verifyPoolBootstrap(createPoolGameVault(client, descriptor), descriptor, wallet.indexerProvider)
    }
    return descriptor
  }
  return (script: string) => {
    const existing = verified.get(script)
    if (existing) return existing
    const resolution = resolve(script)
    verified.set(script, resolution)
    return resolution
  }
}

function checkedReceipt(orderTxid: string, receipt: FlipReceipt | 'refunded' | undefined) {
  if (receipt && receipt !== 'refunded' && (receipt.orderTxid !== orderTxid || !verifyFlipReceipt(receipt))) {
    throw new Error('The indexed draw could not be verified.')
  }
  return receipt
}

export async function indexedTableReceipt(wallet: Wallet, orderTxid: string, onAdmission?: (admission: BeaconAdmission) => void) {
  const client = await connect(wallet)
  try {
    const resolve = receiptVaultResolver(wallet, client, await orderKey(wallet), false)
    return checkedReceipt(orderTxid, await createBeaconReceiptReader(client)(resolve, orderTxid, onAdmission ? event => {
      if (event.admission?.orderTxid === orderTxid) onAdmission(event.admission)
    } : undefined))
  } finally { client.dispose() }
}

export async function savedWagerIds(wallet: Wallet) {
  const key = await orderKey(wallet)
  return { storageKey: wagerHistoryKey(key), ids: readWagerHistory(key) }
}

export type WagerHistoryEntry = { orderTxid: string; result?: FlipReceipt | 'refunded' }
export async function readWagerPage(wallet: Wallet, ids: string[]): Promise<WagerHistoryEntry[]> {
  if (!ids.length || ids.length > 3) throw new Error('Expected one to three wagers')
  const [key, scripts] = await Promise.all([orderKey(wallet), ownedPayoutScripts(wallet)])
  const client = await connect(wallet)
  try {
    const resolve = receiptVaultResolver(wallet, client, key, true)
    const read = createBeaconReceiptReader(client, scripts)
    const results = await Promise.allSettled(ids.map(async id => checkedReceipt(id, await read(resolve, id))))
    return results.map((entry, i) => ({ orderTxid: ids[i], result: entry.status === 'fulfilled' ? entry.value : undefined }))
  } finally { client.dispose() }
}

async function liquidity<T>(wallet: Wallet, action: (client: arkade.Arkade, descriptor: PoolGameDescriptor) => Promise<T>) {
  const client = await connect(wallet)
  try { return await action(client, selected(wallet)) } finally { client.dispose() }
}
export function depositTable(wallet: Wallet, sats: number, minimum?: bigint) {
  return liquidity(wallet, (client, d) => depositVaultLiquidity(wallet, client, d, BigInt(sats), minimum))
}
export function withdrawTable(wallet: Wallet, shares: bigint, minimum: bigint, shareLot: ShareLotOutpoint) {
  return liquidity(wallet, (client, d) => withdrawVaultLiquidity(wallet, client, d, shares, minimum, shareLot))
}
export function resumeLiquidity(wallet: Wallet) {
  return liquidity(wallet, (client, d) => recoverVaultLiquidity(wallet, client, d))
}
