import { arkade, isRetryableProviderError, Transaction, type Wallet } from '@arkade-os/sdk'
import { ownedPayoutScripts } from './payoutScripts'
import { displayOperatorInfo } from './displayOperator'
import { base64, hex } from '@scure/base'
import { EvmnetProofUnavailableError, waitForEvmnetRound } from '@arkade-os/spellbook/evmnet'
import { isRecoveryOnlyVault } from 'arkade-coinflip'
import { ticketVariant, timeOfBeaconRound, type ArcadeVariant } from 'arkade-coinflip/beacon-market'
import { decodeArcadeTicket } from 'arkade-coinflip/beacon-receipt'
import type { DrandChain } from './drandChain'
import { TimeoutError, withTimeout } from '@/utils/withTimeout'
import {
  createBeaconReceiptReader, drawFlip, executeBeaconStep, MAX_BEACON_FUNDING_INPUTS, settlementDelayed, verifyFlipReceipt,
  type BeaconAdmission, type BeaconReceiptProgress, type BeaconReceiptEvidence, type BeaconSettlementAttempt, type FlipReceipt, type Side,
} from 'arkade-coinflip/beacon-vault'
import {
  createPoolGameVault, elasticDescriptors, poolInputPolicy, readElasticPoolSnapshots, verifyPoolBootstrap,
  type PoolGameDescriptor,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import {
  captureLiquidityRequest, checkVaultLiquidity, pendingVaultLiquidity, queueVaultLiquidity, readLiquidityRequest, recoverVaultLiquidity, vaultLiquidityCoins, type ShareLotOutpoint,
} from './beaconLiquidity'
import { availablePoolInputs, stageWriter, walletInputOwner } from './poolInputClaims'
import { guardJournal } from './guardJournal'
import { nextReceiptCheckMs, scanBeaconQueue, shouldAssistQueue } from './beaconQueue'
import { createBeaconWake } from './beaconWake'
import { confirmDirectAdmission, isDirectStage, routeDirectWager } from './directAdmission'
import { directFundingWindow, directWalletScript, stageDirectWager, type DirectStage } from 'arkade-coinflip/dist/direct-wager.js'
import { readWagerHistory, rememberWager, wagerHistoryKey } from './wagerHistory'
import { holdSavedStage, refreshPoolHolds, releaseFundedPoolInput, stageId, stageWithWalletHold, type FundedPoolContext, type SavedStage } from './fundedPoolJournal'
import { wagerJournalKey } from './arcadeLane'
import { acceptsDeployment, MUTINYNET_OPERATOR } from './mutinynet'
import retiredElastic from './retiredElastic.json'
import { PublicReadRateLimit, readRateLimit } from './guestRequest'
import { publicState, publicTableState, projectTable, readGuestTable, sameVaultDescriptor, unavailable,
  type PublicState, type TableStatus } from './beaconMarket'

export type { BeaconAdmission, FlipReceipt }
export type VerifiedDraw = Pick<FlipReceipt, 'code' | 'roll' | 'round' | 'stakeSats' | 'orderTxid' | 'payoutSats'> & { variant?: ArcadeVariant }
export type FundedWager = { orderTxid: string; controlAssetId: string }
type WagerProgress = (text: string, draw?: VerifiedDraw, funded?: FundedWager) => void
export type { TableStatus } from './beaconMarket'
interface SavedOrder { descriptor: PoolGameDescriptor; stage: DirectStage }
const RECEIPT_READ_TIMEOUT_MS = 8_000
const WAGER_OBSERVATION_MS = 75_000
const active = new Set<string>()
const changedWager = 'The saved wager changed. Refresh before resuming.'
const table = new WeakMap<Wallet, PoolGameDescriptor>()
type LiquidityPolicy = Pick<TableStatus,
  'supply' | 'liquidityReady' | 'cashOnlyReady' | 'partialFillReady' | 'finalWithdrawalReady'>
const liquidityPolicy = new WeakMap<Wallet, LiquidityPolicy>()
async function orderKey(wallet: Wallet) {
  return wagerJournalKey(wallet.network.name, hex.encode(await wallet.identity.xOnlyPublicKey()))
}
// Read-only pins come from the four activation outputs and the final burn.
// A Direct wager consumes its own game control atomically. Once all the
// controls have burned there is no separate player escrow to resubmit.
function retiredGameScript(vault: PoolGameDescriptor) {
  if (vault.network !== 'mutinynet' || vault.operatorUrl?.replace(/\/$/, '') !== MUTINYNET_OPERATOR ||
      vault.beacon?.games !== 2 || vault.beacon.elasticDirect !== 1 || vault.beacon.directAdmission !== 1 ||
      vault.beacon.partialFill !== 1 || vault.beacon.drand !== 'evmnet') return
  const pool = retiredElastic.find(row => row.activation === vault.bootstrapTxid && row.share === vault.shareAssetId)
  if (!pool) return
  const lane = pool.games.findIndex((_, i) => vault.controlAssetId === pool.share.slice(0, 64) + '0' + (i + 2) + '00')
  return pool.games[lane]
}

function saved(key: string, raw = localStorage.getItem(key)): SavedOrder | undefined {
  if (!raw) return
  const order = JSON.parse(raw) as SavedOrder
  const inputs = order?.stage?.inputOutpoints
  if (!order?.descriptor || !/^[0-9a-f]{64}$/.test(order.stage?.arkTxid) || !Array.isArray(inputs) ||
      !isDirectStage(order.stage) ||
      inputs.length < 1 || inputs.length > MAX_BEACON_FUNDING_INPUTS ||
      inputs.some(point => !point || !/^[0-9a-f]{64}$/.test(point.txid) || !Number.isSafeInteger(point.vout) || point.vout < 0) ||
      new Set(inputs.map(point => `${point.txid}:${point.vout}`)).size !== inputs.length) {
    throw new Error('Saved wager needs recovery. Keep this browser profile.')
  }
  if (acceptsDeployment(order.descriptor)) return order
  const retired = retiredGameScript(order.descriptor)
  if (!retired || !key.startsWith('coinflip:beacon-order:v1:mutinynet:') ||
      order.stage.direct.controlAssetId !== order.descriptor.controlAssetId) {
    throw new Error('Saved wager needs recovery. Keep this browser profile.')
  }
  const tx = Transaction.fromPSBT(base64.decode(order.stage.arkTx))
  const output = tx.getOutput(0).script
  if (tx.id !== order.stage.arkTxid || !output || hex.encode(output) !== retired) {
    throw new Error('Saved wager needs recovery. Keep this browser profile.')
  }
  // Keep the entire receipt journal. Never erase a newer tab's operation or
  // report a win/loss here. History still checks the indexed spend and draw.
  const journal = guardJournal(key, raw, changedWager)
  const archive = key + ':retired:' + order.stage.arkTxid
  journal.assertCurrent()
  if (localStorage.getItem(archive) === null) localStorage.setItem(archive, raw)
  if (localStorage.getItem(archive) !== raw) throw new Error(changedWager)
  rememberWager(key, order.stage.arkTxid)
  journal.remove()
}
function cachedVault(raw: string | null): PoolGameDescriptor | undefined {
  try {
    const descriptor = JSON.parse(raw ?? 'null') as PoolGameDescriptor | null
    if (descriptor && acceptsDeployment(descriptor)) return descriptor
  } catch { /* An unreadable descriptor cannot be used for recovery. */ }
}
function writeVaultCache(entry: string, raw: string) {
  try {
    if (localStorage.getItem(entry) !== raw) localStorage.setItem(entry, raw)
  } catch { /* Indexed vault state remains authoritative if storage is unavailable. */ }
}
function completeWager(key: string, order: SavedOrder) {
  const { stage } = order
  rememberWager(key, stage.arkTxid)
  localStorage.removeItem(key)
}
export function savedWagerStages(context: FundedPoolContext): SavedStage[] {
  const key = wagerJournalKey(context.network, context.publicKey)
  const order = saved(key)
  return order ? [{ key, stage: order.stage }] : []
}
async function connect(wallet: Wallet) {
  return arkade.Arkade.connect({ arkade: wallet.arkProvider, indexer: wallet.indexerProvider, network: wallet.network })
}
// The wallet journal is local. Show it without waiting for the site, index or
// spendable balance. This projection never selects a vault for new funding.
async function savedRecovery(wallet: Wallet, key: string): Promise<TableStatus | undefined> {
  const descriptor = cachedVault(localStorage.getItem(key + ':vault'))
  const liquidity = descriptor && descriptor.network === wallet.network.name
    ? await readLiquidityRequest(wallet, descriptor) : undefined
  const pending = saved(key)?.stage.arkTxid
  if (!pending && !liquidity) return
  return {
    ...unavailable, pending, liquidityPending: !!liquidity, liquidityOrder: liquidity?.order,
    liquidityRevision: liquidity?.revision, admissionPause: 'recovery-only',
    missingSnapshot: 'offline', reason: 'Your request is saved. You can check it while the pool reconnects.',
  }
}

// A timed-out SDK read can still finish. Charge it until it actually returns,
// and let only the current read select a vault, update the cache or enable a quote.
const walletReads = new WeakMap<Wallet, { active: number; latest?: symbol }>()
export async function readTable(wallet?: Wallet, onSaved?: (status: TableStatus) => void, fresh = false): Promise<TableStatus> {
  if (!wallet) return readGuestTable(fresh)
  const reads = walletReads.get(wallet) ?? { active: 0 }
  walletReads.set(wallet, reads)
  const id = Symbol()
  reads.latest = id
  const current = () => reads.latest === id
  const key = await orderKey(wallet)
  const recovery = await savedRecovery(wallet, key)
  if (recovery && current()) onSaved?.({ ...recovery, missingSnapshot: 'recovering' })
  try {
    if (!current() || reads.active >= 2) throw new Error('Pool checks are busy. Try again shortly.')
    reads.active++
    const read = readWalletTable(wallet, key, current, fresh).finally(() => { reads.active-- })
    return await withTimeout(read, RECEIPT_READ_TIMEOUT_MS, 'Pool refresh')
  } catch (error) {
    if (current()) {
      reads.latest = undefined
      table.delete(wallet)
      liquidityPolicy.delete(wallet)
      const limited = readRateLimit(error)
      if (limited) throw limited
      const latest = await savedRecovery(wallet, key)
      if (latest) return latest
    }
    throw error
  } finally {
    if (current()) reads.latest = undefined
  }
}

async function readWalletTable(wallet: Wallet, key: string, current: () => boolean, fresh: boolean): Promise<TableStatus> {
  await refreshPoolHolds(wallet)
  const pending = saved(key)?.stage.arkTxid
  let state: PublicState, offline = false
  try { state = await publicTableState(fresh) } catch (error) {
    const known = cachedVault(localStorage.getItem(key + ':vault'))
    if (!known || known.network !== wallet.network.name || error instanceof PublicReadRateLimit) throw error
    state = { descriptor: known, snapshot: null, recent: [] }
    offline = true
  }
  const { descriptor } = state
  if (!descriptor || !acceptsDeployment(descriptor)) {
    if (current()) {
      table.delete(wallet)
      liquidityPolicy.delete(wallet)
    }
    return projectTable(state, state.snapshot, { pending })
  }
  const shareLots: TableStatus['shareLots'] = []
  const directInfo = displayOperatorInfo(wallet, fresh)
  const client = await arkade.Arkade.connect({ arkade: { getInfo: () => directInfo }, indexer: wallet.indexerProvider, network: wallet.network })
  try {
    if (descriptor.network !== wallet.network.name) throw new Error('Select the vault’s network to play.')
    const contract = createPoolGameVault(client, descriptor)
    const prior = table.get(wallet)
    const knownPolicy = prior && JSON.stringify(prior) === JSON.stringify(descriptor)
    if (!sameVaultDescriptor(elasticDescriptors(descriptor)[0], descriptor)) throw new Error('Expected the pool treasury.')
    const [[indexed, ...siblings], coins, , [owner, info]] = await Promise.all([
      readElasticPoolSnapshots(client, descriptor, wallet.indexerProvider),
      vaultLiquidityCoins(wallet, client, descriptor),
      knownPolicy ? undefined : verifyPoolBootstrap(contract, descriptor, wallet.indexerProvider),
      Promise.all([wallet.identity.xOnlyPublicKey(), directInfo]),
    ])
    const snapshot = indexed ?? null
    for (const [lots, ready] of [[coins.shareCoins, true], [coins.agingShareCoins, false]] as const) {
      for (const { txid, vout, assets, value } of lots) shareLots.push({ txid, vout, shares: assets![0].amount, ready, value })
    }
    const script = hex.encode(directWalletScript(owner, client.operatorKey, info.unilateralExitDelay).pkScript)
    const { minExpiryMs } = directFundingWindow(Date.now(), poolInputPolicy(client).minTTL)
    const funding: NonNullable<TableStatus['funding']> = { fresh: [], renewable: [] }
    for (const coin of [...coins.plainCoins, ...coins.renewable]) {
      if (coin.script !== script) continue
      const bucket = coin.expiresAt!.getTime() > minExpiryMs ? funding.fresh : funding.renewable
      bucket.push(coin.value)
    }
    const request = await readLiquidityRequest(wallet, descriptor)
    const status = projectTable(state, snapshot, { pending: saved(key)?.stage.arkTxid, shareLots, liquidityPending: !!request,
      offline, funding }, siblings)
    if (offline) status.savedVault = 'offline'
    status.liquidityOrder = request?.order
    status.liquidityRevision = request?.revision ?? null
    if (!current()) return status
    table.set(wallet, descriptor)
    liquidityPolicy.set(wallet, status)
    if (snapshot) writeVaultCache(key + ':vault', JSON.stringify(descriptor))
    return status
  } finally { client.dispose() }
}

function journalLock(key: string) {
  return key + ':journal'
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
function assertFundingDeployment(wallet: Wallet, descriptor: PoolGameDescriptor) {
  if (!acceptsDeployment(descriptor)) throw new Error('This vault does not match the approved pool.')
  if (isRecoveryOnlyVault(descriptor, wallet.network?.name)) {
    throw new Error('New wagers and deposits are paused for this pool.')
  }
}

function elasticWithdrawalReady(policy: LiquidityPolicy | undefined, shares: bigint, mode?: true | 'partial') {
  if (!policy || shares <= 0n || shares > policy.supply) return false
  if (mode === 'partial') return policy.partialFillReady
  if (mode === true) return policy.cashOnlyReady && shares < policy.supply
  return policy.liquidityReady && (shares < policy.supply || policy.finalWithdrawalReady)
}

async function fundingClient(wallet: Wallet, descriptor: PoolGameDescriptor, withdrawal?: { shares: bigint; mode?: true | 'partial' }) {
  assertFundingDeployment(wallet, descriptor)
  const [connected, market] = await Promise.allSettled([connect(wallet), publicState()])
  if (connected.status === 'rejected') throw connected.reason
  const client = connected.value
  try {
    if (market.status === 'rejected') throw market.reason
    const state = market.value
    if (!state.snapshot || !state.descriptor || !acceptsDeployment(state.descriptor) || !sameVaultDescriptor(descriptor, state.descriptor)) {
      throw new Error('Pool changed. Refresh before funding.')
    }
    const status = projectTable(state)
    const ready = withdrawal ? elasticWithdrawalReady(status, withdrawal.shares, withdrawal.mode)
      : status.liquidityReady && !status.admissionPause
    if (!ready) throw new Error('Pool changed. Refresh your transfer quote.')
    return client
  } catch (error) {
    await client.dispose()
    throw error
  }
}

async function connectToWager(wallet: Wallet, initial: PoolGameDescriptor, stake: number, bet: Side | number | ArcadeVariant) {
  assertFundingDeployment(wallet, initial)
  const games = elasticDescriptors(initial).slice(1)
  const started = performance.now()
  const [connected, route] = await Promise.allSettled([connect(wallet), routeDirectWager(stake, bet)])
  if (connected.status === 'rejected') throw connected.reason
  const client = connected.value
  try {
    if (route.status === 'rejected') throw route.reason
    const descriptor = games.find(game => game.controlAssetId === route.value.controlAssetId)
    if (!descriptor || !sameVaultDescriptor(initial, selected(wallet))) {
      throw new Error('The selected vault changed. Refresh before confirming.')
    }
    return { client, descriptor, fastRouteStart: route.value.shortDraw ? started : undefined }
  } catch (error) {
    await client.dispose()
    throw error
  }
}
export function drawProgress(round: number, now: number, drand?: DrandChain) {
  if (settlementDelayed(round, now, drand)) return 'Settlement delayed · ticket saved'
  if (now >= timeOfBeaconRound(round, drand) * 1000) return 'Waiting for settlement…'
  return 'Awaiting draw ' + round.toLocaleString() + '…'
}

async function readSavedReceipt(client: arkade.Arkade, descriptor: PoolGameDescriptor, orderTxid: string,
  report: ((event: BeaconReceiptProgress) => void) | undefined, timeoutMs = RECEIPT_READ_TIMEOUT_MS,
  read = createBeaconReceiptReader(client)) {
  let reading = true
  try {
    return await withTimeout(read(descriptor, orderTxid, report ? event => {
      if (reading) report(event)
    } : undefined), timeoutMs, 'Wager lookup')
  } finally { reading = false }
}

function verifySavedVault(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor) {
  return withTimeout(verifyPoolBootstrap(createPoolGameVault(client, descriptor), descriptor, wallet.indexerProvider),
    RECEIPT_READ_TIMEOUT_MS, 'Saved vault verification')
}

async function observeFunded(wallet: Wallet, client: arkade.Arkade, key: string, descriptor: PoolGameDescriptor,
  orderTxid: string, progress: WagerProgress, directPreview?: Promise<VerifiedDraw | undefined>) {
  const raw = localStorage.getItem(key)
  const order = saved(key, raw)
  if (!raw || order?.stage.confirmed !== true || order.stage.arkTxid !== orderTxid ||
      JSON.stringify(order.descriptor) !== JSON.stringify(descriptor)) {
    throw new Error('The saved wager changed. Check the original receipt before continuing.')
  }
  releaseFundedPoolInput(wallet, stageId(key, order.stage))
  const assist = new AbortController()
  try { return await observeOrder(wallet, client, key, order, raw, progress, assist.signal, directPreview) }
  finally { assist.abort() }
}

async function assistDraw(wallet: Wallet, descriptor: PoolGameDescriptor, expectedRound: number, signal: AbortSignal,
  onSettlement: (attempt: BeaconSettlementAttempt) => void) {
  await scanBeaconQueue(descriptor, async () => {
    if (signal.aborted) return
    const helper = await connect(wallet)
    try { await executeBeaconStep(helper, descriptor, { expectedRound, signal, onSettlement }) }
    finally { await helper.dispose() }
  })
}

// A confirmed admission fixes the ticket, slot and round. Only the indexed receipt can confirm payment.
async function previewDraw(admission: BeaconAdmission, ticketHex: string, edgeBps: number, signal: AbortSignal) {
  const { round, slot, orderTxid } = admission
  const proof = await waitForEvmnetRound(round, { signal, timeoutMs: 3000 }).catch(async error => {
    if (!(error instanceof EvmnetProofUnavailableError) || signal.aborted) throw error
    // Keep the original ticket and round. An indexed receipt cancels the retry.
    await new Promise(resolve => setTimeout(resolve, 900))
    signal.throwIfAborted()
    return waitForEvmnetRound(round, {
      signal, timeoutMs: 3000,
      fetch: (url, options) => fetch(url, { ...options, cache: 'no-store' }),
    })
  })
  const { code, roll, stakeSats, payoutSats } = drawFlip(hex.decode(proof.signature), hex.decode(ticketHex), slot, edgeBps, 'evmnet')
  if (proof.round !== round || code !== admission.code || stakeSats !== admission.stakeSats) return
  const variant = ticketVariant(code, ticketHex)
  return { code, roll, round, stakeSats, orderTxid, payoutSats, ...(variant && { variant }) }
}

// Only called with the in-memory ticket we just signed. Never trust a restored
// journal to pick the draw. Recovery always replays the indexed admission.
async function prepareDirectDraw(stage: DirectStage, edgeBps: number, signal: AbortSignal) {
  const { round, ticketHex } = stage.direct
  const { code, stakeSats } = decodeArcadeTicket(hex.decode(ticketHex))
  return previewDraw({ round, code, stakeSats, orderTxid: stage.arkTxid, slot: 0, drand: 'evmnet' },
    ticketHex, edgeBps, signal)
}

async function observeOrder(wallet: Wallet, client: arkade.Arkade, key: string, order: SavedOrder, raw: string,
  progress: WagerProgress, signal: AbortSignal, directPreview?: Promise<VerifiedDraw | undefined>) {
  const { descriptor, stage } = order
  const { drand } = descriptor.beacon
  const start = Date.now()
  const deadline = start + WAGER_OBSERVATION_MS
  const read = createBeaconReceiptReader(client, undefined, { watch: true })
  const canWatch = typeof wallet.indexerProvider?.subscribeForScripts === 'function'
  const vaultScript = canWatch ? hex.encode(createPoolGameVault(client, descriptor).pkScript) : ''
  const scripts = vaultScript ? [vaultScript] : []
  const wake = createBeaconWake(wallet.indexerProvider, scripts, signal, event => {
    return [...event.newVtxos, ...event.spentVtxos].some(coin => coin.script === vaultScript)
  })
  let fundedAt: number | undefined
  let lastAttempt = start
  let verifyingUntil = 0
  let readBackoff = 1_000
  let previewing = false
  let round: number | undefined, assistedRound: number | undefined
  let rejected: BeaconSettlementAttempt | undefined
  progress('Verifying draw…', undefined,
    { orderTxid: stage.arkTxid, controlAssetId: descriptor.controlAssetId })
  // The exact signed transaction's inputs and vault successor are now indexed.
  // The full receipt below still gates settlement and wallet history.
  if (directPreview) {
    previewing = true
    void directPreview.then(draw => {
      if (!draw || draw.orderTxid !== stage.arkTxid || draw.round !== stage.direct.round) {
        previewing = false
        wake.notify()
        return
      }
      if (!signal.aborted && localStorage.getItem(key) === raw) progress('Confirming settlement…', draw)
    }).catch(() => { previewing = false })
  }
  while (!signal.aborted && Date.now() < deadline) {
    // A racing keeper could still settle. Check the index *after* our own rejection.
    const failure = rejected
    let headTxid: string | undefined
    let headVout = 0
    let retryAt = 0
    const receipt = await readSavedReceipt(client, descriptor, stage.arkTxid, event => {
      round = event.round
      headTxid = event.headTxid
      headVout = event.headVout ?? 0
      // The signed spend fixes the draw before its new vault output exists.
      // Let the keeper start settlement once that output is actually usable.
      if (event.phase !== 'accepted') fundedAt ??= Date.now()
      const { admission, ticketHex } = event
      if (event.phase === 'verifying') {
        if (!verifyingUntil) {
          verifyingUntil = Date.now() + RECEIPT_READ_TIMEOUT_MS
          progress('Verifying payout…')
        }
      } else if (!verifyingUntil && !previewing && (admission || Date.now() < timeOfBeaconRound(round, drand) * 1000)) {
        progress(drawProgress(round, Date.now(), drand))
      }
      if (admission && !previewing && drand === 'evmnet' && admission.drand === drand && admission.orderTxid === stage.arkTxid &&
          admission.round === round && ticketHex) {
        previewing = true
        void previewDraw(admission, ticketHex, descriptor.minHouseEdgeBps, signal).then(draw => {
          if (draw && !signal.aborted && round === draw.round && localStorage.getItem(key) === raw) {
            progress('Confirming settlement…', draw)
          }
        }).catch(() => { /* Keep following the indexed receipt if a relay is unavailable. */ })
      }
    }, Math.min(RECEIPT_READ_TIMEOUT_MS, deadline - Date.now()), read).catch(error => {
      const limited = readRateLimit(error)
      if (limited) {
        retryAt = limited.retryAt
        return undefined
      }
      // The local read deadline leaves its promise running. Release observation
      // before the SDK classifies this as a retryable transport timeout.
      if (error instanceof TimeoutError) {
        throw new Error('The Arkade index is taking too long. Your wager is saved. Check again without paying twice.')
      }
      // A dropped indexer request must not discard an already verified draw
      // or trigger another spend. Keep the same reader and observation deadline.
      // The vault library and the browser load CJS and ESM copies of the SDK.
      // Their provider errors have different constructors. Some transports
      // preserve only the exact network error text.
      const failedRead = error instanceof Error && (error.message === 'indexer request failed' ||
        (error.name === 'ProviderUnavailableError' && 'retryable' in error && error.retryable === true))
      if (failedRead || isRetryableProviderError(error)) {
        const throttled = error instanceof Error && /\b429\b/.test(error.message)
        retryAt = Date.now() + (throttled ? 10_000 : readBackoff)
        readBackoff = Math.min(8_000, readBackoff * 2)
        return undefined
      }
      throw error
    })
    if (retryAt) {
      // Do not start a helper spend on a failed read. Preserve the same
      // receipt and the original deadline, even when notifications arrive.
      while (!signal.aborted && Date.now() < Math.min(deadline, retryAt)) {
        await wake.wait(Math.min(deadline, retryAt) - Date.now())
      }
      continue
    }
    readBackoff = 1_000
    if (receipt) {
      if (receipt === 'refunded' || receipt.orderTxid !== stage.arkTxid || receipt.drand !== drand || !verifyFlipReceipt(receipt)) {
        throw new Error('The indexed draw could not be verified.')
      }
      if (localStorage.getItem(key) !== raw) throw new Error('The saved wager changed. Check the original receipt before continuing.')
      completeWager(key, order)
      return receipt
    }
    // The operator can index the spend before it publishes the settlement and checkpoints.
    // Wait for that same spend without sending another settlement or resetting the deadline.
    if (verifyingUntil) {
      const remaining = Math.min(deadline, verifyingUntil) - Date.now()
      if (remaining <= 0) break
      await wake.wait(Math.min(wake.subscribed ? 750 : 350, remaining))
      continue
    }
    if (failure && failure.round === round && failure.txid === headTxid && failure.vout === headVout) {
      throw new Error('The operator could not verify the draw signature. Your wager is saved and will be checked automatically.')
    }
    // The operator's timestamp is the request start. A slow submit can use up
    // the entire draw-based grace period before the first funded output exists.
    const roundAt = round === undefined ? undefined : timeOfBeaconRound(round, drand) * 1000
    const now = Date.now()
    const keeperStart = Math.max(fundedAt ?? start, roundAt ?? start)
    if (round !== undefined && fundedAt !== undefined) {
      if (assistedRound === round && settlementDelayed(round, now, drand) && now - keeperStart >= 12_000) break
      if (now - keeperStart >= 6_500 && shouldAssistQueue(lastAttempt, roundAt, now)) {
        lastAttempt = now
        assistedRound = round
        void assistDraw(wallet, descriptor, round, signal, attempt => {
          if (!signal.aborted && attempt.issue === 'unsupported-proof') rejected = attempt
        }).catch(() => {})
      }
    }
    await wake.wait(Math.min(nextReceiptCheckMs(start, roundAt, now), deadline - now))
  }
  throw new Error(round === undefined
    ? 'Your wager is saved. Resume to check the indexed outcome.'
    : 'Your ticket is in the draw. Settlement is delayed. Resume this wager to check again without paying twice.')
}
async function submitDirect(wallet: Wallet, key: string, descriptor: PoolGameDescriptor, stage: DirectStage,
  record: ReturnType<typeof guardJournal>, progress: WagerProgress, fresh: boolean) {
  holdSavedStage(wallet, key, stage)
  if (fresh) {
    record.save({ descriptor, stage: { ...stage, submitted: true } })
    progress('Submitting wager…')
  }
  const result = !fresh && !stage.submitted ? 'declined'
    : await confirmDirectAdmission(wallet, stage, fresh, record.assertCurrent, progress)
  if (result === 'declined') {
    record.remove()
    releaseFundedPoolInput(wallet, stageId(key, stage))
    throw new Error('This wager was not admitted. Refresh the pool and try again.')
  }
  record.save({ descriptor, stage: { ...stage, submitted: true, confirmed: true } })
  return stage.arkTxid
}

export async function playTable(wallet: Wallet, stake: number, side: Side | number | ArcadeVariant, progress: WagerProgress): Promise<FlipReceipt> {
  const key = await orderKey(wallet)
  return exclusive(journalLock(key), async () => {
    if (saved(key)) throw new Error('Resume your previous wager first.')
    const { descriptor, client, fastRouteStart } = await connectToWager(wallet, selected(wallet), stake, side)
    const previewLife = new AbortController()
    let directPreview: Promise<VerifiedDraw | undefined> | undefined
    try {
      const owner = await walletInputOwner(wallet)
      await refreshPoolHolds(wallet)
      const available = await availablePoolInputs(owner)
      if (saved(key)) throw new Error('Resume your previous wager first.')
      progress('Signing wager…')
      const record = guardJournal(key, null, changedWager)
      const persist = stageWriter(owner, stage => record.save({ descriptor, stage }))
      let orderTxid: string
      try {
        orderTxid = await stageWithWalletHold(wallet, key, async () => {
          const stage = await stageDirectWager(wallet, client, descriptor, stake, side, persist, available, fastRouteStart)
          // Start waiting for the fixed round in parallel with the relay. The
          // promise has no UI side effects until submitDirect confirms the spend.
          directPreview = prepareDirectDraw(stage, descriptor.minHouseEdgeBps, previewLife.signal).catch(() => undefined)
          return submitDirect(wallet, key, descriptor, stage, record, progress, true)
        })
      } catch (error) {
        const order = saved(key)
        if (order && order.stage.confirmed !== true) holdSavedStage(wallet, key, order.stage)
        throw error
      }
      return await observeFunded(wallet, client, key, descriptor, orderTxid, progress, directPreview)
    } finally { previewLife.abort(); client.dispose() }
  })
}
async function connectSaved(wallet: Wallet) {
  const pending = connect(wallet)
  try {
    return await withTimeout(pending, RECEIPT_READ_TIMEOUT_MS, 'Saved request connection')
  } catch (error) {
    if (error instanceof TimeoutError) void pending.then(client => client.dispose()).catch(() => {})
    throw error
  }
}

export async function resumeTable(wallet: Wallet, progress: WagerProgress, expectedOrder: string) {
  const key = await orderKey(wallet)
  return exclusive(journalLock(key), async () => {
    const raw = localStorage.getItem(key), order = saved(key, raw)
    if (!order) throw new Error('No pending wager for this wallet.')
    if (order.stage.arkTxid !== expectedOrder) throw new Error(changedWager)
    const { descriptor, stage } = order
    if (descriptor.network !== wallet.network.name) throw new Error('Select the vault’s network to recover your wager.')
    const client = await connectSaved(wallet).catch(error => {
      if (error instanceof TimeoutError) throw new Error('Arkade is taking too long to connect. Your wager is saved. Check again without paying twice.')
      throw error
    })
    try {
      await verifySavedVault(wallet, client, descriptor)
      if (stage.confirmed !== true) {
        const record = guardJournal(key, raw, changedWager)
        record.assertCurrent()
        await submitDirect(wallet, key, descriptor, stage, record, progress, false)
      }
      return await observeFunded(wallet, client, key, descriptor, stage.arkTxid, progress)
    } finally { client.dispose() }
  })
}
export type SavedWagerOutcome = { orderTxid: string; receipt: FlipReceipt }

/** Poll a confirmed journal without submitting transactions. */
export async function checkSavedWager(wallet: Wallet, publish: (result: SavedWagerOutcome) => boolean,
  onAdmission?: (admission: BeaconAdmission) => void): Promise<'pending' | 'done' | 'none'> {
  const key = await orderKey(wallet), raw = localStorage.getItem(key)
  const order = saved(key, raw)
  if (!order || order.stage.confirmed !== true) return 'none'
  const { descriptor, stage: { arkTxid: orderTxid } } = order
  if (descriptor.network !== wallet.network.name) throw new Error('Select the vault’s network to recover your wager.')
  let client: arkade.Arkade | undefined
  try {
    client = await connectSaved(wallet)
    let admission: BeaconAdmission | undefined
    const result = await readSavedReceipt(client, descriptor, orderTxid, onAdmission ? event => {
      admission = event.admission
    } : undefined)
    if (!result) {
      if (admission && admission.orderTxid === orderTxid && onAdmission) {
        await verifySavedVault(wallet, client, descriptor)
        if (localStorage.getItem(key) !== raw) return 'none'
        onAdmission(admission)
      }
      return 'pending'
    }
    if (result === 'refunded' || result.orderTxid !== orderTxid || result.drand !== descriptor.beacon.drand || !verifyFlipReceipt(result)) {
      throw new Error('The saved wager could not be verified.')
    }
    await verifySavedVault(wallet, client, descriptor)
    // Slow reads must never lock out a manual resume. Only lock the final journal comparison.
    return await exclusive(journalLock(key), async () => {
      if (localStorage.getItem(key) !== raw) return 'none' as const
      if (!publish({ orderTxid, receipt: result })) return 'pending' as const
      completeWager(key, order)
      return 'done' as const
    })
  } catch (error) {
    if (error instanceof TimeoutError) return localStorage.getItem(key) === raw ? 'pending' : 'none'
    throw error
  } finally { client?.dispose() }
}
function receiptVaultResolver(wallet: Wallet, client: arkade.Arkade, key: string, localOnly: boolean) {
  const entry = key + ':vault'
  const current = table.get(wallet)
  const candidatesFor = (descriptor?: PoolGameDescriptor) => descriptor ? elasticDescriptors(descriptor).slice(1) : []
  const candidates = candidatesFor(current ?? cachedVault(localStorage.getItem(entry)))
  const verified = new Map<string, Promise<PoolGameDescriptor>>()
  async function resolve(script: string, orderTxid: string) {
    const matchesOrder = (descriptor: PoolGameDescriptor | undefined): descriptor is PoolGameDescriptor => {
      if (descriptor?.beacon?.games !== 2 || descriptor.network !== wallet.network.name) return false
      try {
        return hex.encode(createPoolGameVault(client, descriptor).pkScript) === script
      }
      catch { return false }
    }
    let descriptor = candidates.find(matchesOrder)
    if (!descriptor) {
      const originalVault = saved(key)?.descriptor
      if (matchesOrder(originalVault)) descriptor = originalVault
    }
    if (!descriptor && wallet.network.name === 'mutinynet') {
      // The bank changed. For retired receipts authenticate the exact game
      // output against its immutable pin, never against the new bank code.
      const raw = localStorage.getItem(key + ':retired:' + orderTxid)
      const prior = raw && JSON.parse(raw) as SavedOrder
      if (prior && prior.stage.arkTxid === orderTxid && matchesOrder(prior.descriptor) &&
          retiredGameScript(prior.descriptor) === script) return prior.descriptor
    }
    if (!descriptor && !current && !localOnly) {
      await readTable(wallet)
      descriptor = candidatesFor(table.get(wallet)).find(matchesOrder)
    }
    if (!descriptor) throw new Error('This browser has no saved vault for that wager.')
    if (descriptor !== table.get(wallet)) {
      await verifyPoolBootstrap(createPoolGameVault(client, descriptor), descriptor, wallet.indexerProvider)
    }
    return descriptor
  }
  return (orderTxid: string) => (script: string) => {
    const cacheKey = retiredElastic.some(row => row.games.includes(script)) ? script + ':' + orderTxid : script
    const existing = verified.get(cacheKey)
    if (existing) return existing
    const resolution = resolve(script, orderTxid)
    verified.set(cacheKey, resolution)
    return resolution
  }
}

function checkedReceipt(orderTxid: string, receipt: FlipReceipt | 'refunded' | undefined) {
  if (receipt === 'refunded' || (receipt && (receipt.orderTxid !== orderTxid || !verifyFlipReceipt(receipt)))) {
    throw new Error('The indexed draw could not be verified.')
  }
  return receipt
}

export async function indexedTableReceipt(wallet: Wallet, orderTxid: string, onAdmission?: (admission: BeaconAdmission) => void,
  observe?: (evidence: BeaconReceiptEvidence) => void) {
  const client = await connect(wallet)
  try {
    const resolve = receiptVaultResolver(wallet, client, await orderKey(wallet), false)
    return checkedReceipt(orderTxid, await createBeaconReceiptReader(client)(resolve(orderTxid), orderTxid, onAdmission ? event => {
      if (event.admission?.orderTxid === orderTxid) onAdmission(event.admission)
    } : undefined, observe))
  } finally { client.dispose() }
}

export async function savedWagerIds(wallet: Wallet) {
  const key = await orderKey(wallet)
  return { storageKey: wagerHistoryKey(key), ids: readWagerHistory(key) }
}

export type WagerHistoryEntry = { orderTxid: string; result?: FlipReceipt }
export async function readWagerPage(wallet: Wallet, ids: string[]): Promise<WagerHistoryEntry[]> {
  if (!ids.length || ids.length > 3) throw new Error('Expected one to three wagers')
  const [key, scripts] = await Promise.all([orderKey(wallet), ownedPayoutScripts(wallet)])
  const client = await connect(wallet)
  try {
    const resolve = receiptVaultResolver(wallet, client, key, true)
    const read = createBeaconReceiptReader(client, scripts)
    const results = await Promise.allSettled(ids.map(async id => checkedReceipt(id, await read(resolve(id), id))))
    return results.map((entry, i) => ({ orderTxid: ids[i], result: entry.status === 'fulfilled' ? entry.value : undefined }))
  } finally { client.dispose() }
}

export async function depositTable(wallet: Wallet, sats: number, minimum?: bigint) {
  const descriptor = selected(wallet), client = await fundingClient(wallet, descriptor)
  try {
    const policy = liquidityPolicy.get(wallet)
    if (!policy?.liquidityReady || minimum === undefined) throw new Error('Refresh your deposit quote before funding.')
    return await queueVaultLiquidity(wallet, client, descriptor, 'deposit', BigInt(sats), minimum)
  } finally { client.dispose() }
}
export async function withdrawTable(wallet: Wallet, shares: bigint, minimum: bigint, shareLot: ShareLotOutpoint, mode?: true | 'partial') {
  const descriptor = selected(wallet), policy = liquidityPolicy.get(wallet)
  if (!elasticWithdrawalReady(policy, shares, mode)) throw new Error('Refresh your withdrawal quote before funding.')
  const client = await fundingClient(wallet, descriptor, { shares, mode })
  try { return await queueVaultLiquidity(wallet, client, descriptor, 'withdraw', shares, minimum, shareLot, mode) }
  finally { client.dispose() }
}

async function withLiquidityRecovery<T>(wallet: Wallet, revision: string,
  action: (client: arkade.Arkade, vault: PoolGameDescriptor, current: () => boolean) => Promise<T>) {
  const key = await orderKey(wallet)
  const cached = cachedVault(localStorage.getItem(key + ':vault'))
  const descriptor = cached && cached.network === wallet.network.name && await pendingVaultLiquidity(wallet, cached)
    ? cached : selected(wallet)
  if (descriptor.network !== wallet.network.name) throw new Error('Select the vault’s network to recover this transfer.')
  const current = await captureLiquidityRequest(wallet, descriptor, revision)
  const client = await connectSaved(wallet)
  try {
    if (JSON.stringify(table.get(wallet)) !== JSON.stringify(descriptor)) {
      await verifySavedVault(wallet, client, descriptor)
    }
    return await action(client, descriptor, current)
  } finally { client.dispose() }
}

export async function checkLiquidity(wallet: Wallet, revision: string) {
  const controller = new AbortController()
  const check = withLiquidityRecovery(wallet, revision, (client, d, current) => checkVaultLiquidity(wallet, client, d, controller.signal, current))
  try { return await withTimeout(check, RECEIPT_READ_TIMEOUT_MS, 'Checking liquidity') }
  finally { controller.abort() }
}
export function resumeLiquidity(wallet: Wallet, revision: string) {
  return withLiquidityRecovery(wallet, revision, (client, d, current) => recoverVaultLiquidity(wallet, client, d, current))
}
