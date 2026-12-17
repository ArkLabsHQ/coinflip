import {
  arkade, asset, ArkAddress, Batch, EmulatorPacket, Estimator, Extension, P2A, Proof, Transaction, UnknownPacket,
  getAllNormalizedVtxos, isVtxoSpent, toXOnly,
  buildOffchainTx, VtxoScript,
  assertAllowedSighashTypes, matchServerCheckpoints, toOffchainInputFeeParams, withPrevTxs,
  type ArkTxInput, type ExtensionPacket, type Identity, type IndexerProvider, type CSVMultisigTapscript,
  type NormalizedExtendedVirtualCoin, type SignerSession, type VirtualCoin, type VtxoReservation, type Wallet,
} from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import type { TxidBatchReader } from '@arkade-os/spellbook/txid-reader'
import { createPoolTransactionReader, indexedPoolSpend, PoolSpendConflict, readPoolSource as source } from './pool-transactions'
import { assertRecentQuicknetCheck } from './quicknet-check'
import { sha256 } from '@scure/btc-signer/utils.js'
import arcadeArtifact from './artifact/beacon_arcade.json'
import evmnetArtifact from './artifact/beacon_arcade_evmnet.json'
import partialBankArtifact from './artifact/beacon_elastic_partial_bank.json'
import partialGameArtifact from './artifact/beacon_elastic_partial_game.json'
import partialLiquidityArtifact from './artifact/beacon_elastic_partial_liquidity.json'
import elasticBankArtifact from './artifact/beacon_elastic_bank.json'
import elasticGameArtifact from './artifact/beacon_elastic_game.json'
import elasticLiquidityArtifact from './artifact/beacon_elastic_liquidity.json'
import { elasticDescriptors, isElasticBank } from './pool-protocol'
export { elasticDescriptors, isElasticBank, isElasticGame } from './pool-protocol'
import atomicArtifact from './artifact/beacon_arcade_atomic.json'
import wagerArtifact from './artifact/beacon_wager.json'
import liquidityArtifact from './artifact/beacon_liquidity.json'
import checkedArtifact from './artifact/beacon_arcade_checked.json'
import orderArtifact from './artifact/beacon_order.json'
import memberArtifact from './artifact/beacon_member.json'
import { assertVaultFundingAllowed, POOL_RESERVE_SATS, POOL_SHARE_UNITS_PER_SAT, validateBeaconVaultPolicy, type BeaconVaultPolicy, type PoolBootstrapRequest } from './pool-protocol'
import { renewalReads, type RenewalReads } from './pool-renewal-reads'
import { openRenewalTransport, recoveredRenewalIntent } from './pool-renewal-transport'
import { createDurablePoolRenewalSession, PoolRenewalAbandonedError, renewalAbandonable, withIndexedState, type PoolRenewalSessionPersistence } from './pool-renewal-session'
import { createDurablePoolBatchReplay, createPoolTreeNonceReplayGuard, poolBatchFinalizationId, poolBatchTerminal, type PoolBatchReplayPersistence } from './pool-batch-replay'
import { assetFields, POOL_FRESH_MIN_TTL, poolFreshInputContext, poolInputPolicy, type PoolFreshAuthorization } from './fresh-pool-input'
import { quoteVaultDeposit, quoteVaultWithdrawal } from './token-vault'
export * from './fresh-pool-input'
export { arkadeAllSighash, freshPoolOwnerMessage } from './arkade-sighash'

export interface PoolGameDescriptor {
  version: 1
  name: string
  network: string
  operatorUrl: string
  controlAssetId: string
  shareAssetId: string
  operatorPubkey: string
  operatorPayoutPkScript: string
  operatorFeeBps: 0
  minHouseEdgeBps: number
  maxStakeBps: number
  beacon: BeaconVaultPolicy
  bootstrapTxid: string
  checkpointPsbts: [string, string]
}

export interface PoolGameState {
  supply: bigint
  navSats: bigint
  activeCount?: number
  phase: 'idle' | 'funded'
  batch?: { round: number; ticketsHex: string }
}

export interface PoolGamePosition {
  coin: arkade.Utxo
  sourceTx: Uint8Array
  state: PoolGameState
  minimumInputLifetimeSeconds?: number
  recoveryMarginSeconds?: number
}

export interface PoolGameSnapshot {
  outpoint: { txid: string; vout: number }
  valueSats: string
  navSats: string
  supply: string
  activeCount?: number
  phase: PoolGameState['phase']
  batch?: PoolGameState['batch']
  /** Indexed Unix seconds of the original admission, omitted for replacement heads. */
  admittedAt?: number
  expiresAt: number | null
  expiresAtHeight: number | null
  readyForOperations: boolean
  admissionClosesAt: number | null
  rescueOpensAt: number | null
  recoveryReason?: string
  requiredLifetimeSeconds: number
  recoveryMarginSeconds: number
}

export { POOL_RESERVE_SATS } from './pool-protocol'
const MAX_NAV = 1_000_000n
const MAX_BANK_NAV = 5n * MAX_NAV
const MAX_SUPPLY = 1_000_000_000_000n
const MAX_MONEY = 2_100_000_000_000_000n
const { AssetId, AssetRef, AssetRefType, AssetGroup, AssetInput, AssetOutput, Packet } = asset
type Contract = arkade.ArkadeContract
type Indexer = Pick<IndexerProvider, 'getVtxos' | 'getVirtualTxs'>
export interface PoolSubscriptionBuild { builder: arkade.ArkadeTransactionBuilder; mintedShares: bigint; nextSupply: bigint; feeSats: bigint }
export interface PoolRedemptionBuild { builder: arkade.ArkadeTransactionBuilder; payoutSats: bigint; nextSupply: bigint; feeSats: bigint }
function bound(value: bigint, minimum: bigint, maximum: bigint, name: string): void {
  if (typeof value !== 'bigint' || value < minimum || value > maximum) throw new Error(`Invalid pool ${name}`)
}

function same(a: Uint8Array | undefined, b: Uint8Array): boolean { return !!a && hex.encode(a) === hex.encode(b) }
function total(items: readonly { amount: bigint }[]): bigint { return items.reduce((sum, item) => sum + item.amount, 0n) }
function packet(type: number, bytes: Uint8Array): UnknownPacket { return new UnknownPacket(type, bytes) }
function readFixed(value: Uint8Array, width: number): bigint {
  if (value.length !== width || value[width - 1] & 128) throw new Error('Invalid pool fixed-width state')
  return value.reduceRight((sum, byte) => sum * 256n + BigInt(byte), 0n)
}

function ids(descriptor: PoolGameDescriptor) {
  const control = AssetId.fromString(descriptor.controlAssetId), shares = AssetId.fromString(descriptor.shareAssetId)
  if (control.toString() === shares.toString()) throw new Error('Pool asset IDs must differ')
  return { control, shares }
}

function policy(descriptor: PoolGameDescriptor): Uint8Array {
  ids(descriptor)
  for (const [value, minimum, maximum] of [[descriptor.minHouseEdgeBps, 0, 1000], [descriptor.maxStakeBps, 1, 2000]]) {
    if (!Number.isInteger(value) || value < minimum || value > maximum) throw new Error('Invalid pool policy')
  }
  const script = hex.decode(descriptor.operatorPayoutPkScript)
  if (script.length !== 34 || script[0] !== 0x51 || script[1] !== 0x20) throw new Error('Pool operator payout must be Taproot')
  toXOnly(hex.decode(descriptor.operatorPubkey))
  return script
}

const programOptions = { singleOperatorKey: true, contracts: [memberArtifact, orderArtifact] }
const arcadeProgram = arkade.programFromArtifact(arcadeArtifact, programOptions)
const checkedProgram = arkade.programFromArtifact(checkedArtifact, programOptions)
const atomicOptions = { singleOperatorKey: true, contracts: [memberArtifact, wagerArtifact, liquidityArtifact] }
const atomicProgram = arkade.programFromArtifact(atomicArtifact, atomicOptions)
const evmnetProgram = arkade.programFromArtifact(evmnetArtifact, atomicOptions)
const partialBankProgram = arkade.programFromArtifact(partialBankArtifact, { singleOperatorKey: true, contracts: [partialLiquidityArtifact] })
const partialGameProgram = arkade.programFromArtifact(partialGameArtifact, { singleOperatorKey: true })
const elasticBankProgram = arkade.programFromArtifact(elasticBankArtifact, { singleOperatorKey: true, contracts: [elasticLiquidityArtifact] })
const elasticGameProgram = arkade.programFromArtifact(elasticGameArtifact, { singleOperatorKey: true })

export function beaconVaultArtifact(policy: BeaconVaultPolicy, bank = false) {
  validateBeaconVaultPolicy(policy)
  if (policy.partialFill === 1) return bank ? partialBankArtifact : partialGameArtifact
  if (policy.elasticDirect === 1) return bank ? elasticBankArtifact : elasticGameArtifact
  if (policy.drand === 'evmnet') return evmnetArtifact
  if (policy.atomicLiquidity === 1) return atomicArtifact
  return policy.admissionProof === 1 ? checkedArtifact : arcadeArtifact
}

export function createPoolGameVault(client: arkade.Arkade, descriptor: PoolGameDescriptor): Contract {
  const payout = policy(descriptor)
  const { depositFeeBps, withdrawalFeeBps } = validateBeaconVaultPolicy(descriptor.beacon)
  if (descriptor.operatorFeeBps !== 0) throw new Error('Beacon vault requires zero operator fees')
  if (descriptor.beacon.drand && !['mutinynet', 'regtest'].includes(descriptor.network)) {
    throw new Error('The BN254 vault is only available for MutinyNet and regtest')
  }
  const common = {
    operatorKey: client.operatorKey,
    controlId: assetFields(descriptor.controlAssetId), shareId: assetFields(descriptor.shareAssetId),
    reservePayout: { version: 1n, program: payout.slice(2) }, depositFeeBps, withdrawalFeeBps,
    recoveryMargin: BigInt(poolInputPolicy(client).recoveryMarginSeconds),
  }
  const terms = {
    edgeBps: descriptor.minHouseEdgeBps, maxStakeBps: descriptor.maxStakeBps,
  }
  if (descriptor.beacon.elasticDirect === 1) {
    const [bank, a, b, c, d] = elasticDescriptors(descriptor)
    if (descriptor.controlAssetId === bank.controlAssetId) {
      return new arkade.ArkadeContract(client, descriptor.beacon.partialFill ? partialBankProgram : elasticBankProgram, {
        ...common, gameA: assetFields(a.controlAssetId), gameB: assetFields(b.controlAssetId),
        gameC: assetFields(c.controlAssetId), gameD: assetFields(d.controlAssetId),
      })
    }
    return new arkade.ArkadeContract(client, descriptor.beacon.partialFill ? partialGameProgram : elasticGameProgram, {
      ...common, intake: toXOnly(hex.decode(descriptor.operatorPubkey)), ...terms, treasuryId: assetFields(bank.controlAssetId),
    })
  }
  const program = descriptor.beacon.drand === 'evmnet' ? evmnetProgram
    : descriptor.beacon.atomicLiquidity === 1 ? atomicProgram : descriptor.beacon.admissionProof === 1 ? checkedProgram : arcadeProgram
  return new arkade.ArkadeContract(client, program, { ...common, ...terms })
}

