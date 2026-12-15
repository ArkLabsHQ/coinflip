import { Extension, Transaction, arkade, assertAllowedSighashTypes, isArkError, isVtxoSpent, matchServerCheckpoints, type Wallet } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { assertVaultFundingAllowed } from 'arkade-coinflip'
import { availablePoolInputs, claimPoolInputs, stageWriter, walletInputOwner } from './poolInputClaims'
import { guardJournal } from './guardJournal'
import { ownedPayoutScripts } from './payoutScripts'
import { liquidityOrderContract, recoverLiquidityOutcome, refundLiquidityOrder, stageLiquidityOrder } from 'arkade-coinflip/liquidity-input'
import { decodeLiquidityOrder, encodeLiquidityOrder, LIQUIDITY_ORDER_PACKET } from 'arkade-coinflip/liquidity-order'
import { followBeaconRenewals, MAX_BEACON_FUNDING_INPUTS } from 'arkade-coinflip/beacon-vault'
import {
  authorizePoolFreshSpend, buildPoolFreshRefund, buildPoolFreshStage, buildPoolRedemption, buildPoolShareCashRelease,
  buildPoolSubscription, createPoolFreshInput, createPoolGameVault, poolGameSnapshot, poolInputPolicy,
  readPoolFreshInput, readPoolGamePosition, signPoolWalletStage, submitPoolWalletStage, verifyPoolBootstrap, verifyPoolWalletStage,
  type PoolBootstrapStage, type PoolFreshBuilt, type PoolFreshInput, type PoolGameDescriptor,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import { holdSavedStage, refreshPoolHolds, releaseFundedPoolInput, reserveFundedPoolInputs, stageWithWalletHold, type FundedPoolContext, type SavedStage } from './fundedPoolJournal'

interface CovenantDraft {
  arkTxid: string
  arkTx: string
  checkpointTxs: string[]
  finalizeCheckpointTxs?: string[]
}

interface LiquidityJournal {
  version: 1
  stage: PoolBootstrapStage
  spend: CovenantDraft
  validUntil: number
  refund?: CovenantDraft & { validUntil: number }
  cashRelease?: PoolBootstrapStage
}

interface BatchJournal {
  version: 2
  stage: PoolBootstrapStage
  collect?: string
  cashRelease?: PoolBootstrapStage
}

export type QueuedLiquidity = {
  queued: true
  revision: string
  kind: 'deposit' | 'withdraw'
  cashOnly?: true
  orderTxid: string
  expires: number
  confirmed: boolean
  amount: string
  minimum: string
  cashRelease?: boolean
}

type Journal = LiquidityJournal | BatchJournal
type LiquidityOutcome = { txid: string; refunded: boolean }
type Context = { wallet: Wallet; client: arkade.Arkade; descriptor: PoolGameDescriptor; key: string; record: ReturnType<typeof guardJournal> }
export type ShareLotOutpoint = { txid: string; vout: number }

const decode = (value: string) => Transaction.fromPSBT(base64.decode(value))
const encode = (value: Transaction) => base64.encode(value.toPSBT())
const samePoint = (a: { txid: string; vout: number }, b: { txid: string; vout: number }) => a.txid === b.txid && a.vout === b.vout
const seconds = () => Math.floor(Date.now() / 1000)
const JOURNAL_PREFIX = 'coinflip:beacon-liquidity:v1:'
const active = new Set<string>()

function checkpointPoint(checkpoint: Transaction) {
  const { txid, index } = checkpoint.getInput(0)
  if (checkpoint.inputsLength !== 1 || txid?.length !== 32 || index === undefined) throw new Error('Invalid saved liquidity checkpoint')
  return { txid: hex.encode(txid), vout: index }
}

function covenantDraft({ arkTx, checkpoints }: PoolFreshBuilt): CovenantDraft {
  return { arkTxid: arkTx.id, arkTx: encode(arkTx), checkpointTxs: checkpoints.map(encode) }
}

async function indexedCoin(wallet: Wallet, point: { txid: string; vout: number }) {
  const { vtxos } = await wallet.indexerProvider.getVtxos({ outpoints: [point], spendableOnly: false })
  return vtxos.find(value => samePoint(value, point))
}

type VaultKey = Pick<PoolGameDescriptor, 'network' | 'controlAssetId'>
async function operationKey(wallet: Wallet, descriptor: VaultKey) {
  return `${JOURNAL_PREFIX}${descriptor.network}:${descriptor.controlAssetId}:${hex.encode(await wallet.identity.xOnlyPublicKey())}`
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
  if (!journal.stage || (journal.version !== 2 && (journal.version !== 1 || !journal.spend))) throw new Error('The saved liquidity operation needs manual recovery')
  return journal
}

function holdInput(wallet: Wallet, key: string, stage: PoolBootstrapStage): string {
  if (!stage.inputOutpoints.length || stage.inputOutpoints.length > MAX_BEACON_FUNDING_INPUTS) throw new Error('Invalid liquidity wallet inputs')
  return holdSavedStage(wallet, key, stage)
}

export function savedLiquidityStages(context: FundedPoolContext) {
  const stages: SavedStage[] = []
  const prefix = `${JOURNAL_PREFIX}${context.network}:`
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix) || !key.endsWith(`:${context.publicKey}`)) continue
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
export function liquidityWindowSeconds(descriptor: PoolGameDescriptor) {
  return descriptor.beacon.elasticDirect === 1 ? 120 : 30
}