function assertContract(contract: Contract, descriptor: PoolGameDescriptor): void {
  if (!same(contract.pkScript, createPoolGameVault(contract.client, descriptor).pkScript)) throw new Error('Beacon policy differs from its address')
}

export function poolStatePackets(state: Pick<PoolGameState, 'supply' | 'phase' | 'activeCount'>): UnknownPacket[] {
  bound(state.supply, 1n, MAX_SUPPLY, 'supply')
  const phase = ['idle', 'funded'].indexOf(state.phase)
  if (phase < 0) throw new Error('Invalid pool phase')
  const count = state.activeCount ?? 0
  if (!Number.isInteger(count) || count < 0 || count > 4 || phase && count) throw new Error('Invalid active vault count')
  return [packet(32, arkade.BigNum.encode(state.supply)), packet(33, Uint8Array.of(count, 0, 0, 0)),
    packet(34, new Uint8Array(4)), packet(35, Uint8Array.of(phase))]
}

export function carryStatePackets(supply: bigint, activeCount: number, games: readonly PoolGameState[]): UnknownPacket[] {
  if (games.length !== 4 || !activeCount || games.filter(game => game.navSats > 0n).length !== activeCount) {
    throw new Error('Invalid partial fill participants')
  }
  const records = new Uint8Array(248)
  for (const [lane, game] of games.entries()) {
    if (game.phase === 'idle' && !game.batch) continue
    const batch = game.batch
    if (game.phase !== 'funded' || !batch || batch.ticketsHex.length !== 116 ||
        !Number.isInteger(batch.round) || batch.round < 1 || batch.round > 0x7fffffff) throw new Error('Invalid carried game')
    records.set(hex.decode(batch.ticketsHex), lane * 62)
    new DataView(records.buffer).setUint32(lane * 62 + 58, batch.round, true)
  }
  const packets = poolStatePackets({ supply, activeCount, phase: 'idle' })
  packets[2] = packet(34, Uint8Array.of(1, 0, 0, 0))
  return [...packets, packet(47, records)]
}

function readState(tx: Transaction, value: bigint, descriptor: PoolGameDescriptor, ext = Extension.fromTx(tx)): PoolGameState {
  const read = (type: number) => {
    const result = ext.getPacketByType(type)?.serialize()
    if (!result) throw new Error('Missing pool state packet ' + type)
    return result
  }
  const issued = read(32), supply = arkade.BigNum.decode(issued)
  bound(supply, 1n, MAX_SUPPLY, 'supply')
  if (!same(issued, arkade.BigNum.encode(supply)) || issued.length > 6) throw new Error('Non-minimal pool supply')
  let phase = Number(readFixed(read(35), 1))
  const elastic = descriptor.beacon.elasticDirect === 1, bank = isElasticBank(descriptor)
  const activeCount = Number(readFixed(read(33), 4))
  const marker = readFixed(read(34), 4)
  const carried = descriptor.beacon.partialFill === 1 && marker === 1n
  if (phase > 1 || (phase && bank) || activeCount > (elastic && !phase ? 4 : 0) || (marker && !carried)) {
    throw new Error('Invalid Beacon vault accounting')
  }
  let navSats = value - POOL_RESERVE_SATS
  let record: Uint8Array | undefined
  if (descriptor.beacon.partialFill === 1 && !carried && ext.getPacketByType(47)) throw new Error('Unmarked partial fill')
  if (carried) {
    const records = read(47)
    if (phase !== 0 || !activeCount || records.length !== 248 || ext.getPacketByType(36) || ext.getPacketByType(37)) {
      throw new Error('Invalid partial fill records')
    }
    if (!bank) {
      const start = (ids(descriptor).control.groupIndex - 2) * 62
      record = records.subarray(start, start + 62)
      if (record.some(Boolean)) phase = 1
    }
  }
  if (phase === 1) {
    const tickets = record ? record.subarray(0, 58) : read(36)
    const round = Number(readFixed(record ? record.subarray(58) : read(37), 4))
    if (round < 1 || !tickets.length || tickets.length > (elastic ? 58 : 348) || tickets.length % 58) throw new Error('Invalid funded orders')
    for (let i = 0; i < tickets.length; i += 58) navSats -= readFixed(tickets.slice(i + 32, i + 36), 4)
    bound(navSats, 1n, MAX_NAV, 'NAV')
    return { supply, navSats, phase: 'funded', batch: { round, ticketsHex: hex.encode(tickets) } }
  }
  if ([36, 37].some(type => ext.getPacketByType(type))) throw new Error('Idle pool retains batch fields')
  bound(navSats, elastic && !bank ? 0n : 1n, bank ? MAX_BANK_NAV : MAX_NAV, 'NAV')
  return { supply, navSats, phase: 'idle', ...(bank && { activeCount }) }
}

type PoolSourceEvidence = {
  state: PoolGameState
  groups: NonNullable<ReturnType<Extension['getAssetPacket']>>['groups'] | undefined
}

/** Bind one canonical script and control asset to a replay. Check each decoded source against its indexed output. */
export function createPoolSourceInspector(contract: Contract, descriptor: PoolGameDescriptor) {
  assertContract(contract, descriptor)
  const script = Uint8Array.from(contract.pkScript), control = descriptor.controlAssetId
  const slot = descriptor.beacon.elasticDirect ? ids(descriptor).control.groupIndex : undefined
  return (tx: Transaction, coin: { txid: string; vout: number; value: number }): PoolSourceEvidence => {
    const id = tx.id, output = tx.getOutput(coin.vout)
    const validOutput = coin.vout === 0 || (slot !== undefined && slot >= 2 && (coin.vout === 1 || (coin.vout === slot && (id === descriptor.bootstrapTxid ||
        descriptor.beacon.partialFill === 1 && tx.inputsLength === 6 && tx.outputsLength === 8 &&
        same(Extension.fromTx(tx).getPacketByType(34)?.serialize(), Uint8Array.of(1, 0, 0, 0))))))
    if (!validOutput || coin.txid !== id || !Number.isSafeInteger(coin.value) ||
        output.amount !== BigInt(coin.value) || output.amount < 0n || output.amount > MAX_MONEY || !same(output.script, script)) {
      throw new Error('Pool position is not the canonical control output')
    }
    const ext = Extension.fromTx(tx), groups = ext.getAssetPacket()?.groups
    const assets = groups?.flatMap((group, index) => group.outputs.filter(item => item.vout === coin.vout)
      .map(item => ({ assetId: (group.assetId ?? AssetId.create(id, index)).toString(), amount: item.amount }))) ?? []
    if (assets.length !== 1 || assets[0].assetId !== control || assets[0].amount !== 1n) {
      throw new Error('Pool position is not the canonical control output')
    }
    return { state: readState(tx, output.amount, descriptor, ext), groups }
  }
}

export { createPoolTransactionReader }

function assertPosition(contract: Contract, descriptor: PoolGameDescriptor, position: PoolGamePosition): void {
  const inspect = createPoolSourceInspector(contract, descriptor)
  const { state: canonical } = inspect(Transaction.fromRaw(position.sourceTx), position.coin)
  if (JSON.stringify(snapshotState(canonical)) !== JSON.stringify(snapshotState(position.state))) throw new Error('Pool state differs from its source transaction')
}

function snapshotState(state: PoolGameState) {
  return { navSats: state.navSats.toString(), supply: state.supply.toString(), phase: state.phase,
    ...(state.activeCount !== undefined && { activeCount: state.activeCount }),
    ...(state.batch ? { batch: state.batch } : {}) }
}

export function poolGameSnapshot(position: PoolGamePosition): PoolGameSnapshot {
  const coin = position.coin as arkade.Utxo & Partial<Pick<VirtualCoin, 'createdAt' | 'isPreconfirmed'>> & { expiresAtHeight?: number }
  // Admission spends the vault and at least one ticket. Renewal preserves the
  // round but its replacement coin's creation time says nothing about admission.
  const admittedAt = position.state.phase === 'funded' && coin.vout === 0 && coin.isPreconfirmed && coin.createdAt instanceof Date &&
    Transaction.fromRaw(position.sourceTx).inputsLength > 1 ? coin.createdAt.getTime() / 1000 : 0
  const expiresAt = coin.expiresAt?.getTime() ?? null, expiresAtHeight = coin.expiresAtHeight ?? null
  const requiredLifetimeSeconds = position.minimumInputLifetimeSeconds ?? POOL_FRESH_MIN_TTL, recoveryMarginSeconds = position.recoveryMarginSeconds ?? 2400
  const admissionClosesAt = !coin.isSwept && expiresAtHeight === null && expiresAt !== null ? expiresAt - (requiredLifetimeSeconds + 60) * 1000 : null
  const readyForOperations = admissionClosesAt !== null && admissionClosesAt > Date.now()
  const rescueOpensAt = expiresAtHeight === null && expiresAt !== null ? expiresAt - requiredLifetimeSeconds * 1000 : null
  return { outpoint: { txid: coin.txid, vout: coin.vout }, valueSats: String(coin.value), ...snapshotState(position.state),
    ...(Number.isSafeInteger(admittedAt) && admittedAt > 0 ? { admittedAt } : {}),
    expiresAt, expiresAtHeight, readyForOperations, admissionClosesAt, rescueOpensAt, requiredLifetimeSeconds, recoveryMarginSeconds,
    ...(!readyForOperations ? { recoveryReason: 'Pool batch lifetime is unknown or too close to expiry; renewal is required before new operations' } : {}) }
}

export async function readPoolGamePositionAt(contract: Contract, descriptor: PoolGameDescriptor,
  outpoint: { txid: string; vout: number }, indexer: Indexer): Promise<PoolGamePosition> {
  const [tx, coins] = await Promise.all([
    source(outpoint.txid, indexer),
    indexer.getVtxos({ outpoints: [outpoint], spendableOnly: false }),
  ])
  const indexed = coins.vtxos.find(coin => coin.txid === outpoint.txid && coin.vout === outpoint.vout)
  return poolGamePositionFromSource(contract, descriptor, outpoint, tx, indexed)
}

export function poolGamePositionFromSource(contract: Contract, descriptor: PoolGameDescriptor,
  outpoint: { txid: string; vout: number }, tx: Transaction, indexed?: VirtualCoin): PoolGamePosition {
  if (indexed && (indexed.txid !== outpoint.txid || indexed.vout !== outpoint.vout)) throw new Error('Pool outpoint mismatch')
  const output = tx.getOutput(outpoint.vout)
  if (output.amount === undefined || output.amount > MAX_MONEY || output.amount < 0n) throw new Error('Invalid historical pool amount')
  const sourceTx = tx.toBytes()
  const position: PoolGamePosition = { coin: { ...indexed, ...outpoint, value: Number(output.amount), script: hex.encode(contract.pkScript),
    assets: [{ assetId: descriptor.controlAssetId, amount: 1n }], sourceTx }, sourceTx, state: readState(tx, output.amount, descriptor),
    minimumInputLifetimeSeconds: poolInputPolicy(contract.client).minTTL, recoveryMarginSeconds: poolInputPolicy(contract.client).recoveryMarginSeconds }
  assertPosition(contract, descriptor, position)
  return position
}

function unspentControls(coins: Awaited<ReturnType<typeof getAllNormalizedVtxos>>, script: string, assetId: string) {
  return coins.filter(coin => coin.script === script && !isVtxoSpent(coin) && coin.assets?.length === 1 &&
    coin.assets[0].assetId === assetId && coin.assets[0].amount === 1n)
}

/** `includeExpired` admits expired or swept heads for batch renewal and display; offchain operations must not spend them. */
export async function readPoolGamePosition(contract: Contract, descriptor: PoolGameDescriptor, indexer: Indexer,
  options: { includeExpired?: boolean } = {}): Promise<PoolGamePosition | undefined> {
  assertContract(contract, descriptor)
  const script = hex.encode(contract.pkScript)
  const controlOutputs = async (spendableOnly: boolean) =>
    unspentControls(await getAllNormalizedVtxos(indexer, [script], { spendableOnly }), script, descriptor.controlAssetId)
  const live = await controlOutputs(true)
  const coins = live.length ? live : await controlOutputs(false)
  if (coins.length > 1) throw new Error('Multiple unspent pool control outputs')
  if (!coins.length) return undefined
  const coin = coins[0]
  const expired = coin.isSwept || !!coin.expiresAt && coin.expiresAt.getTime() <= Date.now()
  if (coin.isUnrolled || coin.expiresAtHeight !== undefined || expired && !options.includeExpired) {
    throw new Error('Pool control output is unavailable offchain; recovery is required')
  }
  const tx = await source(coin.txid, indexer), sourceTx = tx.toBytes()
  const position = { coin: { ...coin, sourceTx }, sourceTx, state: readState(tx, BigInt(coin.value), descriptor),
    minimumInputLifetimeSeconds: poolInputPolicy(contract.client).minTTL, recoveryMarginSeconds: poolInputPolicy(contract.client).recoveryMarginSeconds }
  assertPosition(contract, descriptor, position)
  return position
}

export async function readPoolSnapshot(contract: Contract, descriptor: PoolGameDescriptor, indexer: Indexer): Promise<PoolGameSnapshot | undefined> {
  const position = await readPoolGamePosition(contract, descriptor, indexer, { includeExpired: true })
  return position && poolGameSnapshot(position)
}

// Only retain the last set of source transactions for display. The live
// control outputs, scripts, amounts and expiry are checked on every read.
const displaySources = new WeakMap<Indexer, Map<string, Transaction>>()
function allowIndividualLookup(error: unknown) {
  for (let depth = 0, cause = error; depth < 4 && cause instanceof Error; depth++, cause = cause.cause) {
    if (('status' in cause && (cause.status === 429 || cause.status === 503)) ||
        (cause.name === 'ProviderUnavailableError' && /\b(429|503)\b/.test(cause.message))) throw error
  }
  return undefined
}

export async function readElasticPoolSnapshots(client: arkade.Arkade, descriptor: PoolGameDescriptor, indexer: Indexer) {
  const [bank, a, b, c, d] = await readPoolSnapshots(client, elasticDescriptors(descriptor), indexer)
  return [bank, a, b, c, d] as const
}

async function readPoolSnapshots(client: arkade.Arkade, lanes: PoolGameDescriptor[], indexer: Indexer) {
  const contracts = lanes.map(lane => createPoolGameVault(client, lane))
  const scripts = contracts.map(contract => hex.encode(contract.pkScript))
  const live = await getAllNormalizedVtxos(indexer, scripts, { spendableOnly: true }).catch(allowIndividualLookup)
  const previous = displaySources.get(indexer)
  const sources = new Map<string, Transaction>()
  const read = createPoolTransactionReader(indexer)
  async function snapshot(i: number) {
    const lane = lanes[i], contract = contracts[i]
    const coins = live && unspentControls(live, scripts[i], lane.controlAssetId)
    // Missing or expired outputs need the individual history lookup. A refused
    // aggregate request must not suppress a healthy sibling.
    const separate = () => readPoolSnapshot(contract, lane, indexer).catch(() => undefined)
    if (!coins?.length) return separate()
    const coin = coins[0]
    if (coins.length !== 1 || coin.isUnrolled || coin.expiresAtHeight !== undefined) return
    const tx = previous?.get(coin.txid) ?? await read(coin.txid).catch(allowIndividualLookup)
    if (!tx) return separate()
    if (tx.getOutput(coin.vout).amount !== BigInt(coin.value)) return
    const result = poolGameSnapshot(poolGamePositionFromSource(contract, lane, coin, tx, coin))
    sources.set(coin.txid, tx)
    return result
  }
  const result = await Promise.all(lanes.map((_, i) => snapshot(i).catch(allowIndividualLookup)))
  displaySources.set(indexer, sources)
  return result
}

function memberInput(contract: Contract, member: NormalizedExtendedVirtualCoin): { input: ArkTxInput; script: Uint8Array } {
  if (!Number.isSafeInteger(member.value)) throw new Error('Invalid member carrier')
  bound(BigInt(member.value), 330n, MAX_MONEY, 'member carrier')
  const script = VtxoScript.decode(member.tapTree).pkScript
  if (hex.encode(script) !== member.script || same(script, contract.pkScript) || isVtxoSpent(member) || member.isSwept || member.isUnrolled ||
      member.expiresAtHeight !== undefined || (member.expiresAt && member.expiresAt.getTime() <= Date.now())) throw new Error('Member coin is unavailable or mismatched')
  return { input: { txid: member.txid, vout: member.vout, value: member.value, tapLeafScript: member.forfeitTapLeafScript, tapTree: member.tapTree }, script }
}

function freshMemberInput(contract: Contract, descriptor: PoolGameDescriptor, member: NormalizedExtendedVirtualCoin, authorization?: PoolFreshAuthorization) {
  memberInput(contract, member)
  const context = poolFreshInputContext(contract.client, descriptor, member, authorization)
  return { script: context.script, coin: { ...member, sourceTx: context.sourceTx }, unlocker: context.unlocker }
}

function addState(builder: arkade.ArkadeTransactionBuilder, state: PoolGameState): arkade.ArkadeTransactionBuilder {
  for (const entry of poolStatePackets(state)) builder.withPacket(entry)
  return builder
}

function controlGroup(descriptor: PoolGameDescriptor, retire = false) {
  return AssetGroup.create(ids(descriptor).control, null, [AssetInput.create(0, 1n)], retire ? [] : [AssetOutput.create(0, 1n)], [])
}

function idle(position: PoolGamePosition): void { if (position.state.phase !== 'idle') throw new Error('Pool is busy with a funded game') }

export function buildPoolSubscription(contract: Contract, descriptor: PoolGameDescriptor, position: PoolGamePosition,
  member: NormalizedExtendedVirtualCoin, deposit: bigint, minShares?: bigint, authorization?: PoolFreshAuthorization): PoolSubscriptionBuild {
  assertVaultFundingAllowed(descriptor, contract.client?.network?.name)
  assertPosition(contract, descriptor, position); idle(position)
  const { state } = position, { script, coin, unlocker } = freshMemberInput(contract, descriptor, member, authorization)
  bound(deposit, 1n, MAX_NAV - state.navSats, 'deposit')
  if (member.assets?.length || BigInt(member.value) < deposit + 330n) throw new Error('Subscription requires a plain coin with 330 sats change')
  const { mintedShares, nextSupply, nextNavSats, feeSats } = quoteVaultDeposit(state.navSats, state.supply, deposit, descriptor.beacon.depositFeeBps)
  const minimum = minShares ?? mintedShares
  bound(mintedShares, 1n, MAX_SUPPLY - state.supply, 'minted shares'); bound(minimum, 1n, mintedShares, 'minimum shares')
  const builder = contract.functions.subscribe({ arkadeScript: [deposit, minimum] }).from({ ...position.coin, sourceTx: position.sourceTx }).from(coin, unlocker)
    .to([{ script: contract.pkScript, amount: BigInt(position.coin.value) + deposit }, { script, amount: BigInt(member.value) - deposit }])
    .withPacket(Packet.create([controlGroup(descriptor), AssetGroup.create(ids(descriptor).shares, null, [], [AssetOutput.create(1, mintedShares)], [])]))
  addState(builder, { ...state, supply: nextSupply, navSats: nextNavSats })
  return { builder, mintedShares, nextSupply, feeSats }
}

export function poolRedemptionPacket(descriptor: PoolGameDescriptor, held: bigint, remaining: bigint, retire: boolean): ExtensionPacket {
  return Packet.create([controlGroup(descriptor, retire),
    AssetGroup.create(ids(descriptor).shares, null, [AssetInput.create(1, held)], remaining ? [AssetOutput.create(1, remaining)] : [], [])])
}

export function buildPoolRedemption(contract: Contract, descriptor: PoolGameDescriptor, position: PoolGamePosition,
  member: NormalizedExtendedVirtualCoin, burnShares: bigint, minSats?: bigint, authorization?: PoolFreshAuthorization): PoolRedemptionBuild {
  assertPosition(contract, descriptor, position); idle(position)
  const { state } = position, { script, coin, unlocker } = freshMemberInput(contract, descriptor, member, authorization), held = member.assets?.[0]?.amount ?? 0n
  if (member.assets?.length !== 1 || member.assets[0].assetId !== descriptor.shareAssetId) throw new Error('Redemption requires a sole-share coin')
  bound(held, 1n, state.supply, 'member shares'); bound(burnShares, 1n, held, 'share burn')
  const { payoutSats, nextSupply, nextNavSats, feeSats } = quoteVaultWithdrawal(state.navSats, state.supply, burnShares, descriptor.beacon.withdrawalFeeBps)
  const minimum = minSats ?? payoutSats
  bound(minimum, 1n, payoutSats, 'minimum redemption')
  const remaining = held - burnShares
  const builder = contract.functions.redeem({ arkadeScript: [burnShares, minimum] }).from({ ...position.coin, sourceTx: position.sourceTx }).from(coin, unlocker)
    .withPacket(poolRedemptionPacket(descriptor, held, remaining, nextSupply === 0n))
  if (nextSupply === 0n) {
    builder.to([{ script, amount: BigInt(member.value) + state.navSats }, { script: policy(descriptor), amount: POOL_RESERVE_SATS }])
  } else {
    const next = { ...state, supply: nextSupply, navSats: nextNavSats }
    bound(next.navSats, 1n, MAX_NAV, 'remaining NAV')
    builder.to([{ script: contract.pkScript, amount: BigInt(position.coin.value) - payoutSats }, { script, amount: BigInt(member.value) + payoutSats }])
    addState(builder, next)
  }
  return { builder, payoutSats, nextSupply, feeSats }
}