export async function vaultLiquidityCoins(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor,
  readCoins = () => spendablePoolCoins(wallet)) {
  const available = await readCoins()
  const now = Date.now()
  // stageLiquidityOrder requires an extra minute of input lifetime past expiry.
  const horizon = now + (poolInputPolicy(client).minTTL + Math.max(120, liquidityWindowSeconds(descriptor) + 60)) * 1000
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

async function activeHead({ wallet, client, descriptor }: Context) {
  if (!descriptor.beacon || descriptor.operatorFeeBps !== 0) throw new Error('This descriptor is not a Beacon vault')
  const contract = createPoolGameVault(client, descriptor)
  const [, position] = await Promise.all([
    verifyPoolBootstrap(contract, descriptor, wallet.indexerProvider),
    readPoolGamePosition(contract, descriptor, wallet.indexerProvider),
  ])
  if (!position || position.state.phase !== 'idle' || !poolGameSnapshot(position).readyForOperations) {
    throw new Error('Liquidity changes require an idle vault with enough batch lifetime')
  }
  return { contract, position }
}

async function indexedCovenantSpend(wallet: Wallet, draft: CovenantDraft): Promise<boolean> {
  const expected = decode(draft.arkTx)
  if (expected.id !== draft.arkTxid || draft.checkpointTxs.length !== expected.inputsLength) throw new Error('Liquidity journal transaction changed')
  const checkpoints = draft.checkpointTxs.map(decode)
  const points = checkpoints.map(checkpointPoint)
  const firstOutput = { txid: expected.id, vout: 0 }
  const indexed = (await wallet.indexerProvider.getVtxos({ outpoints: [...points, firstOutput], spendableOnly: false })).vtxos
  const output = indexed.find(coin => samePoint(coin, firstOutput)), planned = expected.getOutput(0)
  if (!output || !planned.script || output.value !== Number(planned.amount) || output.script !== hex.encode(planned.script)) return false
  const consumed = points.every((point, index) => {
    const coin = indexed.find(item => samePoint(item, point))
    const cp = checkpoints[index]
    const input = expected.getInput(index), previous = cp.getInput(0).witnessUtxo
    return input.txid && hex.encode(input.txid) === cp.id && input.index === 0 && coin && isVtxoSpent(coin) &&
      coin.spentBy === cp.id && coin.arkTxId === expected.id && previous &&
      coin.value === Number(previous.amount) && coin.script === hex.encode(previous.script)
  })
  if (!consumed) return false
  const { txs } = await wallet.indexerProvider.getVirtualTxs([expected.id])
  return txs.some(item => decode(item).id === expected.id)
}

async function postCovenant<T extends CovenantDraft>({ wallet, record }: Context, draft: T, persist: (draft: T) => void): Promise<void> {
  if (await indexedCovenantSpend(wallet, draft)) return
  const original = decode(draft.arkTx), checkpoints = draft.checkpointTxs.map(decode)
  if (!draft.finalizeCheckpointTxs) {
    record.assertCurrent()
    const response = await wallet.arkProvider.submitTx(draft.arkTx, draft.checkpointTxs)
    if (response.arkTxid !== original.id || !response.finalArkTx || decode(response.finalArkTx).id !== original.id) {
      throw new Error('Liquidity submission returned an unexpected transaction')
    }
    draft = { ...draft, finalizeCheckpointTxs: response.signedCheckpointTxs }
    persist(draft)
  }
  const signed = draft.finalizeCheckpointTxs!
  for (const { server } of matchServerCheckpoints(signed, checkpoints, 'Beacon liquidity')) assertAllowedSighashTypes(server)
  if (!await indexedCovenantSpend(wallet, draft)) {
    record.assertCurrent()
    await wallet.arkProvider.finalizeTx(draft.arkTxid, signed)
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await indexedCovenantSpend(wallet, draft)) return
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error('Liquidity confirmation is awaiting the operator indexer')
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

async function verifyStagedRefund(wallet: Wallet, stage: PoolBootstrapStage, staged: PoolFreshInput): Promise<void> {
  const original = decode(stage.arkTx)
  const origin = original.getOutput(0)
  const checkpoint = decode(stage.checkpointTxs[0])
  const originalInput = checkpoint.getInput(0).witnessUtxo
  const metadata = Extension.fromTx(original)
  const owner = metadata.getPacketByType(42)?.serialize()
  const payout = metadata.getPacketByType(43)?.serialize()
  const same = (left: Uint8Array | undefined, right: Uint8Array) => left !== undefined && hex.encode(left) === hex.encode(right)
  const originalShares = metadata.getAssetPacket()?.groups.flatMap(group => group.outputs.filter(output => output.vout === 0)
    .map(output => ({ assetId: group.assetId?.toString(), amount: output.amount }))) ?? []
  const held = staged.assets ?? []
  if (original.id !== stage.arkTxid || !origin.script || hex.encode(origin.script) !== staged.script ||
      origin.amount !== BigInt(staged.value) || originalInput?.amount !== origin.amount ||
      !same(owner, staged.freshOwner) || !same(owner, await wallet.identity.xOnlyPublicKey()) ||
      !same(payout, new Uint8Array([1, ...staged.freshPayout.slice(2)])) || !same(originalInput?.script, staged.freshPayout) ||
      originalShares.length !== held.length || held.some((entry, i) => entry.assetId !== originalShares[i].assetId || entry.amount !== originalShares[i].amount)) {
    throw new Error('Liquidity refund would differ from the original owner, payout, value or shares')
  }
}

async function attemptRefund(ctx: Context, journal: LiquidityJournal): Promise<LiquidityOutcome> {
  const { wallet, descriptor, client } = ctx
  const prior = journal.refund
  if (prior && await indexedCovenantSpend(wallet, prior)) return { txid: prior.arkTxid, refunded: true }
  const gate = createPoolFreshInput(client, descriptor)
  const latest = await followBeaconRenewals(client, { txid: journal.stage.arkTxid, vout: 0 }, gate.pkScript, [42, 43])
  const pending = prior && latest.arkTxId === prior.arkTxid
  const canReplay = prior && samePoint(latest, checkpointPoint(decode(prior.checkpointTxs[0]))) &&
    (pending || !isVtxoSpent(latest) && (prior.finalizeCheckpointTxs || seconds() < prior.validUntil))
  if (!canReplay) {
    if (isVtxoSpent(latest)) throw new Error('Liquidity refund input has another indexed spend')
    const staged = await readPoolFreshInput(gate, descriptor, latest, wallet.indexerProvider)
    await verifyStagedRefund(wallet, journal.stage, staged)
    const authorization = { validUntil: seconds() + 82_800, minTTL: poolInputPolicy(client).minTTL }
    const built = await buildPoolFreshRefund(gate, descriptor, staged, authorization).build()
    journal.refund = { ...covenantDraft(await authorizePoolFreshSpend(wallet.identity, built, authorization, 'refund')), validUntil: authorization.validUntil }
    ctx.record.save(journal)
  }
  const refund = journal.refund!
  await postCovenant(ctx, refund, next => {
    journal.refund = next
    ctx.record.save(journal)
  })
  return { txid: refund.arkTxid, refunded: true }
}

async function resolveLiquidity(ctx: Context, journal: LiquidityJournal): Promise<LiquidityOutcome> {
  const { wallet, key } = ctx
  if (!journal.stage.confirmed || !await verifyPoolWalletStage(wallet, journal.stage)) {
    ctx.record.assertCurrent()
    const hold = holdInput(wallet, key, journal.stage)
    try {
      await submitPoolWalletStage(wallet, journal.stage, async next => {
        journal.stage = next
        ctx.record.save(journal)
      }, ctx.record.assertCurrent)
    } catch (error) {
      const source = await indexedCoin(wallet, journal.stage.inputOutpoints[0])
      if (source && isVtxoSpent(source) && source.arkTxId && source.arkTxId !== journal.stage.arkTxid) {
        releaseFundedPoolInput(wallet, hold)
        ctx.record.remove()
        throw new Error('The wallet input was used by another transaction before liquidity could be staged')
      }
      throw error
    }
    releaseFundedPoolInput(wallet, hold)
  }
  for (let attempt = 0; ; attempt++) {
    try { return await resolveStagedLiquidity(ctx, journal) }
    catch (error) {
      if (attempt >= 5 || !isArkError(error) || !['VTXO_ALREADY_REGISTERED', 'VTXO_ALREADY_SPENT'].includes(error.name)) throw error
      await new Promise(resolve => setTimeout(resolve, 750))
    }
  }
}

async function resolveStagedLiquidity(ctx: Context, journal: LiquidityJournal): Promise<LiquidityOutcome> {
  const { wallet } = ctx
  const spend = journal.spend
  if (!await indexedCovenantSpend(wallet, spend)) {
    if (journal.refund) return attemptRefund(ctx, journal)
    const head = checkpointPoint(decode(spend.checkpointTxs[0]))
    const [actual, staged] = await Promise.all([indexedCoin(wallet, head), indexedCoin(wallet, { txid: journal.stage.arkTxid, vout: 0 })])
    if (!staged || !actual && !staged.settledBy && seconds() < journal.validUntil) {
      throw new Error('Liquidity confirmation is awaiting the operator indexer')
    }
    const pending = staged.arkTxId === spend.arkTxid
    const canSubmit = !isVtxoSpent(staged) && !staged.settledBy && actual && !isVtxoSpent(actual) && seconds() < journal.validUntil
    if (pending || canSubmit) {
      await postCovenant(ctx, spend, next => {
        journal.spend = next
        ctx.record.save(journal)
      })
    } else {
      return attemptRefund(ctx, journal)
    }
  }
  await releaseShareCash(ctx, journal, spend.arkTxid)
  return { txid: spend.arkTxid, refunded: false }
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

function summary(journal: BatchJournal, revision: string): QueuedLiquidity {
  const { kind, expires, amount, minimum, cashOnly } = requestTerms(journal.stage)
  return { queued: true, revision, kind, expires, amount: String(amount), minimum: String(minimum),
    ...(cashOnly && { cashOnly }),
    orderTxid: journal.stage.arkTxid, confirmed: journal.stage.confirmed === true,
    ...(journal.collect ? { cashRelease: true } : {}) }
}

export async function readLiquidityRequest(wallet: Wallet, descriptor: PoolGameDescriptor) {
  const key = await operationKey(wallet, descriptor)
  const raw = localStorage.getItem(key)
  if (!raw) return
  const journal = load(key, raw)!
  const revision = await revisionOf(key, raw)
  return { revision, order: journal.version === 2 ? summary(journal, revision) : undefined }
}

export async function queueVaultLiquidity(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor,
  kind: QueuedLiquidity['kind'], amount: bigint, minimum: bigint, shareLot?: ShareLotOutpoint, cashOnly?: true): Promise<QueuedLiquidity> {
  const key = await operationKey(wallet, descriptor)
  return exclusive(key, async () => {
    if (load(key)) throw new Error('Recover the pending liquidity operation before starting another')
    const record = guardJournal(key, null, changed)
    const owner = await walletInputOwner(wallet)
    await refreshPoolHolds(wallet)
    const available = await availablePoolInputs(owner)
    let saved: BatchJournal | undefined
    const persist = stageWriter(owner, stage => {
      const next: BatchJournal = { version: 2, stage }
      record.save(next)
      saved = next
    })
    try {
      await stageWithWalletHold(wallet, key, () =>
        stageLiquidityOrder(wallet, client, descriptor, kind, amount, minimum, persist,
          liquidityWindowSeconds(descriptor), shareLot, record.assertCurrent, available, cashOnly))
      if (!saved) throw new Error('Missing liquidity funding transaction')
      return summary(saved, await revisionOf(key, JSON.stringify(saved)))
    } finally {
      // The staging call owns the reservations until it unwinds.
      if (saved && !saved.stage.confirmed) holdInput(wallet, key, saved.stage)
    }
  })
}

async function resolveQueued(ctx: Context, journal: BatchJournal, observation?: { raw: string; signal: AbortSignal }): Promise<LiquidityOutcome | undefined> {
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
    return { txid, refunded }
  }
  return observation ? exclusive(key, finish) : finish()
}

export async function checkVaultLiquidity(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor,
  signal: AbortSignal, current?: () => boolean) {
  const key = await operationKey(wallet, descriptor), raw = localStorage.getItem(key)
  if (!raw || signal.aborted || (current && !current())) return
  const journal = load(key, raw)
  if (journal?.version === 2 && journal.stage.confirmed && !journal.collect) {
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
    if (journal.version === 2) return resolveQueued(ctx, journal)
    if (!journal.stage.submitted && !journal.stage.confirmed && seconds() >= journal.validUntil) {
      releaseFundedPoolInput(wallet, `${key}:${journal.stage.arkTxid}`)
      ctx.record.remove()
      return undefined
    }
    const outcome = await resolveLiquidity(ctx, journal)
    ctx.record.remove()
    return outcome
  })
}

async function changeLiquidity(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor,
  kind: 'deposit' | 'withdraw', amount: bigint, minimum?: bigint, shareLot?: ShareLotOutpoint): Promise<string> {
  if (kind === 'deposit') assertVaultFundingAllowed(descriptor, client.network?.name, wallet.network?.name)
  const key = await operationKey(wallet, descriptor)
  return exclusive(key, async () => {
    if (load(key)) throw new Error('Recover the pending liquidity operation before starting another')
    const ctx = { wallet, client, descriptor, key, record: guardJournal(key, null, changed) }
    const { contract, position } = await activeHead(ctx)
    const owner = await walletInputOwner(wallet)
    await refreshPoolHolds(wallet)
    const [{ plainCoins, shareCoins }, available] = await Promise.all([
      vaultLiquidityCoins(wallet, client, descriptor), availablePoolInputs(owner),
    ])
    const coin = kind === 'deposit'
      ? plainCoins.find(item => available(item) && BigInt(item.value) >= amount + 330n)
      : shareCoins.find(item => available(item) && item.assets![0].amount >= amount && (!shareLot || samePoint(item, shareLot)))
    if (!coin) throw new Error(kind === 'deposit' ? 'A fresh wallet coin must cover the deposit and 330 sats of change'
      : shareLot ? 'The selected share lot is no longer available. Review your position and try again.'
        : 'The withdrawal needs a fresh wallet share coin with enough shares')
    const authorization = { validUntil: seconds() + 120, minTTL: poolInputPolicy(client).minTTL }
    const staging = buildPoolFreshStage(client, descriptor, coin, await wallet.identity.xOnlyPublicKey(), hex.decode(coin.script), authorization)
    const built = kind === 'deposit'
      ? buildPoolSubscription(contract, descriptor, position, staging.stagedInput, amount, minimum, authorization)
      : buildPoolRedemption(contract, descriptor, position, staging.stagedInput, amount, minimum, authorization)
    const hold = `${key}:${staging.arkTx.id}`
    reserveFundedPoolInputs(wallet, hold, [coin])
    let journal: LiquidityJournal
    try {
      const spend = covenantDraft(await authorizePoolFreshSpend(wallet.identity, await built.builder.build(), authorization))
      const stage = await signPoolWalletStage(wallet, staging)
      journal = { version: 1, stage, spend, validUntil: authorization.validUntil }
      await claimPoolInputs(owner, stage.inputOutpoints, () => ctx.record.save(journal))
    } catch (error) {
      releaseFundedPoolInput(wallet, hold)
      throw error
    }
    const outcome = await resolveLiquidity(ctx, journal)
    ctx.record.remove()
    if (outcome.refunded) throw new Error('The vault or staged funds changed during this operation. Your funds were returned. Review a new quote to try again.')
    return outcome.txid
  })
}

export function depositVaultLiquidity(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor, sats: bigint, minimum?: bigint) {
  return changeLiquidity(wallet, client, descriptor, 'deposit', sats, minimum)
}

export function withdrawVaultLiquidity(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor, shares: bigint,
  minimum?: bigint, shareLot?: ShareLotOutpoint) {
  return changeLiquidity(wallet, client, descriptor, 'withdraw', shares, minimum, shareLot)
}