export function buildPoolShareCashRelease(member: NormalizedExtendedVirtualCoin, shareAssetId: string,
  serverUnrollScript: CSVMultisigTapscript.Type): { arkTx: Transaction; checkpoints: Transaction[]; inputs: ArkTxInput[]; outputs: Array<ReturnType<Transaction['getOutput']>>; cashSats: bigint } {
  const script = VtxoScript.decode(member.tapTree).pkScript
  if (member.assets?.length !== 1 || member.assets[0].assetId !== shareAssetId || member.assets[0].amount <= 0n ||
      hex.encode(script) !== member.script || !Number.isSafeInteger(member.value) || member.value < 660 || isVtxoSpent(member) || member.isSwept || member.isUnrolled) {
    throw new Error('Cash release requires an available sole-share carrier with 330 sats of releasable cash')
  }
  const inputs = [{ txid: member.txid, vout: member.vout, value: member.value, tapTree: member.tapTree, tapLeafScript: member.forfeitTapLeafScript }]
  const cashSats = BigInt(member.value) - 330n
  const outputs = [{ script, amount: 330n }, { script, amount: cashSats }, Extension.create([Packet.create([
    AssetGroup.create(AssetId.fromString(shareAssetId), null, [AssetInput.create(0, member.assets[0].amount)], [AssetOutput.create(0, member.assets[0].amount)], []),
  ])]).txOut()]
  return { ...buildOffchainTx(inputs, outputs, serverUnrollScript), inputs, outputs, cashSats }
}

async function walletClient(wallet: Wallet, reads?: RenewalReads): Promise<arkade.Arkade> {
  const getInfo = () => wallet.getArkadeInfo({ requireLive: true })
  const info = await (reads ? reads.read('info', getInfo) : getInfo())
  return arkade.Arkade.connect({ arkade: { getInfo: async () => info }, indexer: wallet.indexerProvider, network: wallet.network })
}

export async function verifyPoolBootstrap(contract: Contract, descriptor: PoolGameDescriptor, indexer: Indexer): Promise<{ navSats: bigint; supply: bigint }> {
  const { navSats, supply } = await readPoolBootstrapSources(contract, descriptor, createPoolTransactionReader(indexer))
  return { navSats, supply }
}

export async function readPoolBootstrapSources(contract: Contract, descriptor: PoolGameDescriptor, read: TxidBatchReader<Transaction>, headTxid?: string) {
  assertContract(contract, descriptor)
  const { control, shares } = ids(descriptor)
  if (!same(control.txid, shares.txid)) throw new Error('Pool bootstrap assets must share one genesis transaction')
  const requested = [hex.encode(control.txid), descriptor.bootstrapTxid]
  if (headTxid !== undefined && headTxid !== descriptor.bootstrapTxid) requested.push(headTxid)
  const [genesis, activation, headSource] = await read.requireAll(requested)
  const groups = Extension.fromTx(genesis).getAssetPacket()?.groups
  const cg = groups?.[control.groupIndex], sg = groups?.[shares.groupIndex]
  if (!cg?.isIssuance() || cg.controlAsset || cg.outputs.length !== 1 || cg.outputs[0].amount !== 1n ||
      !sg?.isIssuance() || sg.outputs.length !== 1 || sg.controlAsset?.ref.type !== AssetRefType.ByGroup ||
      sg.controlAsset.ref.groupIndex !== (descriptor.beacon.elasticDirect ? 0 : control.groupIndex)) throw new Error('Invalid pool genesis authority')
  const lanes = descriptor.beacon.elasticDirect === 1 ? elasticDescriptors(descriptor) : undefined
  const supply = total(sg.outputs), tail = lanes ? lanes.length + 1 : 2
  if (lanes) {
    if (groups?.length !== tail || sg.outputs[0].vout !== 1 || supply % POOL_SHARE_UNITS_PER_SAT !== 0n ||
        groups.some((group, i) => i !== 1 && (!group.isIssuance() || group.controlAsset || group.outputs.length !== 1 ||
          group.outputs[0].amount !== 1n || group.outputs[0].vout !== 0))) throw new Error('Invalid elastic vault issuance')
  }
  const checkpoints = descriptor.checkpointPsbts.map(encoded => Transaction.fromPSBT(base64.decode(encoded)))
  if (activation.inputsLength !== 2 || activation.outputsLength !== tail + 2 || checkpoints.length !== 2 || new Set(checkpoints.map(tx => tx.id)).size !== 2) throw new Error('Invalid pool activation shape')
  for (const [vin, output] of [cg.outputs[0], sg.outputs[0]].entries()) {
    const input = activation.getInput(vin), checkpoint = checkpoints.find(tx => tx.id === hex.encode(input.txid!))
    if (!checkpoint || input.index !== 0 || checkpoint.inputsLength !== 1 || checkpoint.outputsLength !== 2 ||
        hex.encode(checkpoint.getInput(0).txid!) !== genesis.id || checkpoint.getInput(0).index !== output.vout ||
        checkpoint.getOutput(0).amount !== genesis.getOutput(output.vout).amount || checkpoint.getOutput(1).amount !== 0n || !same(checkpoint.getOutput(1).script, P2A.script)) throw new Error('Pool activation does not directly spend its genesis')
  }
  const transfer = Extension.fromTx(activation).getAssetPacket(), controlMoved = transfer?.groups.find(group => group.assetId?.toString() === control.toString()), sharesMoved = transfer?.groups.find(group => group.assetId?.toString() === shares.toString())
  const slot = lanes ? control.groupIndex : 0
  const output = activation.getOutput(slot), state = readState(activation, output.amount!, descriptor)
  let siblingValue = 0n
  if (lanes) {
    const nav = supply / POOL_SHARE_UNITS_PER_SAT
    if (nav < 330n || nav > MAX_NAV || readState(activation, activation.getOutput(0).amount!, lanes[0]).activeCount !== 0 ||
        activation.getOutput(1).amount !== genesis.getOutput(1).amount) throw new Error('Invalid elastic vault activation')
    for (const lane of lanes) {
      const index = ids(lane).control.groupIndex
      const allocation = index === 0 ? nav : 0n
      const carried = transfer?.groups.find(group => group.assetId?.toString() === lane.controlAssetId)
      const target = activation.getOutput(index)
      const script = index === slot ? contract.pkScript : createPoolGameVault(contract.client, lane).pkScript
      if (target.amount !== allocation + POOL_RESERVE_SATS || !same(target.script, script) ||
          carried?.inputs.length !== 1 || carried.inputs[0].vin !== 0 || carried.inputs[0].amount !== 1n ||
          carried.outputs.length !== 1 || carried.outputs[0].vout !== index || carried.outputs[0].amount !== 1n) {
        throw new Error('Invalid elastic vault activation')
      }
      if (index !== slot) siblingValue += target.amount
    }
  }
  if (transfer?.groups.length !== tail || transfer.groups.some(group => group.isIssuance() || group.isReissuance()) ||
      controlMoved?.inputs.length !== 1 || controlMoved.inputs[0].vin !== 0 || controlMoved.inputs[0].amount !== 1n ||
      controlMoved.outputs.length !== 1 || controlMoved.outputs[0].vout !== slot || controlMoved.outputs[0].amount !== 1n ||
      sharesMoved?.inputs.length !== 1 || sharesMoved.inputs[0].vin !== 1 || sharesMoved.inputs[0].amount !== supply ||
      sharesMoved.outputs.length !== 1 || sharesMoved.outputs[0].vout !== 1 || sharesMoved.outputs[0].amount !== supply ||
      !same(output.script, contract.pkScript) || state.phase !== 'idle' || state.supply !== supply ||
      !same(activation.getOutput(1).script, genesis.getOutput(sg.outputs[0].vout).script!) ||
      output.amount! + siblingValue + activation.getOutput(1).amount! !== genesis.getOutput(cg.outputs[0].vout).amount! + genesis.getOutput(sg.outputs[0].vout).amount! ||
      activation.getOutput(tail).amount !== 0n || !Extension.isExtension(activation.getOutput(tail).script!) || activation.getOutput(tail + 1).amount !== 0n || !same(activation.getOutput(tail + 1).script, P2A.script)) throw new Error('Pool activation changes genesis supply or destinations')
  return { navSats: state.navSats, supply, activation, headSource: headSource as Transaction | undefined }
}

async function waitFor<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 60_000
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 500))
  }
}

export interface PoolBootstrapStage {
  arkTxid: string
  arkTx: string
  checkpointTxs: string[]
  inputOutpoints: Array<{ txid: string; vout: number }>
  submitted: boolean
  finalizeCheckpointTxs?: string[]
  confirmed?: boolean
}
export interface PoolBootstrapJournal {
  version: 1
  optionsHash: string
  descriptor?: PoolGameDescriptor
  genesis?: PoolBootstrapStage
  activation?: PoolBootstrapStage
  complete?: boolean
}
export interface PoolBootstrapPersistence {
  assertProofCurrent?(fundedAt: number): void
  load(): Promise<PoolBootstrapJournal | undefined>
  save(journal: PoolBootstrapJournal): Promise<void>
}
const bootstrapHolds = new WeakMap<Wallet, Map<string, VtxoReservation>>()
const bootstrapRunning = new WeakSet<Wallet>()

function bootstrapHold(wallet: Wallet, key: string, points: PoolBootstrapStage['inputOutpoints']): void {
  let held = bootstrapHolds.get(wallet)
  if (!held) { held = new Map(); bootstrapHolds.set(wallet, held) }
  const previous = held.get(key)
  if (previous) {
    if (canonical(previous.outpoints) !== canonical(points)) throw new Error('Bootstrap reservation changed its committed inputs')
  } else held.set(key, wallet.reserveVtxos(points))
}
function releaseBootstrapHold(wallet: Wallet, key: string): void {
  const held = bootstrapHolds.get(wallet)
  held?.get(key)?.release(); held?.delete(key)
}
export function restorePoolBootstrapHolds(wallet: Wallet, journal: PoolBootstrapJournal): void {
  if (journal.version !== 1 || !/^[a-f0-9]{64}$/.test(journal.optionsHash)) throw new Error('Invalid pool bootstrap journal')
  for (const name of ['genesis', 'activation'] as const) {
    const stage = journal[name]
    if (stage && !stage.confirmed) {
      bootstrapTransactions(stage)
      bootstrapHold(wallet, `${journal.optionsHash}:${name}`, stage.inputOutpoints)
    }
  }
  if (journal.genesis && !journal.activation?.confirmed) bootstrapHold(wallet, `${journal.optionsHash}:activation`,
    [{ txid: journal.genesis.arkTxid, vout: 0 }, { txid: journal.genesis.arkTxid, vout: 1 }])
}
function bootstrapTransactions(stage: PoolBootstrapStage) {
  const arkTx = Transaction.fromPSBT(base64.decode(stage.arkTx)), checkpoints = stage.checkpointTxs.map(value => Transaction.fromPSBT(base64.decode(value)))
  if (arkTx.id !== stage.arkTxid || checkpoints.length !== arkTx.inputsLength || stage.inputOutpoints.length !== checkpoints.length ||
      new Set(checkpoints.map(value => value.id)).size !== checkpoints.length) throw new Error('Invalid saved bootstrap transaction')
  assertAllowedSighashTypes(arkTx)
  const ordered = Array.from({ length: arkTx.inputsLength }, (_, vin) => {
    const input = arkTx.getInput(vin), point = stage.inputOutpoints[vin]
    const checkpoint = checkpoints.find(value => value.id === hex.encode(input.txid ?? new Uint8Array()))
    if (!checkpoint || input.index !== 0 || checkpoint.inputsLength !== 1 || !point ||
        hex.encode(checkpoint.getInput(0).txid ?? new Uint8Array()) !== point.txid || checkpoint.getInput(0).index !== point.vout) throw new Error('Bootstrap checkpoints changed their original inputs')
    assertAllowedSighashTypes(checkpoint)
    return checkpoint
  })
  if (new Set(stage.inputOutpoints.map(value => `${value.txid}:${value.vout}`)).size !== stage.inputOutpoints.length) throw new Error('Duplicate bootstrap input')
  return { arkTx, checkpoints: ordered }
}
async function bootstrapAccepted(wallet: Wallet, stage: PoolBootstrapStage): Promise<boolean> {
  return !!await indexedPoolSpend(wallet.indexerProvider, bootstrapTransactions(stage))
}
async function signBootstrapStage(wallet: Wallet, built: ReturnType<typeof buildOffchainTx>): Promise<PoolBootstrapStage> {
  const signed = await wallet.identity.sign(built.arkTx.clone())
  approvedTransaction(built.arkTx, signed)
  const checkpoints = await Promise.all(built.checkpoints.map(async value => {
    const result = await wallet.identity.sign(value.clone())
    approvedTransaction(value, result)
    return result
  }))
  return { arkTxid: signed.id, arkTx: base64.encode(signed.toPSBT()), checkpointTxs: checkpoints.map(value => base64.encode(value.toPSBT())),
    inputOutpoints: built.checkpoints.map(value => ({ txid: hex.encode(value.getInput(0).txid!), vout: value.getInput(0).index! })), submitted: false }
}

export async function signPoolWalletStage(wallet: Wallet, built: ReturnType<typeof buildOffchainTx>): Promise<PoolBootstrapStage> {
  return signBootstrapStage(wallet, built)
}
export async function verifyPoolWalletStage(wallet: Wallet, stage: PoolBootstrapStage): Promise<boolean> {
  try { return await bootstrapAccepted(wallet, stage) }
  catch (error) { if (error instanceof PoolSpendConflict) return false; throw error }
}
/** A journal owner can recheck its saved stage at both sends, after any
 * asynchronous index checks. A thrown error leaves the original stage resumable. */
export async function submitPoolWalletStage(wallet: Wallet, stage: PoolBootstrapStage,
  save: (next: PoolBootstrapStage) => Promise<void>, beforeSend?: () => void): Promise<PoolBootstrapStage> {
  let current = stage
  const built = bootstrapTransactions(current)
  const isIndexed = async (batchSuccessor = false) =>
    !!await indexedPoolSpend(wallet.indexerProvider, built, { batchSuccessor })
  if (!await isIndexed()) {
    if (!current.finalizeCheckpointTxs) {
      current = { ...current, submitted: true }
      await save(current)
      beforeSend?.()
      const response = await wallet.arkProvider.submitTx(current.arkTx, current.checkpointTxs)
      if (response.arkTxid !== current.arkTxid) throw new Error('Wallet staging submission changed its approved transaction ID')
      const pairs = matchServerCheckpoints(response.signedCheckpointTxs, built.checkpoints, 'pool wallet stage')
      const checkpoints = pairs.map(({ server, local }) => {
        approvedTransaction(local, server)
        return server.combine(local)
      })
      current = { ...current, finalizeCheckpointTxs: checkpoints.map(tx => base64.encode(tx.toPSBT())) }
      await save(current)
    }
    const pairs = matchServerCheckpoints(current.finalizeCheckpointTxs!, built.checkpoints, 'saved pool wallet stage')
    for (const { server, local } of pairs) {
      approvedTransaction(local, server)
      const required = local.getInput(0).tapScriptSig ?? []
      if (!required.length || required.some(([key, sig]) => !(server.getInput(0).tapScriptSig ?? [])
        .some(([other, value]) => same(key.pubKey, other.pubKey) && same(key.leafHash, other.leafHash) && same(sig, value)))) {
        throw new Error('Wallet staging finalization removed an approved owner signature')
      }
    }
    // One-shot submission may already have published the complete spend.
    if (!await isIndexed(true)) {
      beforeSend?.()
      await wallet.arkProvider.finalizeTx(current.arkTxid, current.finalizeCheckpointTxs!)
      await waitFor(async () => await isIndexed(true) ? true : undefined, 'pool wallet staging exact spend proof')
    }
  }
  current = { ...current, confirmed: true }
  await save(current)
  return current
}

export async function bootstrapPool(wallet: Wallet, options: PoolBootstrapRequest & { network: string; operatorUrl: string; operatorPubkey?: string; operatorPayoutPkScript?: string }, persistence: PoolBootstrapPersistence): Promise<{ descriptor: PoolGameDescriptor; snapshot: PoolGameSnapshot }> {
  if (!persistence || typeof persistence.load !== 'function' || typeof persistence.save !== 'function') throw new Error('Durable pool bootstrap persistence is required')
  if (bootstrapRunning.has(wallet)) throw new Error('Pool bootstrap is already running for this wallet')
  bootstrapRunning.add(wallet)
  let client: arkade.Arkade | undefined, journal: PoolBootstrapJournal | undefined, optionsHash: string | undefined
  try {
    const initialNavSats = BigInt(options.initialNavSats)
    bound(initialNavSats, 330n, MAX_NAV, 'initial NAV')
    if (typeof options.name !== 'string' || !options.name.trim() || options.name.length > 80) throw new Error('Invalid pool name')
    const operatorUrl = new URL(options.operatorUrl).toString().replace(/\/+$/, '')
    if (!/^https?:/.test(operatorUrl)) throw new Error('Invalid pool operator URL')
    const info = await wallet.getArkadeInfo({ requireLive: true })
    if (info.network !== options.network) throw new Error('Pool bootstrap network differs from the wallet operator')
    client = await walletClient(wallet)
    const address = await wallet.getAddress(), script = ArkAddress.decode(address).pkScript
    const operatorPubkey = options.operatorPubkey ?? hex.encode(await wallet.identity.xOnlyPublicKey())
    if (options.operatorFeeBps !== undefined && options.operatorFeeBps !== 0) throw new Error('Beacon vault requires zero operator fees')
    const preview: PoolGameDescriptor = { version: 1, name: options.name.trim(), network: options.network, operatorUrl,
      controlAssetId: AssetId.create('11'.repeat(32), 0).toString(), shareAssetId: AssetId.create('11'.repeat(32), 1).toString(),
      operatorPubkey, operatorPayoutPkScript: options.operatorPayoutPkScript ?? hex.encode(script), operatorFeeBps: 0,
      minHouseEdgeBps: options.minHouseEdgeBps ?? 0, maxStakeBps: options.maxStakeBps ?? 2000, bootstrapTxid: '', checkpointPsbts: ['', ''],
      beacon: validateBeaconVaultPolicy(options.beacon) }
    const previewContract = createPoolGameVault(client, preview)
    const elastic = preview.beacon.elasticDirect === 1
    const games = elastic ? elasticDescriptors(preview).slice(1).map(lane => hex.encode(createPoolGameVault(client!, lane).pkScript)) : []
    optionsHash = hex.encode(sha256(new TextEncoder().encode(JSON.stringify({ initialNavSats: String(initialNavSats), descriptor: preview,
      walletPubkey: hex.encode(await wallet.identity.xOnlyPublicKey()), memberScript: hex.encode(script), script: hex.encode(previewContract.pkScript),
      artifact: beaconVaultArtifact(preview.beacon, elastic), ...(elastic && { games, gameArtifact: beaconVaultArtifact(preview.beacon) }) }))))
    journal = await persistence.load()
    if (info.network === 'mutinynet' && !journal?.genesis && preview.beacon.atomicLiquidity !== 1) {
      throw new Error('New MutinyNet vaults require batched liquidity transfers')
    }
    if (info.network === 'mutinynet' && !journal?.genesis && preview.beacon.drand !== 'evmnet') {
      throw new Error('New MutinyNet vaults require drand evmnet')
    }
    if (journal && (journal.version !== 1 || journal.optionsHash !== optionsHash)) throw new Error('Saved pool bootstrap belongs to different options, wallet or compiler artifact')
    if (journal?.descriptor && canonical({ ...journal.descriptor, controlAssetId: preview.controlAssetId, shareAssetId: preview.shareAssetId,
      bootstrapTxid: '', checkpointPsbts: ['', ''] }) !== canonical(preview)) throw new Error('Saved bootstrap descriptor changed its constructor policy')
    journal ??= { version: 1, optionsHash }
    restorePoolBootstrapHolds(wallet, journal)
    const save = async (next: PoolBootstrapJournal) => {
      await persistence.save(next)
      journal = next
    }
    let proofAt: number | undefined
    const assertCurrent = () => {
      if (proofAt === undefined) return
      const age = Date.now() - proofAt
      if (age < 0 || age > 15 * 60_000) throw new Error('Beacon check funding must be from the last 15 minutes')
      persistence.assertProofCurrent?.(proofAt)
    }
    const checkFunding = async () => {
      if (info.network !== 'mutinynet' && options.quicknetCheck === undefined) return
      if (preview.beacon.admissionProof !== 1) throw new Error('A beacon admission check is required for new vaults')
      proofAt = await assertRecentQuicknetCheck(client!, options.quicknetCheck, preview.beacon.drand)
      assertCurrent()
    }
    const confirm = async (name: 'genesis' | 'activation') => {
      let stage = journal![name]!
      const key = `${optionsHash}:${name}`
      bootstrapHold(wallet, key, stage.inputOutpoints)
      if (!await bootstrapAccepted(wallet, stage)) {
        if (stage.finalizeCheckpointTxs) await wallet.arkProvider.finalizeTx(stage.arkTxid, stage.finalizeCheckpointTxs)
        else {
          // 'submitted' is a write-ahead intent. A crash can leave it set without a
          // network request. Reconcile first, then gate every unconfirmed genesis send.
          const issuing = name === 'genesis' && !stage.confirmed && !journal!.activation
          if (issuing && proofAt === undefined) await checkFunding()
          if (issuing) assertCurrent()
          stage = { ...stage, submitted: true }
          await save({ ...journal!, [name]: stage })
          // Saving can outlast the check or race a refusal in another vault.
          if (issuing) assertCurrent()
          const response = await wallet.arkProvider.submitTx(stage.arkTx, stage.checkpointTxs)
          if (response.arkTxid !== stage.arkTxid) throw new Error('Bootstrap submission returned a different transaction ID')
          const built = bootstrapTransactions(stage), matched = matchServerCheckpoints(response.signedCheckpointTxs, built.checkpoints, 'pool bootstrap')
          const carriesOwner = matched.every(({ server, local }) => (local.getInput(0).tapScriptSig ?? []).every(([key, sig]) =>
            (server.getInput(0).tapScriptSig ?? []).some(([other, value]) => same(key.pubKey, other.pubKey) && same(key.leafHash, other.leafHash) && same(sig, value))))
          const final = matched.map(({ server, local }) => {
            approvedTransaction(local, server)
            return server.combine(local)
          })
          if (!carriesOwner) {
            stage = { ...stage, finalizeCheckpointTxs: final.map(value => base64.encode(value.toPSBT())) }
            await save({ ...journal!, [name]: stage })
            await wallet.arkProvider.finalizeTx(stage.arkTxid, stage.finalizeCheckpointTxs!)
          }
        }
        await waitFor(async () => await bootstrapAccepted(wallet, stage) ? true : undefined, `pool ${name} exact spend proof`)
      }
      await save({ ...journal!, [name]: { ...stage, confirmed: true } })
      releaseBootstrapHold(wallet, key)
    }
    const supply = initialNavSats * POOL_SHARE_UNITS_PER_SAT
    const extraControls = elastic ? 4 : 0
    const capital = initialNavSats + BigInt(1 + extraControls) * POOL_RESERVE_SATS
    if (!journal.genesis) {
      await checkFunding()
      const target = capital + 330n, coins: NormalizedExtendedVirtualCoin[] = []
      const plain = (await wallet.getSpendableVtxos({ requireSynced: true, genericallySpendableOnly: true })).filter(coin => !coin.assets?.length)
      const minimumExpiry = Date.now() + (poolInputPolicy(client).minTTL + 120) * 1000
      const available = plain.filter(coin => coin.expiresAtHeight === undefined && coin.expiresAt && coin.expiresAt.getTime() >= minimumExpiry).sort((a, b) => b.value - a.value)
      let selected = 0n
      for (const coin of available) { if (selected >= target) break; coins.push(coin); selected += BigInt(coin.value) }
      if (selected < target) {
        if (plain.reduce((sum, coin) => sum + BigInt(coin.value), 0n) >= target) throw new Error('Renew plain wallet capital before bootstrapping the pool; its lifetime must cover the recovery window')
        throw new Error('Insufficient plain capital to bootstrap the pool and its carriers')
      }
      bootstrapHold(wallet, `${optionsHash}:genesis`, coins.map(coin => ({ txid: coin.txid, vout: coin.vout })))
      const change = selected - target, founderCarrier = 330n + (change < 330n ? change : 0n)
      const singleton = () => AssetGroup.create(null, null, [], [AssetOutput.create(0, 1n)], [])
      const genesisPacket = Packet.create([singleton(), AssetGroup.create(null, AssetRef.fromGroupIndex(0), [], [AssetOutput.create(1, supply)], []),
        ...Array.from({ length: extraControls }, singleton)])
      const outputs = [{ script, amount: capital }, { script, amount: founderCarrier }, ...(change >= 330n ? [{ script, amount: change }] : []), Extension.create([genesisPacket]).txOut()]
      const built = buildOffchainTx(coins.map(coin => ({ txid: coin.txid, vout: coin.vout, value: coin.value, tapTree: coin.tapTree, tapLeafScript: coin.forfeitTapLeafScript })), outputs, client.checkpoint)
      assertCurrent()
      const genesis = await signBootstrapStage(wallet, built)
      const descriptor = { ...preview, controlAssetId: AssetId.create(genesis.arkTxid, 0).toString(), shareAssetId: AssetId.create(genesis.arkTxid, 1).toString() }
      await save({ ...journal, descriptor, genesis })
      restorePoolBootstrapHolds(wallet, journal)
    }
    await confirm('genesis')
    const descriptor = journal.descriptor!
    if (!descriptor || descriptor.controlAssetId !== AssetId.create(journal.genesis!.arkTxid, 0).toString() || descriptor.shareAssetId !== AssetId.create(journal.genesis!.arkTxid, 1).toString()) throw new Error('Bootstrap descriptor changed its saved genesis asset IDs')
    const contract = createPoolGameVault(client, descriptor)
    if (!journal.activation) {
      const genesis = Transaction.fromPSBT(base64.decode(journal.genesis!.arkTx))
      const genesisCoins = await waitFor(async () => {
        const owned = await wallet.getVtxos({ withRecoverable: false })
        const control = owned.find(coin => coin.txid === genesis.id && coin.vout === 0), shares = owned.find(coin => coin.txid === genesis.id && coin.vout === 1)
        return control && shares ? [control, shares] as const : undefined
      }, 'pool genesis outputs')
      bootstrapHold(wallet, `${optionsHash}:activation`, genesisCoins.map(coin => ({ txid: coin.txid, vout: coin.vout })))
      const peers = elastic ? elasticDescriptors(descriptor).slice(1) : []
      const outputs = [{ script: contract.pkScript, amount: initialNavSats + POOL_RESERVE_SATS }, { script, amount: genesis.getOutput(1).amount! },
        ...peers.map(peer => ({ script: createPoolGameVault(client!, peer).pkScript, amount: POOL_RESERVE_SATS })),
        Extension.create([Packet.create([controlGroup(descriptor), AssetGroup.create(ids(descriptor).shares, null, [AssetInput.create(1, supply)], [AssetOutput.create(1, supply)], []),
          ...peers.map((peer, i) => AssetGroup.create(ids(peer).control, null, [AssetInput.create(0, 1n)], [AssetOutput.create(i + 2, 1n)], []))]),
          ...poolStatePackets({ supply, phase: 'idle' })]).txOut()]
      const built = buildOffchainTx(genesisCoins.map(coin => ({ txid: coin.txid, vout: coin.vout, value: coin.value, tapTree: coin.tapTree, tapLeafScript: coin.forfeitTapLeafScript })), outputs, client.checkpoint)
      const activation = await signBootstrapStage(wallet, built)
      await save({ ...journal, descriptor: { ...descriptor, bootstrapTxid: activation.arkTxid, checkpointPsbts: activation.checkpointTxs as [string, string] }, activation })
    }
    await confirm('activation')
    const finalDescriptor = journal.descriptor!
    await verifyPoolBootstrap(contract, finalDescriptor, wallet.indexerProvider)
    const snapshot = await waitFor(() => readPoolSnapshot(contract, finalDescriptor, wallet.indexerProvider), 'pool activation')
    await save({ ...journal, complete: true })
    return { descriptor: finalDescriptor, snapshot }
  } catch (error) {
    if (optionsHash) {
      try {
        const saved = await persistence.load()
        if (saved) restorePoolBootstrapHolds(wallet, saved)
        if (!saved?.genesis) releaseBootstrapHold(wallet, `${optionsHash}:genesis`)
        if (!saved?.genesis && !saved?.activation) releaseBootstrapHold(wallet, `${optionsHash}:activation`)
      } catch { /* Failed storage reads cannot prove that a saved financial intent is absent. */ }
    }
    throw error
  } finally { bootstrapRunning.delete(wallet); await client?.dispose() }
}

export async function readPoolState(wallet: Wallet, descriptor: PoolGameDescriptor): Promise<PoolGameSnapshot | undefined> {
  const client = await walletClient(wallet)
  try { return await readPoolSnapshot(createPoolGameVault(client, descriptor), descriptor, wallet.indexerProvider) }
  finally { client.dispose() }
}

function canonical(value: unknown): string {
  if (value instanceof Uint8Array) return `bytes:${hex.encode(value)}`
  if (typeof value === 'bigint') return `bigint:${value}`
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
  return JSON.stringify(value) ?? 'undefined'
}

function signingData(tx: Transaction, vin: number): unknown {
  const { tapScriptSig, partialSig, tapKeySig, ...input } = tx.getInput(vin)
  void tapScriptSig; void partialSig; void tapKeySig
  return { ...input, sighashType: input.sighashType ?? 0 }
}

function approvedTransaction(local: Transaction, received: Transaction, allowedSighashTypes = [0]): Transaction {
  assertAllowedSighashTypes(received, allowedSighashTypes)
  if (local.id !== received.id || local.inputsLength !== received.inputsLength || local.outputsLength !== received.outputsLength) throw new Error('Pool submission differs from the approved transaction')
  for (let i = 0; i < local.inputsLength; i++) if (canonical(signingData(local, i)) !== canonical(signingData(received, i))) throw new Error('Pool submission changed signing metadata')
  for (let i = 0; i < local.outputsLength; i++) if (canonical(local.getOutput(i)) !== canonical(received.getOutput(i))) throw new Error('Pool submission changed output metadata')
  return Transaction.fromPSBT(local.toPSBT())
}

export interface PoolRenewalDraft {
  proof: Transaction
  message: Proof.RegisterMessage
  inputs: arkade.ArkadeBatchInput[]
  session: SignerSession
  feeSats: bigint
  expectedHead: { txid: string; vout: number }
}

export interface PoolRenewalJournal {
  version: 1
  contractScript: string
  expectedHead: { txid: string; vout: number }
  proof: string
  message: Proof.RegisterMessage
  feeSats: string
  intentId?: string
  registrationAttempted?: boolean
  commitmentTxid?: string
  nextHead?: { txid: string; vout: number }
  status: 'prepared' | 'authorized' | 'registered' | 'confirmed'
  rescue?: true
}

export interface PoolRenewalPersistence {
  load(): Promise<PoolRenewalJournal | undefined>
  save(journal: PoolRenewalJournal): Promise<void>
  abandon?(journal: PoolRenewalJournal): Promise<void>
  loadSession?: PoolRenewalSessionPersistence['load']
  saveSession?: PoolRenewalSessionPersistence['save']
  loadReplay?: PoolBatchReplayPersistence['load']
  saveReplay?: PoolBatchReplayPersistence['save']
}

export interface PoolRenewalReceipt {
  intentId: string | null
  proofTxid: string
  commitmentTxid: string
  nextHead: { txid: string; vout: number }
  snapshot: PoolGameSnapshot
  feeSats: string
}

function preservedPoolPackets(tx: Transaction): ExtensionPacket[] {
  return Extension.fromTx(tx).getPackets().filter(entry => entry.type() >= 32 && entry.type() <= 37 || entry.type() === 47)
}

function samePoolPackets(first: Transaction, second: Transaction): boolean {
  const encode = (tx: Transaction) => preservedPoolPackets(tx).map(entry => [entry.type(), hex.encode(entry.serialize())]).sort(([a], [b]) => Number(a) - Number(b))
  return canonical(encode(first)) === canonical(encode(second))
}

export async function buildPoolRenewalIntent(wallet: Wallet, contract: Contract, descriptor: PoolGameDescriptor, position: PoolGamePosition,
  options: { sponsor?: NormalizedExtendedVirtualCoin; validSeconds?: number; session?: SignerSession; signal?: AbortSignal } = {}): Promise<PoolRenewalDraft> {
  assertPosition(contract, descriptor, position)
  const { read, indexer } = renewalReads(wallet, 'vault', descriptor.controlAssetId, options.signal)
  const indexed = (await indexer.getVtxos({ outpoints: [{ txid: position.coin.txid, vout: position.coin.vout }], spendableOnly: false })).vtxos
  if (indexed.length !== 1 || isVtxoSpent(indexed[0]) || indexed[0].isUnrolled || indexed[0].value !== position.coin.value || indexed[0].script !== hex.encode(contract.pkScript)) throw new Error('Pool renewal head is unavailable')
  const sponsor = options.sponsor, unlocker = contract.unlock.renew()
  if (!unlocker.fn.arkadeScript) throw new Error('Pool renewal covenant is unavailable')
  const control: arkade.ArkadeExtendedVirtualCoin = { ...indexed[0], tapTree: contract.tapTree,
    forfeitTapLeafScript: unlocker.fn.tapLeafScript, proofTapLeafScript: unlocker.fn.tapLeafScript, arkadeScriptBytes: unlocker.fn.arkadeScript }
  control.operatorKeyTweaks = contract.vtxoScript.operatorKeyTweaks(unlocker.fn)
  const inputs: arkade.ArkadeBatchInput[] = [control]
  let sponsorScript: Uint8Array | undefined
  if (sponsor) {
    sponsorScript = memberInput(contract, sponsor).script
    if (sponsor.assets?.length) throw new Error('Pool renewal sponsor must be a plain coin')
    const found = (await indexer.getVtxos({ outpoints: [{ txid: sponsor.txid, vout: sponsor.vout }], spendableOnly: false })).vtxos
    if (found.length !== 1 || isVtxoSpent(found[0]) || found[0].value !== sponsor.value || found[0].script !== sponsor.script) throw new Error('Pool renewal sponsor is unavailable')
    inputs.push({ ...sponsor, isSwept: found[0].isSwept, isSpent: found[0].isSpent, isUnrolled: found[0].isUnrolled, arkadeScriptBytes: new Uint8Array() })
  }
  const info = await read('info', () => wallet.getArkadeInfo({ requireLive: true })), estimator = new Estimator(info.fees.intentFee)
  let feeSats = 0n
  const outputs = () => [{ script: contract.pkScript, amount: BigInt(position.coin.value) },
    ...(sponsor ? [{ script: sponsorScript!, amount: BigInt(sponsor.value) - feeSats }] : [])]
  let stable = false
  for (let i = 0; i < 16; i++) {
    const fee = BigInt(estimator.evaluate(inputs.map(input => toOffchainInputFeeParams(input as NormalizedExtendedVirtualCoin)), [],
      outputs().map(output => ({ amount: output.amount, script: hex.encode(output.script) })), []).satoshis)
    if (fee === feeSats) { stable = true; break }
    feeSats = fee
    if (!sponsor && feeSats) throw new Error('Pool renewal needs a plain sponsor for the operator intent fee')
    bound(feeSats, 0n, 100_000n, 'renewal fee')
    if (sponsor && BigInt(sponsor.value) - feeSats < 330n) throw new Error('Pool renewal sponsor cannot cover the intent fee and its carrier')
  }
  if (!stable) throw new Error('Pool renewal fee did not converge')
  const validSeconds = options.validSeconds ?? 120
  if (!Number.isSafeInteger(validSeconds) || validSeconds < 30 || validSeconds > 600) throw new Error('Invalid pool renewal validity window')
  const session = options.session ?? wallet.identity.signerSession(), now = Math.floor(Date.now() / 1000)
  const message: Proof.RegisterMessage = { type: 'register', onchain_output_indexes: [], valid_at: now - 1,
    expire_at: now + validSeconds, cosigners_public_keys: [hex.encode(await session.getPublicKey())] }
  const packets: ExtensionPacket[] = [Packet.create([AssetGroup.create(ids(descriptor).control, null, [AssetInput.create(1, 1n)], [AssetOutput.create(0, 1n)], [])]),
    EmulatorPacket.create([{ vin: 1, script: unlocker.fn.arkadeScript, witness: new Uint8Array([0]) }]),
    ...preservedPoolPackets(Transaction.fromRaw(position.sourceTx))]
  const proofInputs = await read('parents', () => withPrevTxs(inputs.map(input => ({ ...input, prevTx: input.txid === position.coin.txid && input.vout === position.coin.vout ? position.sourceTx : undefined })), wallet.indexerProvider, wallet.onchainProvider))
  options.signal?.throwIfAborted()
  let proof = Proof.create(message, proofInputs, [...outputs(), Extension.create(packets).txOut()])
  if (proof.getInput(0).witnessUtxo?.amount !== 0n || !same(proof.getInput(0).witnessUtxo?.script, contract.pkScript) ||
      !same(proof.getInput(1).witnessUtxo?.script, contract.pkScript)) throw new Error('Pool renewal synthetic ownership input changed')
  if (sponsor) {
    const signed = await wallet.identity.sign(Transaction.fromPSBT(proof.toPSBT()), [2])
    approvedTransaction(proof, signed, [1])
    proof = signed
  }
  return { proof, message, inputs, session, feeSats, expectedHead: { txid: position.coin.txid, vout: position.coin.vout } }
}

export async function readPoolRenewalPredecessor(contract: Contract, descriptor: PoolGameDescriptor, next: PoolGamePosition,
  indexer: Indexer, loadProof: (txid: string) => Promise<string>): Promise<PoolGamePosition | undefined> {
  assertPosition(contract, descriptor, next)
  const transaction = Transaction.fromRaw(next.sourceTx), groups = Extension.fromTx(transaction).getAssetPacket()?.groups
  const group = groups?.find(entry => entry.assetId?.toString() === descriptor.controlAssetId)
  const reference = group?.inputs[0]?.input
  if (!reference || reference.type !== asset.AssetInputType.Proof) return undefined
  if (groups!.length !== 1 || group!.inputs.length !== 1 || reference.vin !== 0 || reference.amount !== 0n || group!.outputs.length !== 1 || group!.outputs[0].vout !== 0 || group!.outputs[0].amount !== 1n) throw new Error('Invalid pool renewal asset lineage')
  const proof = Transaction.fromPSBT(base64.decode(await loadProof(hex.encode(reference.txid))))
  if (proof.id !== hex.encode(reference.txid) || proof.inputsLength < 2 || proof.inputsLength > 3) throw new Error('Pool renewal proof does not match its batch leaf')
  const localAsset = Packet.create([AssetGroup.create(ids(descriptor).control, null, [AssetInput.create(1, 1n)], [AssetOutput.create(0, 1n)], [])])
  if (!same(Extension.fromTx(proof).getAssetPacket()?.serialize(), localAsset.serialize())) throw new Error('Pool renewal proof does not conserve its original control input')
  const input = proof.getInput(1), previous = await readPoolGamePositionAt(contract, descriptor, { txid: hex.encode(input.txid!), vout: input.index! }, indexer)
  const output = proof.getOutput(0)
  if (previous.coin.value !== next.coin.value || output.amount !== BigInt(next.coin.value) || !same(output.script, contract.pkScript) ||
      !samePoolPackets(Transaction.fromRaw(previous.sourceTx), proof) || !samePoolPackets(proof, transaction) ||
      canonical(snapshotState(previous.state)) !== canonical(snapshotState(next.state))) throw new Error('Pool renewal changes value or authenticated state')
  const indexed = (await indexer.getVtxos({ outpoints: [{ txid: previous.coin.txid, vout: previous.coin.vout }], spendableOnly: false })).vtxos
  const old = indexed.find(coin => coin.txid === previous.coin.txid && coin.vout === previous.coin.vout)
  if (!old || !isVtxoSpent(old) || !old.settledBy || !(next.coin as VirtualCoin).commitmentTxIds?.includes(old.settledBy)) throw new Error('Pool renewal is missing its indexed batch-consumption proof')
  return previous
}

const renewalHolds = new WeakMap<Wallet, Map<string, VtxoReservation>>()
const renewalSessions = new WeakMap<Wallet, Map<string, PoolRenewalDraft>>()
const renewalRunning = new WeakSet<Wallet>()

type PoolRenewalSponsorReservation = { readonly outpoints: readonly { txid: string; vout: number }[]; release(): void }
export function restorePoolRenewalHolds(wallet: Wallet, journal: PoolRenewalJournal, sponsorReservation?: PoolRenewalSponsorReservation): void {
  if (journal.status === 'confirmed') return
  const proof = Transaction.fromPSBT(base64.decode(journal.proof)), key = proof.id
  let holds = renewalHolds.get(wallet)
  if (!holds) { holds = new Map(); renewalHolds.set(wallet, holds) }
  const points = Array.from({ length: proof.inputsLength - 1 }, (_, index) => {
    const input = proof.getInput(index + 1)
    return { txid: hex.encode(input.txid!), vout: input.index! }
  })
  if (!holds.has(key)) {
    if (sponsorReservation?.outpoints.length) {
      const sponsor = points[1]
      if (!sponsor || sponsorReservation.outpoints.length !== 1 || sponsorReservation.outpoints[0].txid !== sponsor.txid ||
          sponsorReservation.outpoints[0].vout !== sponsor.vout) throw new Error('Pool renewal reservation differs from its approved sponsor')
      const control = wallet.reserveVtxos([points[0]])
      holds.set(key, { outpoints: points, release: () => { control.release(); sponsorReservation.release() } })
    } else holds.set(key, wallet.reserveVtxos(points))
  }
}

async function restoreRenewalDraft(wallet: Wallet, contract: Contract, descriptor: PoolGameDescriptor, journal: PoolRenewalJournal, session: SignerSession, reads: RenewalReads): Promise<PoolRenewalDraft> {
  const proof = Transaction.fromPSBT(base64.decode(journal.proof)), position = await readPoolGamePositionAt(contract, descriptor, journal.expectedHead, reads.indexer)
  if (proof.inputsLength < 2 || proof.inputsLength > 3 || journal.message.cosigners_public_keys.length !== 1 ||
      !same(toXOnly(hex.decode(journal.message.cosigners_public_keys[0])), toXOnly(await session.getPublicKey()))) {
    throw new Error('Saved pool renewal does not match its durable signing session')
  }
  const input = proof.getInput(1)
  if (hex.encode(input.txid!) !== journal.expectedHead.txid || input.index !== journal.expectedHead.vout) throw new Error('Saved pool renewal changed its original head')
  const indexed = (await reads.indexer.getVtxos({ outpoints: [journal.expectedHead], spendableOnly: false })).vtxos
  const coin = indexed.find(value => value.txid === journal.expectedHead.txid && value.vout === journal.expectedHead.vout)
  if (!coin || isVtxoSpent(coin) || coin.isUnrolled || coin.value !== position.coin.value || coin.script !== hex.encode(contract.pkScript)) {
    throw new Error('Saved pool renewal head is unavailable or changed')
  }
  const unlocker = contract.unlock.renew()
  const inputs: arkade.ArkadeBatchInput[] = [{ ...coin, tapTree: contract.tapTree,
    forfeitTapLeafScript: unlocker.fn.tapLeafScript, proofTapLeafScript: unlocker.fn.tapLeafScript, arkadeScriptBytes: unlocker.fn.arkadeScript!,
    operatorKeyTweaks: contract.vtxoScript.operatorKeyTweaks(unlocker.fn) }]
  if (proof.inputsLength === 3) {
    const point = proof.getInput(2), coins = await reads.read('owned', () => wallet.getVtxos({ withRecoverable: true }))
    const stored = coins.find(coin => coin.txid === hex.encode(point.txid!) && coin.vout === point.index)
    const [sponsor] = stored ? await withIndexedState(reads.indexer, [stored]) : []
    if (!sponsor || isVtxoSpent(sponsor) || sponsor.assets?.length || point.witnessUtxo?.amount !== BigInt(sponsor.value) ||
        hex.encode(point.witnessUtxo.script) !== sponsor.script) throw new Error('Saved pool renewal sponsor is unavailable or changed')
    inputs.push({ ...sponsor, arkadeScriptBytes: new Uint8Array() })
  }
  return { proof, message: journal.message, inputs, session, feeSats: BigInt(journal.feeSats), expectedHead: journal.expectedHead }
}

export async function renewPool(wallet: Wallet, descriptor: PoolGameDescriptor, persistence: PoolRenewalPersistence,
  options: { sponsor?: NormalizedExtendedVirtualCoin; sponsorReservation?: PoolRenewalSponsorReservation; signal?: AbortSignal; validSeconds?: number } = {}): Promise<PoolRenewalReceipt> {
  if (renewalRunning.has(wallet)) throw new Error('Pool renewal is already running for this wallet')
  renewalRunning.add(wallet)
  let client: arkade.Arkade | undefined
  try {
    const reads = renewalReads(wallet, 'vault', descriptor.controlAssetId, options.signal)
    client = await walletClient(wallet, reads)
    const contract = createPoolGameVault(client, descriptor)
    let journal = await persistence.load(), draft: PoolRenewalDraft | undefined, durableSession: SignerSession | undefined
    if (journal && (journal.version !== 1 || journal.contractScript !== hex.encode(contract.pkScript) || journal.rescue !== true)) throw new Error('Saved pool renewal belongs to another contract or path')
    if (!journal && persistence.loadSession && persistence.saveSession) {
      durableSession = await createDurablePoolRenewalSession({ load: persistence.loadSession, save: persistence.saveSession })
    }
    if (!journal) {
      const position = await readPoolGamePosition(contract, descriptor, reads.indexer, { includeExpired: true })
      if (!position) throw new Error('Pool has no canonical control output to renew')
      draft = await buildPoolRenewalIntent(wallet, contract, descriptor, position, { ...options, session: durableSession })
      journal = { version: 1, contractScript: hex.encode(contract.pkScript), expectedHead: draft.expectedHead,
        proof: base64.encode(draft.proof.toPSBT()), message: draft.message, feeSats: String(draft.feeSats), status: 'prepared', rescue: true }
      await persistence.save(journal)
      let sessions = renewalSessions.get(wallet)
      if (!sessions) { sessions = new Map(); renewalSessions.set(wallet, sessions) }
      sessions.set(draft.proof.id, draft)
    }
    restorePoolRenewalHolds(wallet, journal, options.sponsorReservation)
    const proofId = Transaction.fromPSBT(base64.decode(journal.proof)).id
    draft ??= renewalSessions.get(wallet)?.get(proofId)
    const lineage = (next: PoolGamePosition) => {
      const group = Extension.fromTx(Transaction.fromRaw(next.sourceTx)).getAssetPacket()?.groups.find(entry => entry.assetId?.toString() === descriptor.controlAssetId)
      const reference = group?.inputs[0]?.input
      return reference?.type === asset.AssetInputType.Proof ? hex.encode(reference.txid) : undefined
    }
    const history = !journal.commitmentTxid ? await persistence.loadReplay?.() : undefined
    const candidate = poolBatchFinalizationId(history, journal.intentId)
    const renewedHead = async (): Promise<PoolGamePosition | undefined> => {
      if (journal!.nextHead) return readPoolGamePositionAt(contract, descriptor, journal!.nextHead, reads.indexer)
      // A newer head may be unavailable, unrolled or already retired. Follow
      // the committed transaction directly once we know it completed.
      if (!journal!.commitmentTxid && !candidate) {
        const current = await readPoolGamePosition(contract, descriptor, reads.indexer, { includeExpired: true })
        if (current && lineage(current) === proofId) return current
      }
      const consumed = (await reads.indexer.getVtxos({ outpoints: [journal!.expectedHead], spendableOnly: false })).vtxos
        .find(coin => coin.txid === journal!.expectedHead.txid && coin.vout === journal!.expectedHead.vout)
      if (!consumed?.settledBy) return undefined
      if (candidate && candidate !== consumed.settledBy) throw new Error('Finalization transaction differs from the indexed pool renewal')
      const history = await getAllNormalizedVtxos(reads.indexer, [hex.encode(contract.pkScript)], { spendableOnly: false })
      for (const coin of history.filter(value => value.commitmentTxIds.includes(consumed.settledBy!) && value.assets?.length === 1 &&
        value.assets[0].assetId === descriptor.controlAssetId && value.assets[0].amount === 1n)) {
        const next = await readPoolGamePositionAt(contract, descriptor, coin, reads.indexer)
        if (lineage(next) === proofId) return next
      }
    }
    const confirm = async (): Promise<PoolRenewalReceipt | undefined> => {
      const next = await renewedHead()
      if (!next || next.coin.txid === journal!.expectedHead.txid && next.coin.vout === journal!.expectedHead.vout || lineage(next) !== proofId) return undefined
      const previous = await readPoolRenewalPredecessor(contract, descriptor, next, reads.indexer, async id => {
        if (id !== proofId) throw new Error('Unexpected pool renewal proof')
        return journal!.proof
      })
      const commitments = (next.coin as VirtualCoin).commitmentTxIds
      const commitmentTxid = (previous?.coin as VirtualCoin | undefined)?.settledBy
      if (!commitmentTxid || !commitments?.includes(commitmentTxid)) return undefined
      if ((journal!.commitmentTxid ?? candidate) && (journal!.commitmentTxid ?? candidate) !== commitmentTxid) throw new Error('Saved pool renewal commitment differs from the indexed consumed head')
      journal = { ...journal!, status: 'confirmed', commitmentTxid, nextHead: { txid: next.coin.txid, vout: next.coin.vout } }
      await persistence.save(journal)
      renewalHolds.get(wallet)?.get(proofId)?.release(); renewalHolds.get(wallet)?.delete(proofId)
      renewalSessions.get(wallet)?.delete(proofId)
      return { intentId: journal.intentId ?? null, proofTxid: proofId, commitmentTxid, nextHead: journal.nextHead!, snapshot: poolGameSnapshot(next), feeSats: journal.feeSats }
    }
    const completed = await confirm()
    if (completed) return completed
    // Once the batch has committed, the only remaining operation is indexed
    // reconciliation. A slow index cannot authorize a new join or abandonment.
    if (journal.commitmentTxid || journal.status === 'confirmed') throw new Error('Pool renewal awaits its indexed successor')
    if (candidate && history && (poolBatchTerminal(history) || journal.message.expire_at * 1000 <= Date.now())) {
      throw new Error('Pool renewal reached finalization and awaits its indexed successor')
    }
    if (renewalAbandonable(journal.message)) {
      if ((journal.registrationAttempted || journal.intentId) && (!persistence.abandon || !persistence.loadReplay || !persistence.saveReplay)) {
        throw new Error('Pool renewal requires durable abandonment before releasing its inputs')
      }
      await persistence.abandon?.(journal)
      renewalHolds.get(wallet)?.get(proofId)?.release(); renewalHolds.get(wallet)?.delete(proofId)
      renewalSessions.get(wallet)?.delete(proofId)
      throw new PoolRenewalAbandonedError('Saved pool renewal intent lapsed without a batch outcome; a fresh renewal may start')
    }
    const hold = renewalHolds.get(wallet)?.get(proofId)
    if (!hold) throw new Error('Pool renewal has no active reservation')
    const recovered = recoveredRenewalIntent(hold, journal)
    if (journal.registrationAttempted && !journal.intentId && !recovered) throw new Error('Pool renewal registration result is unknown; retain this exact intent until completion or a proven abort')
    if (!draft && persistence.loadSession && persistence.saveSession && await persistence.loadSession()) {
      durableSession = await createDurablePoolRenewalSession({ load: persistence.loadSession, save: persistence.saveSession })
    }
    if (!draft && durableSession) draft = await restoreRenewalDraft(wallet, contract, descriptor, journal, durableSession, reads)
    if (!draft) throw new Error('Pool renewal needs recovery: the saved batch signing session is unavailable; reservations remain held')
    if (journal.message.expire_at <= Math.floor(Date.now() / 1000)) throw new Error('Pool renewal intent expired; reconcile its exact batch before starting another attempt')
    if (journal.status === 'prepared') {
      journal = { ...journal, status: 'authorized' }
      await persistence.save(journal)
    }
    const signer: Identity = { xOnlyPublicKey: () => wallet.identity.xOnlyPublicKey(), compressedPublicKey: () => wallet.identity.compressedPublicKey(),
      signerSession: () => draft!.session, signMessage: (message, kind) => wallet.identity.signMessage(message, kind),
      sign: async (transaction, indexes) => {
        const requested = indexes ?? Array.from({ length: transaction.inputsLength }, (_, i) => i)
        for (const index of requested) {
          const input = transaction.getInput(index), original = draft!.inputs.find(value => value.txid === hex.encode(input.txid ?? new Uint8Array()) && value.vout === input.index)
          if (!original || input.witnessUtxo?.amount !== BigInt(original.value) ||
              !same(input.witnessUtxo.script, VtxoScript.decode(original.tapTree).pkScript)) throw new Error('Pool renewal requested a signature for an unapproved original input')
        }
        const owned = requested.filter(index => !same(transaction.getInput(index).witnessUtxo?.script, contract.pkScript))
        if (!owned.length) return transaction
        const signed = await wallet.identity.sign(Transaction.fromPSBT(transaction.toPSBT()), owned)
        approvedTransaction(transaction, signed)
        return signed
      } }
    const topics = [...journal.message.cosigners_public_keys, ...draft.inputs.map(input => `${input.txid}:${input.vout}`)]
    const transport = openRenewalTransport(wallet.arkProvider, topics, hold, journal, options.signal)
    const { controller: abortController, events: primedStream } = transport
    try {
      if (!journal.intentId) {
        if (!recovered) {
          await transport.ready()
          abortController.signal.throwIfAborted()
          journal = { ...journal, registrationAttempted: true }
          await persistence.save(journal)
        }
        const intentId = recovered ?? await transport.register(journal)
        journal = { ...journal, intentId, status: 'registered' }
        await persistence.save(journal)
      }
      transport.checkJoin(journal)
      const replay = persistence.loadReplay && persistence.saveReplay
        ? await createDurablePoolBatchReplay({ load: persistence.loadReplay, save: persistence.saveReplay }, { intentId: journal.intentId! }) : undefined
      const savedEvents = replay?.savedEvents() ?? []
      const nonceReplay = createPoolTreeNonceReplayGuard(draft.session, savedEvents)
      const baseHandler = arkade.createArkadeBatchHandler(journal.intentId!, draft.inputs, signer, journal.proof, journal.message,
        nonceReplay.session, wallet.arkProvider, undefined, wallet.network)
      const handler = nonceReplay.handler(baseHandler)
      const commitmentTxid = await Batch.join(replay ? replay.stream(primedStream, abortController.signal) : primedStream, handler, { abortController })
      journal = { ...journal, commitmentTxid }
      await persistence.save(journal)
      return await waitFor(confirm, 'renewed pool control output')
    } finally { transport.close() }
  } finally { renewalRunning.delete(wallet); await client?.dispose() }
}
