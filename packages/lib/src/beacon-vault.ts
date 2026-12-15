import {
  arkade, asset, buildOffchainTx, Extension, getAllNormalizedVtxos, isVtxoSpent, Transaction, UnknownPacket,
  scriptFromTapLeafScript, verifyTapscriptSignatures, type VirtualCoin, type Wallet,
} from '@arkade-os/sdk'
import { tapLeafHash } from '@scure/btc-signer/payment.js'
import { base64, hex } from '@scure/base'
import { QuicknetProofUnavailableError } from '@arkade-os/spellbook/quicknet'
import { quicknetOrderTiming } from '@arkade-os/spellbook/quicknet-clock'
import { EvmnetProofUnavailableError } from '@arkade-os/spellbook/evmnet'
import { evmnetOrderTiming } from '@arkade-os/spellbook/evmnet-clock'
import { assertBeaconSettlement, createTxidBatchReader, encodeBeaconBatch, decodeBeaconBatch, identifyBeaconAdmission, planBeaconSettlement } from '@arkade-os/spellbook/beacon-order'
import { withTxidPrefetch } from '@arkade-os/spellbook/txid-reader'
import { settledBatchSources, withCurrentPoolHistory } from './pool-activity'
import { traceRenewalChain, traceRenewalOrigin } from '@arkade-os/spellbook/renewal'
import { selectWagerBatch, selectWagerBatchFromPages, type WagerCandidate } from '@arkade-os/spellbook/odds'
import {
  beaconBatchLimits, fundedBeaconExposure, futureBeaconRound, quoteBeaconBatch, selectBeaconFunding,
  MAX_DIRECT_WAGER_INPUTS, settlementDelayed, sameFlipReceipt, timeOfBeaconRound, type BeaconDrand,
} from './beacon-market'
import {
  assetFields, createPoolGameVault, createPoolTransactionReader, poolGamePositionFromSource, poolGameSnapshot, poolInputPolicy, poolStatePackets, readPoolGamePosition, readPoolGamePositionAt,
  signPoolWalletStage, submitPoolWalletStage, verifyPoolBootstrap, type PoolBootstrapStage,
  type PoolGameDescriptor, type PoolGamePosition, type PoolGameSnapshot,
} from './pool-game-vault'
import { BeaconOrderRetries, matchesRejectedAdmission, rejectedAdmission, rejectedSettlement, unsupportedQuicknet, type RefundQueue, type RejectedSettlement } from './beacon-recovery'
import { liquidityOrderContract, discoverLiquidityOrders, buildLiquidityRefund, requireFundedLiquidityOrder, type FundedLiquidityOrder } from './liquidity-input'
import { buildElasticLiquidityFill, buildElasticScale } from './elastic-liquidity'
import { quoteElasticLiquidityOrder } from './liquidity-order'
import { elasticDescriptors, isElasticBank, isSecondaryVault } from './pool-protocol'
import { encodeLiquidityOrder, quoteLiquidityOrder, LIQUIDITY_ORDER_PACKET } from './liquidity-order'
import { buildPairedLiquidityFill } from './paired-liquidity'
import { prepareFastSettlement } from './fast-settlement'
import { assertVaultFundingAllowed, isRecoveryOnlyVault, pairedDescriptors, POOL_RESERVE_SATS } from './pool-protocol'
import { createOrderSourceReader, createPoolInputReader, PoolSpendConflict } from './pool-transactions'
import { compareFunding, planMixedBatch, type QueuePoint } from './beacon-scheduling'
import { betCode, maxBeaconStake, quoteBeaconBet, type Side } from './beacon-games'
import { ticketVariant, variantCode, variantTicketId, type ArcadeVariant } from './beacon-variant'
import {
  MAX_BATCH, MIN_STAKE, decodeArcadeTicket, drawFlip, encodeTicket,
  arcadeRandomness, readArcadeRound, verifyArcadeRound, type BeaconReadOptions, type FlipReceipt,
} from './beacon-receipt'
export { BeaconOrderRetries } from './beacon-recovery'
export * from './beacon-market'
export { drawFlip, encodeTicket, verifyFlipReceipt } from './beacon-receipt'
import wagerArtifact from './artifact/beacon_wager.json'
import orderArtifact from './artifact/beacon_order.json'

const wagerProgram = arkade.programFromArtifact(wagerArtifact, { singleOperatorKey: true })
const orderProgram = arkade.programFromArtifact(orderArtifact, { singleOperatorKey: true })
const clock = () => Math.floor(Date.now() / 1000)
export interface BeaconOrder {
  coin: arkade.Utxo
  ticket: Uint8Array
  expires: number
}
type Client = arkade.Arkade
type Step = { action: 'waiting' | 'admitted' | 'settled' | 'refunded' | 'liquidity'; txid?: string; receipts?: FlipReceipt[]; drawAtMs?: number }

function index(client: Client) {
  if (!client.indexer) throw new Error('An indexer is required for coinflip')
  return client.indexer
}
function fixed(n: number, length: number) {
  if (!Number.isSafeInteger(n) || n < 0 || n >= 2 ** (8 * length - 1)) throw new Error('Invalid ticket number')
  return Uint8Array.from({ length }, (_, i) => Math.floor(n / 256 ** i) % 256)
}
export function beaconOrderContract(client: Client, descriptor: PoolGameDescriptor): arkade.ArkadeContract {
  if (descriptor.beacon?.games !== 2) throw new Error('Expected a Beacon Arcade vault')
  return new arkade.ArkadeContract(client, descriptor.beacon.atomicLiquidity === 1 ? wagerProgram : orderProgram, { operatorKey: client.operatorKey, controlId: assetFields(descriptor.controlAssetId), recoveryMargin: poolInputPolicy(client).recoveryMarginSeconds })
}
function exposure(descriptor: PoolGameDescriptor, ticket: Uint8Array) {
  const { code, stakeSats } = decodeArcadeTicket(ticket)
  const quote = quoteBeaconBet(stakeSats, code, descriptor.minHouseEdgeBps)
  if (quote.payoutSats <= stakeSats) throw new Error('Choose a wager with a positive winning return')
  return quote.exposureSats
}

type IndexedOrder = BeaconOrder & { coin: QueuePoint }
type Wager = WagerCandidate & { order: IndexedOrder }

function timely(order: BeaconOrder, minTTL: number, now: number) {
  return order.expires > now + 1 && !!order.coin.expiresAt &&
    order.coin.expiresAt.getTime() > (now + minTTL + 60) * 1000
}

function wagerCandidates(orders: IndexedOrder[], descriptor: PoolGameDescriptor, minTTL: number, seen: Set<string>, retries?: BeaconOrderRetries) {
  const now = clock(), candidates: Wager[] = []
  for (const order of orders) {
    const { coin } = order
    if (!timely(order, minTTL, now) || seen.has(coin.txid) || retries?.ready('admit', coin.txid) === false) continue
    let exposureSats: number
    try { exposureSats = exposure(descriptor, order.ticket) } catch { continue }
    seen.add(coin.txid)
    candidates.push({ id: coin.txid, stakeSats: coin.value, exposureSats, order })
  }
  return candidates
}

async function chooseOrders(client: Client, descriptor: PoolGameDescriptor, navSats: number, retries?: BeaconOrderRetries) {
  const limits = beaconBatchLimits(descriptor, navSats), minTTL = poolInputPolicy(client).minTTL
  // Keep the first scheduling window as well as any later winners. This lets
  // an LP change the budget without a second scan or retaining the whole queue.
  const window: Wager[] = []
  function remember(page: Wager[]) {
    if (descriptor.beacon.atomicLiquidity === 1 && window.length < 16) window.push(...page.slice(0, 16 - window.length))
    return page
  }
  let expired: IndexedOrder | undefined
  async function* pages() {
    const seen = new Set<string>()
    for await (const orders of orderPages(client, descriptor, 'admission', MAX_BATCH)) {
      expired ??= orders.find(order => refundable(order, retries))
      yield remember(wagerCandidates(orders, descriptor, minTTL, seen, retries))
    }
  }

  let chosen = await selectWagerBatchFromPages(pages(), limits)
  // Reading later pages can outlast an earlier ticket. Refresh once from a
  // complete snapshot before picking a round, without spending a stale order.
  const now = clock()
  if (chosen.some(({ order }) => !timely(order, minTTL, now))) {
    const orders = await discoverBeaconOrders(client, descriptor)
    expired = orders.find(order => refundable(order, retries))
    window.length = 0
    chosen = selectWagerBatch(remember(wagerCandidates(orders, descriptor, minTTL, new Set(), retries)), limits)
  }
  return { candidates: [...new Set([...window, ...chosen])], expired }
}

export async function stageBeaconOrder(wallet: Wallet, client: Client, descriptor: PoolGameDescriptor, stake: number, side: Side | number | ArcadeVariant,
  save: (stage: PoolBootstrapStage) => Promise<void>, validFor = 45, beforeSend?: () => void,
  available?: (point: { txid: string; vout: number }) => boolean): Promise<string> {
  if (descriptor.beacon.pairedDirect === 1) throw new Error('Paired vaults require Direct wagers')
  assertVaultFundingAllowed(descriptor, client.network?.name, wallet.network?.name)
  const code = typeof side === 'object' ? variantCode(side) : betCode(side)
  const id = crypto.getRandomValues(new Uint8Array(16))
  const ticketId = typeof side === 'object' ? variantTicketId(id, side) : id
  const contract = createPoolGameVault(client, descriptor)
  const [, position, coins] = await Promise.all([
    verifyPoolBootstrap(contract, descriptor, index(client)),
    readPoolGamePosition(contract, descriptor, index(client)),
    wallet.getSpendableVtxos({ withRecoverable: false, requireSynced: true, genericallySpendableOnly: true }),
  ])
  if (position?.state.batch && settlementDelayed(position.state.batch.round, undefined, descriptor.beacon.drand)) {
    throw new Error('Settlement is delayed. New wagers are paused until the pool catches up.')
  }
  if (!position || !poolGameSnapshot(position).readyForOperations || !Number.isSafeInteger(stake) || stake < MIN_STAKE ||
      stake > maxBeaconStake(Number(position.state.navSats), descriptor.maxStakeBps, code, descriptor.minHouseEdgeBps) ||
      quoteBeaconBet(stake, code, descriptor.minHouseEdgeBps).payoutSats <= stake) throw new Error('Stake is outside the available vault limit')
  if (!Number.isInteger(validFor) || validFor < 3 || validFor > 120) throw new Error('Order lifetime is out of range')
  const expires = clock() + validFor, ttl = poolInputPolicy(client).minTTL
  const funding = selectBeaconFunding(coins.filter(c => (!available || available(c)) && !c.assets?.length && !isVtxoSpent(c) && !c.isSwept && !c.isUnrolled &&
    c.expiresAt && c.expiresAt.getTime() > (expires + ttl + 60) * 1000 && c.expiresAtHeight === undefined), stake)
  if (!funding.length) throw new Error('Choose a stake your fresh wallet funds can cover with spendable change')
  const lock = wallet.reserveVtxos(funding.map(({ txid, vout }) => ({ txid, vout })))
  try {
    const script = hex.decode(funding[0].script), ticket = encodeTicket(script, stake, code, expires, ticketId)
    const change = funding.reduce((sum, coin) => sum + coin.value, 0) - stake
    const order = beaconOrderContract(client, descriptor)
    const outputs = [{ script: order.pkScript, amount: BigInt(stake) },
      ...(change ? [{ script, amount: BigInt(change) }] : []),
      Extension.create([new UnknownPacket(44, ticket)]).txOut()]
    const inputs = funding.map(({ txid, vout, forfeitTapLeafScript, tapTree, value }) =>
      ({ txid, vout, tapLeafScript: forfeitTapLeafScript, tapTree, value }))
    const built = buildOffchainTx(inputs, outputs, client.checkpoint)
    const stage = await signPoolWalletStage(wallet, built)
    await save(stage)
    return (await submitPoolWalletStage(wallet, stage, save, beforeSend)).arkTxid
  } finally { lock.release() }
}

async function source(client: Client, id: string) {
  const { txs } = await index(client).getVirtualTxs([id])
  const tx = txs.map(b => Transaction.fromPSBT(base64.decode(b))).find(t => t.id === id)
  if (!tx) throw new Error('Missing indexed transaction ' + id)
  return tx
}
function packet(tx: Transaction, type: number) {
  const value = Extension.fromTx(tx).getPacketByType(type)?.serialize()
  if (!value) throw new Error('Missing beacon packet ' + type)
  return value
}
// Fetch the ordered coin metadata once. Source transactions are substantially larger
// and are only needed for the pages the caller actually inspects.
async function* orderPages(client: Client, descriptor: PoolGameDescriptor,
  purpose: 'admission' | 'discovery' | 'refund', firstPageSize = 32) {
  const script = hex.encode(beaconOrderContract(client, descriptor).pkScript)
  const coins = await getAllNormalizedVtxos(index(client), [script], { spendableOnly: true })
  const candidates = coins.filter(c => c.vout === 0 && /^[a-f0-9]{64}$/.test(c.txid) && !c.assets?.length && !isVtxoSpent(c) &&
    !c.isSwept && !c.isUnrolled && c.value >= MIN_STAKE && c.value <= 1_000_000)
    .sort(compareFunding)
  const read = createOrderSourceReader(index(client), `wager-${purpose}:${script}`)
  for (let i = 0; i < candidates.length;) {
    const group = candidates.slice(i, i + (i === 0 ? firstPageSize : 32))
    i += group.length
    const found: IndexedOrder[] = []
    const sources = await Promise.all(group.map(coin => read(coin.txid)))
    for (const [offset, coin] of group.entries()) {
      const tx = sources[offset]
      if (!tx) continue
      try {
        const ticket = packet(tx, 44), terms = decodeArcadeTicket(ticket)
        if (terms.stakeSats !== coin.value || tx.getOutput(0).amount !== BigInt(coin.value) ||
            hex.encode(tx.getOutput(0).script!) !== script) continue
        found.push({ coin: { ...coin, sourceTx: tx.toBytes() }, ticket, expires: terms.expires })
      } catch { continue }
    }
    yield found
  }
}

export async function discoverBeaconOrders(client: Client, descriptor: PoolGameDescriptor): Promise<IndexedOrder[]> {
  const found: IndexedOrder[] = []
  for await (const orders of orderPages(client, descriptor, 'discovery')) found.push(...orders)
  return found
}

async function firstRefund(client: Client, descriptor: PoolGameDescriptor, retries?: BeaconOrderRetries) {
  for await (const orders of orderPages(client, descriptor, 'refund')) {
    const expired = orders.find(order => refundable(order, retries))
    if (expired) return expired
  }
}

function planLiquidity(client: Client, descriptor: PoolGameDescriptor, position: PoolGamePosition, lp: FundedLiquidityOrder) {
  const { coin, order } = lp
  const contract = liquidityOrderContract(client, descriptor)
  const script = Uint8Array.of(0x51, 0x20, ...order.payout)
  const source = Transaction.fromRaw(coin.sourceTx), output = source.getOutput(coin.vout)
  if (position.state.phase !== 'idle' || order.expires <= clock() || coin.txid !== source.id ||
      coin.script !== hex.encode(contract.pkScript) || !output.script || hex.encode(output.script) !== coin.script ||
      output.amount !== BigInt(coin.value) || hex.encode(script) === coin.script || hex.encode(script) === position.coin.script ||
      hex.encode(packet(source, LIQUIDITY_ORDER_PACKET)) !== hex.encode(encodeLiquidityOrder(order))) {
    throw new Error('Liquidity input differs from its terms or has expired')
  }
  const assets = coin.assets ?? []
  if (assets.length && (assets.length !== 1 || assets[0].assetId !== descriptor.shareAssetId || assets[0].amount <= 0n)) {
    throw new Error('Unexpected liquidity order assets')
  }
  const held = assets[0]?.amount ?? 0n
  const quote = quoteLiquidityOrder(descriptor.beacon, position.state, order, { value: BigInt(coin.value), shares: held })
  return { ...quote, contract, coin, held, script }
}

function applyLiquidity(tx: arkade.ArkadeTransactionBuilder, descriptor: PoolGameDescriptor, position: PoolGamePosition,
  plan: ReturnType<typeof planLiquidity>, wagers: number, stakes: number) {
  const { coin, contract, held, memberShares, memberSats, nextSupply, nextNavSats, script } = plan
  const shares = asset.AssetGroup.create(asset.AssetId.fromString(descriptor.shareAssetId), null,
    held ? [asset.AssetInput.create(wagers + 1, held)] : [], memberShares ? [asset.AssetOutput.create(1, memberShares)] : [], [])
  tx.from(coin, contract.unlock.fill()).to([
    { script: hex.decode(position.coin.script!), amount: nextNavSats + POOL_RESERVE_SATS + BigInt(stakes) },
    { script, amount: memberSats },
  ])
  return continuation(tx, descriptor, position, wagers > 0, { shares, nextSupply })
}

export function buildLiquidityFill(client: Client, descriptor: PoolGameDescriptor, position: PoolGamePosition, lp: FundedLiquidityOrder): arkade.ArkadeTransactionBuilder {
  if (lp.order.kind === 'deposit') assertVaultFundingAllowed(descriptor, client.network?.name)
  const plan = planLiquidity(client, descriptor, position, lp)
  const tx = createPoolGameVault(client, descriptor).functions.liquidity().from(position.coin)
  return applyLiquidity(tx, descriptor, position, plan, 0, 0)
}

function continuation(builder: arkade.ArkadeTransactionBuilder, descriptor: PoolGameDescriptor, position: PoolGamePosition, funded: boolean,
  liquidity?: { shares: ReturnType<typeof asset.AssetGroup.create>; nextSupply: bigint }) {
  const group = asset.AssetGroup.create(asset.AssetId.fromString(descriptor.controlAssetId), null,
    [asset.AssetInput.create(0, 1n)], [asset.AssetOutput.create(0, 1n)], [])
  builder.withPacket(asset.Packet.create(liquidity ? [group, liquidity.shares] : [group]))
  for (const p of poolStatePackets({ supply: liquidity?.nextSupply ?? position.state.supply, phase: funded ? 'funded' : 'idle' })) builder.withPacket(p)
  return builder
}
export function buildBeaconAdmission(client: Client, descriptor: PoolGameDescriptor, position: PoolGamePosition,
  orders: BeaconOrder[], round: number, liquidity?: FundedLiquidityOrder): arkade.ArkadeTransactionBuilder {
  if (descriptor.beacon.pairedDirect === 1) throw new Error('Paired vaults require Direct wagers')
  assertVaultFundingAllowed(descriptor, client.network?.name)
  if (position.state.phase !== 'idle' || !orders.length || orders.length > MAX_BATCH || new Set(orders.map(o => o.coin.txid)).size !== orders.length) {
    throw new Error('Invalid batch')
  }
  const vault = createPoolGameVault(client, descriptor), order = beaconOrderContract(client, descriptor)
  const tickets = orders.map(o => o.ticket)
  const plan = liquidity && planLiquidity(client, descriptor, position, liquidity)
  const { stakeSats: stakes } = quoteBeaconBatch(descriptor, Number(plan?.nextNavSats ?? position.state.navSats), tickets)
  const tx = vault.functions.admit({ arkadeScript: [round] }).from(position.coin)
  for (const o of orders) tx.from(o.coin, order.unlock.fill())
  tx.withPacket(new UnknownPacket(36, encodeBeaconBatch(tickets, MAX_BATCH)))
    .withPacket(new UnknownPacket(37, fixed(round, 4)))
  if (plan) return applyLiquidity(tx, descriptor, position, plan, orders.length, stakes)
  tx.to(vault.pkScript, BigInt(position.coin.value + stakes))
  return continuation(tx, descriptor, position, true)
}
function draws(position: PoolGamePosition, signature: string, edgeBps: number, drand?: BeaconDrand) {
  const batch = position.state.batch
  if (!batch || !verifyArcadeRound(batch.round, signature, drand)) throw new Error('Proof is invalid for this funded round')
  const proof = hex.decode(signature)
  return decodeBeaconBatch(hex.decode(batch.ticketsHex), MAX_BATCH).map((ticket, slot) => ({
    ...drawFlip(proof, ticket, slot, edgeBps, drand), ticketHex: hex.encode(ticket), slot,
  }))
}
function settlementSlots(results: ReturnType<typeof draws>) {
  return results.map(r => ({ ticket: hex.decode(r.ticketHex), payoutSats: BigInt(r.payoutSats) }))
}
export function buildBeaconSettlement(client: Client, descriptor: PoolGameDescriptor, position: PoolGamePosition, signature: string, fast = false): { builder: arkade.ArkadeTransactionBuilder; results: ReturnType<typeof draws> } {
  const vault = createPoolGameVault(client, descriptor), proof = hex.decode(signature)
  const results = draws(position, signature, descriptor.minHouseEdgeBps, descriptor.beacon.drand)
  const outputs = planBeaconSettlement({ script: vault.pkScript, amount: BigInt(position.coin.value) }, settlementSlots(results), MAX_BATCH)
  if (fast && descriptor.beacon.fastSettlement !== 1) throw new Error('Vault has no fast settlement leaf')
  const tx = vault.functions[fast ? 'settleFast' : 'settle']({ arkadeScript: [proof] }).from(position.coin).to(outputs)
    .withPacket(new UnknownPacket(45, proof))
  return { builder: continuation(tx, descriptor, position, false), results }
}

class PendingRenewal extends Error {}

export async function followBeaconRenewals(client: Client, point: { txid: string; vout: number }, script: Uint8Array, packetTypes: number[]): Promise<VirtualCoin> {
  const scriptHex = hex.encode(script)
  const { vtxos } = await index(client).getVtxos({ outpoints: [point], spendableOnly: false })
  const original = vtxos.find(c => c.txid === point.txid && c.vout === point.vout)
  if (!original || original.script !== scriptHex) throw new Error('Staged coin is unavailable or belongs to another contract')
  if (!original.settledBy || original.arkTxId) return original
  const history = await getAllNormalizedVtxos(index(client), [scriptHex], { spendableOnly: false })
  const initial = await source(client, original.txid)
  const state = packetTypes.map(type => hex.encode(packet(initial, type)))
  const coin = await traceRenewalChain(original, history, async candidate => {
    const tx = await source(client, candidate.txid), output = tx.getOutput(candidate.vout)
    return output.amount === BigInt(original.value) && hex.encode(output.script!) === scriptHex &&
      packetTypes.every((type, i) => hex.encode(packet(tx, type)) === state[i])
  })
  if (!coin) throw new PendingRenewal('Waiting for the indexed renewal output')
  return coin
}

function proofRenewal(position: PoolGamePosition, descriptor: PoolGameDescriptor) {
  return Extension.fromTx(Transaction.fromRaw(position.sourceTx)).getAssetPacket()
    ?.groups.find(g => g.assetId?.toString() === descriptor.controlAssetId)?.inputs[0]?.input.type === asset.AssetInputType.Proof
}

async function traverseRenewals(client: Client, descriptor: PoolGameDescriptor, head: PoolGamePosition, forward: boolean) {
  const start = head.coin as VirtualCoin
  if (forward ? !start.settledBy || start.arkTxId : !proofRenewal(head, descriptor)) return head
  const vault = createPoolGameVault(client, descriptor)
  const history = await getAllNormalizedVtxos(index(client), [hex.encode(vault.pkScript)], { spendableOnly: false })
  const key = (c: VirtualCoin) => c.txid + ':' + c.vout
  const positions = new Map([[key(start), head]])
  async function position(coin: VirtualCoin) {
    const cached = positions.get(key(coin))
    if (cached) return cached
    const next = await readPoolGamePositionAt(vault, descriptor, { txid: coin.txid, vout: coin.vout }, index(client))
    if (next.coin.value !== head.coin.value || next.state.supply !== head.state.supply || next.state.phase !== head.state.phase ||
        next.state.batch?.round !== head.state.batch?.round || next.state.batch?.ticketsHex !== head.state.batch?.ticketsHex) {
      throw new Error('Renewal did not conserve the batch')
    }
    positions.set(key(coin), next)
    return next
  }

  const isProof = async (coin: VirtualCoin) => proofRenewal(await position(coin), descriptor)
  const result = forward
    ? await traceRenewalChain<VirtualCoin>(start, history, async candidate => {
        if (!await isProof(candidate)) throw new Error('Expected a vault proof renewal')
        return true
      })
    : await traceRenewalOrigin<VirtualCoin>(start, history, isProof, async candidate => {
        await position(candidate)
        return true
      })
  if (!result) throw new PendingRenewal('Waiting for the indexed vault renewal')
  return position(result)
}

function transactionReader(client: Client) {
  return createPoolTransactionReader(index(client))
}

type ReadTransaction = (id: string) => Promise<Transaction | undefined>

/** Packet 44 also commits the singleton ticket on a direct vault admission. */
function directTicket(descriptor: PoolGameDescriptor, admission: Transaction) {
  return descriptor.beacon.directAdmission === 1 ? Extension.fromTx(admission).getPacketByType(44)?.serialize() : undefined
}

function isDirectLeaf(vault: ReturnType<typeof createPoolGameVault>, admission: Transaction, round: number) {
  const expected = vault.unlock.direct({ arkadeScript: [round] }).fn.arkadeScript
  const entries = Extension.fromTx(admission).getEmulatorPacket()?.entries.filter(entry => entry.vin === 0)
  return !!expected && entries?.length === 1 && hex.encode(entries[0].script) === hex.encode(expected)
}

type ReadInput = ReturnType<typeof createPoolInputReader>

/** Resolve the actual checkpoint spends. A stale or merely proposed transaction is not an admission. */
async function directAdmission(client: Client, descriptor: PoolGameDescriptor, admission: Transaction,
  position: PoolGamePosition, ticket: Uint8Array, readTx: ReadTransaction, readInput?: ReadInput): Promise<BeaconAdmission | undefined> {
  const vault = createPoolGameVault(client, descriptor), batch = position.state.batch
  const { drand } = descriptor.beacon
  if (drand !== 'evmnet' || !batch || batch.ticketsHex !== hex.encode(ticket) ||
      admission.inputsLength < 2 || admission.inputsLength > MAX_DIRECT_WAGER_INPUTS + 1 ||
      (admission.outputsLength !== 3 && admission.outputsLength !== 4) || !isDirectLeaf(vault, admission, batch.round)) {
    throw new Error('Invalid direct vault admission')
  }
  const { stakeSats, code, script, expires } = decodeArcadeTicket(ticket)
  if (expires !== timeOfBeaconRound(batch.round, drand)) throw new Error('Invalid direct wager expiry')
  const change = admission.outputsLength === 4 ? admission.getOutput(1) : undefined
  if (change && (!change.script || hex.encode(change.script) !== hex.encode(script) || !change.amount)) {
    throw new Error('Invalid direct wager change')
  }
  const inputs = Array.from({ length: admission.inputsLength }, (_, vin) => admission.getInput(vin))
  const checkpoints = await Promise.all(inputs.map(input => readTx(hex.encode(input.txid!))))
  if (!checkpoints.every((tx): tx is Transaction => !!tx)) return
  const outpoints = checkpoints.map((tx, vin) => {
    const source = tx.getInput(0), parent = tx.getOutput(0), input = inputs[vin]
    if (tx.inputsLength !== 1 || !source.txid || source.index === undefined || !source.witnessUtxo ||
        !input.txid || input.index !== 0 || hex.encode(input.txid) !== tx.id ||
        !input.witnessUtxo || !parent.script || input.witnessUtxo.amount !== parent.amount ||
        hex.encode(input.witnessUtxo.script) !== hex.encode(parent.script)) throw new Error('Invalid direct wager checkpoint')
    return { txid: hex.encode(source.txid), vout: source.index }
  })
  const key = (point: { txid: string; vout: number }) => point.txid + ':' + point.vout
  if (new Set(outpoints.map(key)).size !== inputs.length) throw new Error('Duplicate direct wager inputs')
  const vtxos = readInput
    ? (await Promise.all(outpoints.map(readInput))).filter((coin): coin is VirtualCoin => !!coin)
    : (await index(client).getVtxos({ outpoints, spendableOnly: false })).vtxos
  const byOutpoint = new Map(vtxos.map(coin => [key(coin), coin]))
  let playerValue = 0n
  for (const [vin, checkpoint] of checkpoints.entries()) {
    const coin = byOutpoint.get(key(outpoints[vin])), prev = checkpoint.getInput(0).witnessUtxo!
    if (!coin?.arkTxId) return
    if (!isVtxoSpent(coin) || coin.arkTxId !== admission.id || coin.spentBy !== checkpoint.id ||
        prev.amount !== BigInt(coin.value) || hex.encode(prev.script) !== coin.script) {
      throw new Error('Direct admission differs from indexed spends')
    }
    if (vin === 0) {
      if ((coin.vout !== 0 && !(descriptor.beacon.elasticDirect ? coin.vout === 1 :
          descriptor.beacon.pairedDirect && descriptor.controlAssetId.endsWith('0200') && coin.vout === 2)) ||
          coin.script !== hex.encode(vault.pkScript) ||
          coin.assets?.length !== 1 || coin.assets[0].assetId !== descriptor.controlAssetId ||
          coin.assets[0].amount !== 1n || BigInt(position.coin.value) !== prev.amount + BigInt(stakeSats)) {
        throw new Error('Invalid direct vault continuation')
      }
    } else {
      if (coin.script !== hex.encode(script) || coin.assets?.length) throw new Error('Invalid direct wager input')
      playerValue += prev.amount
    }
  }
  if (playerValue - (change?.amount ?? 0n) !== BigInt(stakeSats)) throw new Error('Invalid direct wager debit')
  quoteBeaconBatch(descriptor, Number(position.state.navSats), [ticket])
  const variant = ticketVariant(code, ticket)
  return { orderTxid: admission.id, round: batch.round, slot: 0, stakeSats, code, drand, ...(variant && { variant }) }
}

async function readCheckpoints(client: Client, descriptor: PoolGameDescriptor, admission: Transaction, count: number, readTx: ReadTransaction) {
  const mixed = descriptor.beacon.atomicLiquidity === 1 && admission.inputsLength === count + 2
  if (!mixed && admission.inputsLength !== count + 1) throw new Error('Invalid admission inputs')
  const ids = Array.from({ length: count + Number(mixed) }, (_, slot) => hex.encode(admission.getInput(1 + slot).txid!))
  const checkpoints = await Promise.all(ids.map(readTx))
  if (mixed) {
    const member = checkpoints.pop()
    if (!member) throw new PendingRenewal('Waiting for liquidity checkpoint')
    const script = member.getInput(0).witnessUtxo?.script
    if (member.id !== ids[count] || member.inputsLength !== 1 || admission.getInput(count + 1).index !== 0 ||
        admission.outputsLength !== 4 || !script || hex.encode(script) !== hex.encode(liquidityOrderContract(client, descriptor).pkScript)) {
      throw new Error('Invalid liquidity checkpoint')
    }
  }
  return checkpoints
}

async function receipts(client: Client, descriptor: PoolGameDescriptor, head: PoolGamePosition, settlement: Transaction,
  indexedCheckpoints?: (Transaction | undefined)[], original?: Transaction, directProof?: BeaconAdmission): Promise<FlipReceipt[]> {
  const signature = hex.encode(packet(settlement, 45)), edgeBps = descriptor.minHouseEdgeBps
  const { drand } = descriptor.beacon
  const results = draws(head, signature, edgeBps, drand)
  const randomness = hex.encode(arcadeRandomness(signature, drand))
  if (!head.coin.script) throw new Error('Missing funded vault script')
  assertBeaconSettlement({ script: hex.decode(head.coin.script), amount: BigInt(head.coin.value) },
    settlementSlots(results), MAX_BATCH, Array.from({ length: settlement.outputsLength - 2 }, (_, i) => settlement.getOutput(i)))
  // Replay already walked forward from the admission. Only a keeper starting at the head needs its ancestry.
  const read = transactionReader(client)
  const origin = original ?? (!indexedCheckpoints || descriptor.beacon.directAdmission === 1
    ? Transaction.fromRaw((await traverseRenewals(client, descriptor, head, false)).sourceTx) : undefined)
  const ticket = origin && directTicket(descriptor, origin)
  if (origin && ticket) {
    const vault = createPoolGameVault(client, descriptor)
    const position = poolGamePositionFromSource(vault, descriptor, { txid: origin.id, vout: 0 }, origin)
    // The keeper's cached source is a raw transaction without PSBT prevouts.
    // Rehydrate the same admission before comparing checkpoint witness UTXOs.
    const indexed = directProof ? undefined : await read(origin.id)
    const proved = directProof ?? (indexed && await directAdmission(client, descriptor, indexed, position, ticket, read))
    if (!proved) throw new PendingRenewal('Waiting for direct admission inputs')
    const [{ script: _script, ...draw }] = results
    return [{ ...draw, drand: proved.drand, orderTxid: origin.id, edgeBps,
      round: proved.round, txid: settlement.id, signature, randomness }]
  }
  const checkpoints = indexedCheckpoints ?? await readCheckpoints(client, descriptor, origin!, results.length, read)
  const orderScript = hex.encode(beaconOrderContract(client, descriptor).pkScript)
  return results.map(({ script: _script, ...draw }) => {
    const checkpoint = checkpoints[draw.slot], order = checkpoint?.getInput(0)
    if (checkpoint?.inputsLength !== 1 || !order?.txid || order.index !== 0 ||
        order.witnessUtxo?.amount !== BigInt(draw.stakeSats) || hex.encode(order.witnessUtxo.script) !== orderScript) {
      throw new Error('Admission checkpoint differs from the order')
    }
    return { ...draw, ...(drand && { drand }), orderTxid: hex.encode(order.txid), edgeBps,
      round: head.state.batch!.round, txid: settlement.id, signature, randomness }
  })
}
/** Recover every ticket when a different keeper settled a rejected batch, including through renewals. */
export async function recoverIndexedBeaconBatch(client: Client, descriptor: PoolGameDescriptor,
  snapshot: PoolGameSnapshot, failed: { txid: string; round: number },
  onVerified?: (txids: string[]) => void): Promise<FlipReceipt[] | undefined> {
  return replaySettledBatch(client, descriptor, snapshot, failed, onVerified)
}

/** Replay an exact rejection after the final LP redeemed every share and burned the vault control asset. */
export async function recoverRetiredBeaconBatch(client: Client, descriptor: PoolGameDescriptor,
  failed: { txid: string; round: number }, onVerified?: (txids: string[]) => void): Promise<FlipReceipt[] | undefined> {
  return replaySettledBatch(client, descriptor, 'retired', failed, onVerified)
}

/** A checked admission can resolve an earlier admission refusal only after its draw settles. */
export async function recoverCheckedAdmission(client: Client, descriptor: PoolGameDescriptor,
  snapshot: PoolGameSnapshot, rejectedAtMs: number): Promise<FlipReceipt[] | undefined> {
  if (descriptor.beacon.admissionProof !== 1 || !Number.isSafeInteger(rejectedAtMs) ||
      rejectedAtMs <= 0 || rejectedAtMs >= Date.now()) return
  return replaySettledBatch(client, descriptor, snapshot, { admittedAfter: rejectedAtMs })
}

async function replaySettledBatch(client: Client, descriptor: PoolGameDescriptor, snapshot: PoolGameSnapshot | 'retired',
  target: { txid: string; round: number } | { admittedAfter: number }, onVerified?: (txids: string[]) => void) {
  const sources = await settledBatchSources(client, descriptor, snapshot, target)
  if (!sources) return
  const { admission, head, settlement, read, round, admittedAt } = sources
  const vault = createPoolGameVault(client, descriptor)
  const position = poolGamePositionFromSource(vault, descriptor, { txid: head.id, vout: 0 }, head)
  if (!position.state.batch || position.state.batch.round !== round) return
  if ('admittedAfter' in target) {
    const draw = timeOfBeaconRound(round, descriptor.beacon.drand) * 1000
    if (admittedAt < draw - 12_000 || admittedAt >= draw) return
    if (directTicket(descriptor, admission)) {
      if (!isDirectLeaf(vault, admission, round)) return
    } else {
      const entries = Extension.fromTx(admission).getEmulatorPacket()?.entries.filter(entry => entry.vin === 0)
      const script = vault.unlock.admit({ arkadeScript: [round] }).fn.arkadeScript
      if (!script || entries?.length !== 1 || hex.encode(entries[0].script) !== hex.encode(script)) return
    }
  }
  const count = decodeBeaconBatch(hex.decode(position.state.batch.ticketsHex), MAX_BATCH).length
  if (!count || settlement.inputsLength !== 1) return
  const checkpoints = directTicket(descriptor, admission) ? undefined : await readCheckpoints(client, descriptor, admission, count, read)
  const verified = await receipts(client, descriptor, position, settlement, checkpoints, admission)
  if (verified.length) onVerified?.(sources.fundedTxids)
  return verified
}

export type BeaconAdmission = Pick<FlipReceipt, 'orderTxid' | 'round' | 'slot' | 'stakeSats' | 'code' | 'drand'> & { variant?: ArcadeVariant }
/** Admission identifies the funded order. Only a settled receipt proves an outcome. */
export type BeaconReceiptProgress = { phase: 'accepted' | 'admitted' | 'verifying'; round: number; drand?: BeaconDrand; admission?: BeaconAdmission; headTxid?: string; ticketHex?: string }

/** One proof read. Renewal changes the current head, never the original admission time. */
export type BeaconReceiptEvidence = BeaconAdmission & ReturnType<typeof quicknetOrderTiming> & {
  admissionTxid: string
  headTxid: string
  settlementTxid: string | null
}
type ObserveReceipt = (evidence: BeaconReceiptEvidence) => void

export async function recoverBeaconReceipt(client: Client, descriptor: PoolGameDescriptor, orderTxid: string,
  report?: (progress: BeaconReceiptProgress) => void, observe?: ObserveReceipt): Promise<FlipReceipt | 'refunded' | undefined> {
  return createBeaconReceiptReader(client)(descriptor, orderTxid, report, observe)
}

/** Replay a historical order from its pinned vault, independent of the current vault output. */
export async function verifyIndexedBeaconReceipt(client: Client, descriptor: PoolGameDescriptor, claim: FlipReceipt):
  Promise<BeaconReceiptEvidence | 'unavailable' | 'mismatch'> {
  if (claim.edgeBps !== descriptor.minHouseEdgeBps || claim.drand !== descriptor.beacon.drand ||
      !/^[a-f0-9]{64}$/.test(claim.orderTxid)) return 'mismatch'
  const vault = createPoolGameVault(client, descriptor)
  let observed: BeaconReceiptEvidence | undefined
  const [, receipt] = await Promise.all([
    verifyPoolBootstrap(vault, descriptor, index(client)),
    recoverBeaconReceipt(client, descriptor, claim.orderTxid, undefined, e => { observed = e }),
  ])
  if (!receipt) return 'unavailable'
  if (receipt === 'refunded' || !sameFlipReceipt(receipt, claim)) return 'mismatch'
  if (!observed || observed.orderTxid !== receipt.orderTxid || observed.settlementTxid !== receipt.txid) return 'unavailable'
  return observed
}

type ReceiptVault = PoolGameDescriptor | ((orderScript: string) => Promise<PoolGameDescriptor>)
type ReceiptWatch = { direct?: { key: string; details: BeaconAdmission } }

function orderOutputReader(client: Client) {
  return createTxidBatchReader<VirtualCoin>(async ids => {
    const { vtxos } = await index(client).getVtxos({ outpoints: ids.map(txid => ({ txid, vout: 0 })), spendableOnly: false })
    return vtxos.filter(coin => coin.vout === 0)
  }, coin => coin.txid, 24)
}

/** Verify an outstanding order together with its current vault. A renewal can make the admission differ from the head. */
export async function readIndexedPendingTicket(client: Client, descriptor: PoolGameDescriptor, snapshot: PoolGameSnapshot,
  orderTxid: string): Promise<BeaconReceiptEvidence | 'changed' | undefined> {
  if (snapshot.phase !== 'funded' || !snapshot.batch) return 'changed'
  fundedBeaconExposure(descriptor, snapshot)
  const ids = [orderTxid, snapshot.outpoint.txid]
  return withCurrentPoolHistory(client, descriptor, snapshot, read =>
    withTxidPrefetch(read, ids, readTx => withTxidPrefetch(orderOutputReader(client), ids, async load => {
      let observed: BeaconReceiptEvidence | undefined
      const receipt = await indexedReceipt(client, descriptor, orderTxid, load, readTx, undefined, undefined,
        evidence => { observed = evidence })
      if (receipt || (observed && observed.headTxid !== snapshot.outpoint.txid)) return 'changed' as const
      return observed
    })))
}

/** Share one reader across concurrent lookups. Each ticket still needs an independent indexed proof. */
export function createBeaconReceiptReader(client: Client, payoutScripts?: ReadonlySet<string>, { watch = false, batchInputs = false } = {}) {
  const readIndexedTx = transactionReader(client)
  const load = orderOutputReader(client)
  const readInput = batchInputs ? createPoolInputReader(index(client)) : undefined
  const watchState: ReceiptWatch | undefined = watch ? {} : undefined
  // A watch can poll the same order and admission repeatedly. Retain the indexed
  // sources for that session and always read VTXO state from the index.
  const sources = new Map<string, Transaction>()
  const readTx: ReadTransaction = watch ? async id => {
    const saved = sources.get(id)
    if (saved) return saved
    const tx = await readIndexedTx(id)
    if (tx) {
      if (sources.size >= 24) sources.delete(sources.keys().next().value!)
      sources.set(id, tx)
    }
    return tx
  } : readIndexedTx
  return async (vault: ReceiptVault, orderTxid: string, report?: (progress: BeaconReceiptProgress) => void, observe?: ObserveReceipt) => {
    if (!/^[0-9a-f]{64}$/.test(orderTxid)) throw new Error('Invalid order ID')
    try {
      return await indexedReceipt(client, vault, orderTxid, load, readTx, payoutScripts, report, observe, watchState, readInput)
    } catch (error) {
      // A renewal can be marked spent before its replacement is visible.
      if (error instanceof PendingRenewal) return undefined
      sources.clear()
      if (watchState) watchState.direct = undefined
      throw error
    }
  }
}

// Arkd publishes accepted spends before it projects the funded output. At
// this point the operator has signed the whole admission and its checkpoints.
// This proof can start the draw preview, never finish a receipt or a refund.
async function signedAdmission(client: Client, descriptor: PoolGameDescriptor, admission: Transaction,
  round: number, count: number, readTx: ReadTransaction): Promise<Transaction[] | undefined> {
  const mixed = descriptor.beacon.atomicLiquidity === 1 && admission.inputsLength === count + 2
  if (!mixed && admission.inputsLength !== count + 1) return
  const vault = createPoolGameVault(client, descriptor), order = beaconOrderContract(client, descriptor)
  const lp = mixed ? liquidityOrderContract(client, descriptor) : undefined
  const inputs = [
    { contract: vault, fn: vault.unlock.admit({ arkadeScript: [round] }).fn },
    ...Array.from({ length: count }, () => ({ contract: order, fn: order.unlock.fill().fn })),
    ...(lp ? [{ contract: lp, fn: lp.unlock.fill().fn }] : []),
  ]
  const checkpoints = await Promise.all(inputs.map((_, vin) => readTx(hex.encode(admission.getInput(vin).txid!))))
  if (!checkpoints.every((tx): tx is Transaction => !!tx)) return
  const outpoints = checkpoints.map(tx => {
    const source = tx.getInput(0)
    return { txid: hex.encode(source.txid!), vout: source.index! }
  })
  if (new Set(outpoints.map(p => p.txid + ':' + p.vout)).size !== inputs.length) return
  const { vtxos } = await index(client).getVtxos({ outpoints, spendableOnly: false })
  for (const [vin, checkpoint] of checkpoints.entries()) {
    const origin = outpoints[vin], input = admission.getInput(vin)
    const prev = checkpoint.getInput(0).witnessUtxo, output = checkpoint.getOutput(0)
    const matches = vtxos.filter(coin => coin.txid === origin.txid && coin.vout === origin.vout)
    const coin = matches[0], { contract, fn } = inputs[vin]
    if (matches.length !== 1 || !isVtxoSpent(coin) || coin.arkTxId !== admission.id || coin.spentBy !== checkpoint.id ||
        coin.script !== hex.encode(contract.pkScript) || !prev || hex.encode(prev.script) !== coin.script ||
        prev.amount !== BigInt(coin.value) || checkpoint.inputsLength !== 1 || checkpoint.id !== hex.encode(input.txid!) ||
        input.index !== 0 || !input.witnessUtxo || !output.script || input.witnessUtxo.amount !== output.amount ||
        hex.encode(input.witnessUtxo.script) !== hex.encode(output.script)) return
    if (vin === 0 && (coin.assets?.length !== 1 || coin.assets[0].assetId !== descriptor.controlAssetId ||
        coin.assets[0].amount !== 1n)) return
    // Resolve the signer and leaf from our own compiled contract, never from
    // the signatures supplied by the index. Require SIGHASH_DEFAULT.
    const leaf = tapLeafHash(scriptFromTapLeafScript(fn.tapLeafScript))
    const keys = fn.signerKeys.map((key: Uint8Array) => hex.encode(key))
    if (keys.length !== 1) return
    verifyTapscriptSignatures(checkpoint, 0, keys, undefined, undefined, leaf)
    verifyTapscriptSignatures(admission, vin, keys, undefined, undefined, leaf)
  }
  return checkpoints.slice(1, count + 1)
}

async function indexedDirectReceipt(client: Client, descriptor: PoolGameDescriptor, first: VirtualCoin,
  load: (txid: string) => Promise<VirtualCoin | undefined>, readTx: ReadTransaction, payoutScripts?: ReadonlySet<string>,
  report?: (progress: BeaconReceiptProgress) => void, observe?: ObserveReceipt, readInput?: ReadInput,
  watch?: ReceiptWatch): Promise<FlipReceipt | undefined> {
  if (first.vout !== 0 || first.assets?.length !== 1 || first.assets[0].assetId !== descriptor.controlAssetId ||
      first.assets[0].amount !== 1n) throw new Error('Not a canonical direct vault admission')
  const admission = await readTx(first.txid)
  if (!admission) return
  const ticket = directTicket(descriptor, admission)
  if (!ticket) throw new Error('Not a direct vault admission')
  if (payoutScripts && !payoutScripts.has(hex.encode(decodeArcadeTicket(ticket).script))) {
    throw new Error('Ticket pays a different wallet')
  }
  const vault = createPoolGameVault(client, descriptor)
  if (admission.getOutput(0).amount !== BigInt(first.value)) throw new Error('Admission differs from its indexed output')
  const initial = poolGamePositionFromSource(vault, descriptor, first, admission, first)
  // Every poll reads the output afresh. Reuse its admission proof while the
  // same output remains unspent. Check the admission inputs again if we
  // observe a spend or renewal and need to verify the settlement.
  const key = watch && !isVtxoSpent(first) && !first.arkTxId && !first.isSwept && !first.isUnrolled
    ? JSON.stringify([descriptor, first.txid, first.vout, first.script, first.value, first.createdAt]) : undefined
  const cached = key !== undefined && watch?.direct?.key === key ? structuredClone(watch.direct.details) : undefined
  if (watch && !cached) watch.direct = undefined
  const [details, head] = await Promise.all([
    cached ?? directAdmission(client, descriptor, admission, initial, ticket, readTx, readInput),
    traverseRenewals(client, descriptor, initial, true),
  ])
  if (!details) return
  if (watch && key !== undefined && !cached) watch.direct = { key, details: structuredClone(details) }
  const spent = head.coin as VirtualCoin, ticketHex = hex.encode(ticket)
  const evidence = (settlement?: VirtualCoin): BeaconReceiptEvidence => ({
    ...details, admissionTxid: admission.id, headTxid: head.coin.txid, settlementTxid: settlement?.txid ?? null,
    ...evmnetOrderTiming(details.round, { order: first.createdAt, admission: first.createdAt, settlement: settlement?.createdAt }),
  })
  observe?.(evidence())
  report?.({ phase: spent.arkTxId ? 'verifying' : 'admitted', round: details.round, drand: 'evmnet',
    headTxid: head.coin.txid, admission: details, ticketHex })
  if (!spent.arkTxId) return
  const [indexedSettlement, settlement, checkpoint] = await Promise.all([
    load(spent.arkTxId), readTx(spent.arkTxId), spent.spentBy ? readTx(spent.spentBy) : undefined,
  ])
  if (!indexedSettlement || !settlement || !checkpoint) return
  const input = settlement.getInput(0), source = checkpoint.getInput(0)
  if (settlement.inputsLength !== 1 || !input.txid || hex.encode(input.txid) !== checkpoint.id || input.index !== 0 ||
      checkpoint.inputsLength !== 1 || !source.txid || hex.encode(source.txid) !== head.coin.txid || source.index !== 0 ||
      !source.witnessUtxo || source.witnessUtxo.amount !== BigInt(head.coin.value) ||
      hex.encode(source.witnessUtxo.script) !== spent.script ||
      indexedSettlement.script !== spent.script || indexedSettlement.assets?.length !== 1 ||
      indexedSettlement.assets[0].assetId !== descriptor.controlAssetId || indexedSettlement.assets[0].amount !== 1n ||
      settlement.getOutput(0).amount !== BigInt(indexedSettlement.value)) throw new Error('Invalid direct wager settlement')
  const next = poolGamePositionFromSource(vault, descriptor, indexedSettlement, settlement, indexedSettlement)
  if (next.state.phase !== 'idle' || next.state.supply !== head.state.supply) throw new Error('Invalid direct settlement state')
  const [result] = await receipts(client, descriptor, head, settlement, undefined, admission, details)
  if (result.ticketHex !== ticketHex) throw new Error('Direct ticket is missing from settlement')
  observe?.(evidence(indexedSettlement))
  return result
}

async function indexedReceipt(client: Client, resolve: ReceiptVault, orderTxid: string,
  load: (txid: string) => Promise<VirtualCoin | undefined>, readTx: ReadTransaction,
  payoutScripts?: ReadonlySet<string>, report?: (progress: BeaconReceiptProgress) => void,
  observe?: ObserveReceipt, watch?: ReceiptWatch, readInput?: ReadInput): Promise<FlipReceipt | 'refunded' | undefined> {
  const first = await load(orderTxid)
  if (!first) return undefined
  const descriptor = typeof resolve === 'function' ? await resolve(first.script) : resolve
  if (descriptor.beacon.directAdmission === 1 && first.script === hex.encode(createPoolGameVault(client, descriptor).pkScript)) {
    return indexedDirectReceipt(client, descriptor, first, load, readTx, payoutScripts, report, observe, readInput, watch)
  }
  const { drand } = descriptor.beacon
  const chain = drand ? { drand } : {}
  const orderTiming = drand === 'evmnet' ? evmnetOrderTiming : quicknetOrderTiming
  const script = beaconOrderContract(client, descriptor).pkScript
  if (first.script !== hex.encode(script)) throw new Error('Not a vault order')
  const order = first.settledBy && !first.arkTxId ? await followBeaconRenewals(client, { txid: orderTxid, vout: 0 }, script, [44]) : first
  if (!order.arkTxId) {
    if (watch) void readTx(orderTxid).catch(() => undefined)
    return undefined
  }
  // The spent input can tell us which checkpoint to request in the same round
  // trip as the admission. The admission itself still determines the input set.
  const [indexed, admission, original, checkpoint] = await Promise.all([
    load(order.arkTxId), readTx(order.arkTxId), readTx(orderTxid),
    watch && order.spentBy && /^[0-9a-f]{64}$/.test(order.spentBy) ? readTx(order.spentBy) : undefined,
  ])
  if (!admission || !original || (!indexed && (!watch || !report || admission.inputsLength < 2))) return undefined
  const vault = createPoolGameVault(client, descriptor)
  const ticket = packet(original, 44)
  if (payoutScripts && !payoutScripts.has(hex.encode(decodeArcadeTicket(ticket).script))) {
    throw new Error('Ticket pays a different wallet')
  }
  if (admission.inputsLength === 1) {
    if (admission.getOutput(0).amount !== BigInt(order.value) || hex.encode(admission.getOutput(0).script!) !== hex.encode(decodeArcadeTicket(ticket).script)) throw new Error('Mismatched refund')
    return 'refunded'
  }
  const initial = poolGamePositionFromSource(vault, descriptor, { txid: admission.id, vout: 0 }, admission, indexed)
  const batch = initial.state.batch
  const tickets = batch && decodeBeaconBatch(hex.decode(batch.ticketsHex), MAX_BATCH)
  if (!batch || !tickets?.some(item => hex.encode(item) === hex.encode(ticket))) {
    throw new Error('Ticket is missing from admission')
  }
  // Match the exact input even when two orders copied the same ticket bytes.
  const identify = (checkpoints: Transaction[]): BeaconAdmission => {
    if (checkpoints.some((_, slot) => admission.getInput(slot + 1).index !== 0)) throw new Error('Invalid admission inputs')
    const fields = identifyBeaconAdmission(tickets, ticket, hex.decode(order.txid), script, checkpoints)
    const output = original.getOutput(0)
    if (decodeArcadeTicket(ticket).stakeSats !== first.value || order.value !== first.value ||
        output.amount !== BigInt(first.value) || !output.script || hex.encode(output.script) !== first.script ||
        first.assets?.length || order.assets?.length) throw new Error('Admission differs from the original order')
    const variant = ticketVariant(fields.code, ticket)
    return { orderTxid, round: batch.round, ...fields, ...chain, ...(variant && { variant }) }
  }
  if (!indexed) {
    // A private or partially projected index may omit signatures. Keep polling
    // for the regular funded-output proof without advancing the journal.
    const signed = await signedAdmission(client, descriptor, admission, batch.round, tickets.length, readTx).catch(() => undefined)
    if (!signed) return undefined
    const details = identify(signed)
    if (signed[details.slot]?.id !== order.spentBy) return undefined
    report?.({ phase: 'accepted', round: batch.round, ...chain, headTxid: admission.id, admission: details, ticketHex: hex.encode(ticket) })
    return undefined
  }
  const head = await traverseRenewals(client, descriptor, initial, true)
  const spent = head.coin as VirtualCoin
  const evidence = (details: BeaconAdmission, settlement?: VirtualCoin): BeaconReceiptEvidence => ({
    ...details, admissionTxid: admission.id, headTxid: head.coin.txid, settlementTxid: settlement?.txid ?? null,
    ...orderTiming(batch.round, {
      order: first.createdAt, admission: indexed.createdAt, settlement: settlement?.createdAt,
    }),
  })
  const reportAdmission = (details: BeaconAdmission, phase: BeaconReceiptProgress['phase'] = 'admitted') => report?.({
    phase, round: batch.round, ...chain, headTxid: head.coin.txid, admission: details, ticketHex: hex.encode(ticket),
  })
  const readAdmissionCheckpoints = () => readCheckpoints(client, descriptor, admission, tickets.length,
    txid => checkpoint?.id === txid ? Promise.resolve(checkpoint) : readTx(txid))
  if (!spent?.arkTxId) {
    if (!report && !observe) return undefined
    const checkpoints = await readAdmissionCheckpoints()
    if (!checkpoints.every((tx): tx is Transaction => !!tx)) return undefined
    const details = identify(checkpoints)
    observe?.(evidence(details))
    reportAdmission(details)
    return undefined
  }
  report?.({ phase: 'admitted', round: batch.round, ...chain })
  report?.({ phase: 'verifying', round: batch.round, ...chain })
  const [indexedSettlement, settlement, checkpoints] = await Promise.all([
    load(spent.arkTxId), readTx(spent.arkTxId), readAdmissionCheckpoints().then(checkpoints => {
      if (!checkpoints.every((tx): tx is Transaction => !!tx)) return undefined
      if (watch && report) reportAdmission(identify(checkpoints), 'verifying')
      return checkpoints
    }),
  ])
  if (!indexedSettlement || !settlement || !checkpoints) return undefined
  const record = (await receipts(client, descriptor, head, settlement, checkpoints, admission)).find(r => r.orderTxid === order.txid)
  if (!record || record.ticketHex !== hex.encode(ticket)) throw new Error('Ticket is missing from settlement')
  if (observe) {
    const details = identify(checkpoints)
    if (record.slot !== details.slot) throw new Error('Settlement slot differs from admission')
    observe(evidence(details, indexedSettlement))
  }
  return { ...record, orderTxid }
}

function refundable(order: BeaconOrder, retries?: BeaconOrderRetries) {
  if (order.expires > clock() || !order.coin.sourceTx || retries?.ready('refund', order.coin.txid) === false) return false
  try { return !Extension.fromTx(Transaction.fromRaw(order.coin.sourceTx)).getAssetPacket() }
  catch { return false }
}

async function sendRefund(client: Client, descriptor: PoolGameDescriptor, order: BeaconOrder, retries?: BeaconOrderRetries): Promise<Step> {
  const contract = beaconOrderContract(client, descriptor)
  const tx = contract.functions.refund().from(order.coin).to(decodeArcadeTicket(order.ticket).script, BigInt(order.coin.value))
  const result = await (retries ? retries.spends.send(tx, index(client)) : tx.send())
  return { action: 'refunded', txid: result.txid }
}

async function tryRefund(client: Client, descriptor: PoolGameDescriptor, order: BeaconOrder, retries?: BeaconOrderRetries) {
  if (!retries) return sendRefund(client, descriptor, order)
  const queue = descriptor.beacon.atomicLiquidity === 1 ? 'wager' : undefined
  return await retries.refund(order.coin.txid, () => sendRefund(client, descriptor, order, retries), queue) ?? { action: 'waiting' }
}

// Keep each queue's slow read for a later tick. Only discovery has a deadline.
// A submitted spend stays fenced until its own observer reconciles it.
function candidateScan<T>() {
  type Scan = { read: Promise<{ value: T }>; expires: number }
  const pending = new WeakMap<Client, Map<string, Scan>>()
  return async (client: Client, id: string, discover: () => Promise<T>): Promise<T | undefined> => {
    const scans = pending.get(client) ?? new Map<string, Scan>()
    pending.set(client, scans)
    let scan = scans.get(id)
    if (!scan || Date.now() >= scan.expires) {
      const next: Scan = { read: discover().then(value => ({ value })), expires: Infinity }
      void next.read.then(() => { next.expires = Date.now() + 5000 }, () => {
        if (scans.get(id) === next) scans.delete(id)
      })
      scans.set(id, next)
      scan = next
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([scan.read, new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), 750)
      })])
      if (result && scans.get(id) === scan) scans.delete(id)
      return result?.value
    } finally { clearTimeout(timer) }
  }
}

const scanLiquidity = candidateScan<FundedLiquidityOrder[]>()
const scanLiquidityPeer = candidateScan<PoolGamePosition | undefined>()
const scanExpiredWagers = candidateScan<IndexedOrder | undefined>()
const scanAdmission = candidateScan<Awaited<ReturnType<typeof chooseOrders>>>()

async function liquidityCandidates(client: Client, descriptor: PoolGameDescriptor) {
  if (descriptor.beacon.atomicLiquidity !== 1) return []
  if (isSecondaryVault(descriptor)) return []
  return await scanLiquidity(client, descriptor.bootstrapTxid, () => discoverLiquidityOrders(client, descriptor).catch(() => [])) ?? []
}

function mayFillLiquidity(client: Client, lp: FundedLiquidityOrder, retries?: BeaconOrderRetries) {
  const now = clock(), cutoff = (now + poolInputPolicy(client).minTTL + 60) * 1000
  return lp.order.expires > now + 1 && !!lp.coin.expiresAt && lp.coin.expiresAt.getTime() > cutoff &&
    retries?.ready('admit', lp.coin.txid) !== false
}

function firstLiquidity(client: Client, descriptor: PoolGameDescriptor, head: PoolGamePosition,
  candidates: FundedLiquidityOrder[], retries?: BeaconOrderRetries) {
  for (const lp of candidates) {
    if (!mayFillLiquidity(client, lp, retries)) continue
    try {
      const plan = planLiquidity(client, descriptor, head, lp)
      return { lp, navSats: Number(plan.nextNavSats) }
    } catch { continue }
  }
}

async function submitLiquidity(client: Client, fill: arkade.ArkadeTransactionBuilder, lp: FundedLiquidityOrder, retries?: BeaconOrderRetries): Promise<Step> {
  try {
    const result = await (retries ? retries.admit([lp.coin.txid], () => retries.spends.send(fill, index(client))) : fill.send())
    return result ? { action: 'liquidity', txid: result.txid } : { action: 'waiting' }
  } catch (error) {
    if (error instanceof PoolSpendConflict) return { action: 'waiting' }
    if (await matchesRejectedAdmission(fill, error)) retries?.failedLiquidity(lp.coin.txid)
    throw error
  }
}

export type PairedFillGate = (order: FundedLiquidityOrder, heads: [PoolGameSnapshot, PoolGameSnapshot]) => boolean

export interface ElasticKeeper {
  targets(): readonly boolean[]
  drain(active: boolean): void
  report(message: string, changedLane?: number): void
}

async function elasticStep(client: Client, descriptor: PoolGameDescriptor, bank: PoolGamePosition,
  keeper: ElasticKeeper, retries?: BeaconOrderRetries, signal?: AbortSignal): Promise<Step> {
  const waiting: Step = { action: 'waiting' }
  const usable = (await liquidityCandidates(client, descriptor)).filter(lp => mayFillLiquidity(client, lp, retries))
  const wanted = keeper.targets()
  const count = bank.state.activeCount
  if (wanted.length !== 4 || count === undefined) throw new Error('Invalid treasury policy')
  if (!usable.length) {
    keeper.drain(false)
    if (count === 4 && wanted.every(Boolean)) {
      keeper.report('Four vaults open')
      return waiting
    }
  }
  const slots = elasticDescriptors(descriptor).slice(1)
  // A missing game must never block the other games or a cash-only fill.
  const games = await Promise.all(slots.map(d => readPoolGamePosition(createPoolGameVault(client, d), d, index(client),
    { includeExpired: true }).catch(() => undefined)))
  signal?.throwIfAborted()
  if (retries?.spends.draining) return waiting
  const idle = games.map(g => !!g && g.state.phase === 'idle' && poolGameSnapshot(g).readyForOperations)
  const movable = games.map((g, i) => idle[i] && !!g?.state.navSats)
  const free = games.reduce((sum, g, i) => sum + (movable[i] ? g!.state.navSats : 0n), bank.state.navSats)
  const remaining = count - movable.filter(Boolean).length
  if (remaining < 0) return waiting
  const candidate = usable.find(lp => {
    if (!lp.order.cashOnly && remaining) return false
    try {
      const { held } = requireFundedLiquidityOrder(client, descriptor, lp)
      quoteElasticLiquidityOrder(descriptor.beacon, { ...bank.state, activeCount: remaining, navSats: free },
        lp.order, { value: BigInt(lp.coin.value), shares: held })
      return true
    } catch { return false }
  })
  keeper.drain(!!candidate)
  if (candidate && !movable.some(Boolean)) {
    const fill = buildElasticLiquidityFill(client, descriptor, bank, candidate, games.filter((g): g is PoolGamePosition => !!g))
    keeper.report('Processing liquidity order')
    return submitLiquidity(client, fill, candidate, retries)
  }
  let lane = movable.findIndex((open, i) => open && (candidate || !wanted[i]))
  let amount = 0n
  if (lane < 0) {
    const parked = games.map((g, i) => wanted[i] && idle[i] && g?.state.navSats === 0n)
    lane = parked.findIndex(Boolean)
    if (lane < 0) {
      keeper.report(wanted.filter(Boolean).length === count ? 'Capacity stable' : 'Waiting for an idle vault')
      return waiting
    }
    const portion = bank.state.navSats / BigInt(parked.filter(Boolean).length + 1)
    amount = portion > 1_000_000n ? 1_000_000n : portion
    if (amount < 2500n) {
      if (bank.state.navSats < 5000n) {
        keeper.report('Insufficient liquid equity to open another vault')
        return waiting
      }
      amount = 2500n
    }
  }
  const change = buildElasticScale(client, descriptor, bank, games[lane]!, lane, amount)
  keeper.report(candidate ? 'Returning idle equity for a liquidity order' : amount ? 'Opening vault' : 'Closing vault')
  const result = await (retries ? retries.spends.send(change, index(client)) : change.send())
  keeper.report(amount ? 'Vault opened' : 'Vault closed', lane)
  return { action: 'liquidity', txid: result.txid }
}

async function pairedLiquidityStep(client: Client, descriptor: PoolGameDescriptor, head: PoolGamePosition,
  retries?: BeaconOrderRetries, signal?: AbortSignal, refundOrders?: boolean, allowFill?: PairedFillGate): Promise<Step> {
  const [primary, peer] = pairedDescriptors(descriptor)
  if (descriptor.controlAssetId !== primary.controlAssetId) return { action: 'waiting' }
  const requests = await liquidityCandidates(client, descriptor)
  signal?.throwIfAborted()
  const usable = requests.filter(lp => mayFillLiquidity(client, lp, retries))
  if (usable.length) {
    const second = await scanLiquidityPeer(client, peer.controlAssetId, () =>
      readPoolGamePosition(createPoolGameVault(client, peer), peer, index(client), { includeExpired: true }))
    signal?.throwIfAborted()
    if (second && !retries?.spends.draining) {
      for (const lp of usable) {
        if (!mayFillLiquidity(client, lp, retries)) continue
        if (allowFill && !allowFill(lp, [poolGameSnapshot(head), poolGameSnapshot(second)])) continue
        let fill: arkade.ArkadeTransactionBuilder
        try { fill = buildPairedLiquidityFill(client, primary, [head, second], lp) }
        catch { continue }
        return submitLiquidity(client, fill, lp, retries)
      }
    }
  }
  if (refundOrders !== false) return chooseRefund(client, descriptor, undefined, requests, retries)
  return { action: 'waiting' }
}

async function chooseRefund(client: Client, descriptor: PoolGameDescriptor, wager: IndexedOrder | undefined,
  candidates: FundedLiquidityOrder[], retries?: BeaconOrderRetries): Promise<Step> {
  if (retries?.spends.draining) return { action: 'waiting' }
  const expired = candidates.find(lp => lp.order.expires <= clock() && retries?.ready('refund', lp.coin.txid, 'liquidity') !== false)
  const queue = descriptor.beacon.atomicLiquidity === 1 ? 'wager' : undefined
  if (wager && retries?.ready('refund', wager.coin.txid, queue) !== false &&
      (!expired || compareFunding(wager.coin, expired.coin) < 0)) {
    return tryRefund(client, descriptor, wager, retries)
  }
  if (!expired) return { action: 'waiting' }
  const submit = async (): Promise<Step> => {
    const tx = buildLiquidityRefund(client, descriptor, expired)
    const result = await (retries ? retries.spends.send(tx, index(client)) : tx.send())
    return { action: 'refunded', txid: result.txid }
  }
  return (retries ? await retries.refund(expired.coin.txid, submit, 'liquidity') : await submit()) ?? { action: 'waiting' }
}

export async function refundNextBeaconOrder(client: Client, descriptor: PoolGameDescriptor, retries?: BeaconOrderRetries,
  signal?: AbortSignal, queue?: RefundQueue): Promise<Step> {
  const atomic = descriptor.beacon.atomicLiquidity === 1, paired = descriptor.beacon.pairedDirect === 1
  if (signal?.aborted || paired && queue === 'wager' ||
      retries?.refundAvailable(atomic ? queue : undefined) === false) return { action: 'waiting' }
  const findWager = () => firstRefund(client, descriptor, retries)
  const wager = queue === 'liquidity' || paired ? undefined : atomic
    ? scanExpiredWagers(client, descriptor.bootstrapTxid, findWager) : findWager()
  const transfers = queue === 'wager' ? [] : liquidityCandidates(client, descriptor)
  const [order, requests] = await Promise.allSettled([wager, transfers])
  if (signal?.aborted || retries?.spends.draining) return { action: 'waiting' }
  const result = await chooseRefund(client, descriptor, order.status === 'fulfilled' ? order.value : undefined,
    requests.status === 'fulfilled' ? requests.value : [], retries)
  if (result.action === 'waiting' && order.status === 'rejected') throw order.reason
  if (result.action === 'waiting' && requests.status === 'rejected') throw requests.reason
  return result
}

export async function refundExpiredBeaconOrder(client: Client, descriptor: PoolGameDescriptor, orderTxid: string, signal?: AbortSignal): Promise<Step> {
  signal?.throwIfAborted()
  if (!/^[0-9a-f]{64}$/.test(orderTxid)) throw new Error('Invalid order ID')
  const script = beaconOrderContract(client, descriptor).pkScript
  const coin = await followBeaconRenewals(client, { txid: orderTxid, vout: 0 }, script, [44])
  if (isVtxoSpent(coin)) return { action: 'waiting' }
  const tx = await source(client, coin.txid)
  const ticket = packet(tx, 44), { stakeSats, expires } = decodeArcadeTicket(ticket)
  if (stakeSats !== coin.value || coin.assets?.length || Extension.fromTx(tx).getAssetPacket()) throw new Error('Invalid refund source')
  if (expires > clock()) return { action: 'waiting' }
  signal?.throwIfAborted()
  return sendRefund(client, descriptor, { coin: { ...coin, sourceTx: tx.toBytes() }, ticket, expires })
}

export type BeaconSettlementIssue = 'proof-unavailable' | 'unsupported-proof'
export const BEACON_SETTLEMENT_OUTCOMES = [
  'proof-unavailable', 'proof-failed', 'build-failed', 'unsupported-proof', 'submission-failed', 'submitted',
] as const
export type BeaconSettlementOutcome = typeof BEACON_SETTLEMENT_OUTCOMES[number]
export interface BeaconSettlementAttempt {
  /** A submitted transaction still needs an indexed settlement receipt. */
  outcome: BeaconSettlementOutcome
  round: number
  txid: string
  vout: number
  issue?: BeaconSettlementIssue
  rejectedSettlement?: RejectedSettlement
}

export async function executeBeaconStep(client: Client, descriptor: PoolGameDescriptor,
  relayOptions?: BeaconReadOptions & {
    settlementWallet?: Wallet
    elasticKeeper?: ElasticKeeper
    allowPairedFill?: PairedFillGate
    onFastSettlement?: (txid: string, elapsedMs: number) => void
    expectedRound?: number
    recoveryOnly?: boolean
    /** Browser helpers refund only the ticket held by their own order lock. */
    refundOrders?: boolean
    retries?: BeaconOrderRetries
    onMissingHead?: () => void
    onIdle?: (snapshot: PoolGameSnapshot) => void
    onFunded?: (snapshot: PoolGameSnapshot) => void
    onAdmissionProof?: (outcome: 'accepted' | 'rejected') => void
    onSettlement?: (attempt: BeaconSettlementAttempt) => void
    onDrawProof?: (head: { txid: string; vout: number; round: number; signature: string }) => void
  }): Promise<Step> {
  relayOptions?.signal?.throwIfAborted()
  const vault = createPoolGameVault(client, descriptor)
  const head = await readPoolGamePosition(vault, descriptor, index(client), { includeExpired: true })
  relayOptions?.signal?.throwIfAborted()
  const batch = head?.state.batch
  const { drand } = descriptor.beacon
  const drawAtMs = batch && !head.coin.isSwept ? timeOfBeaconRound(batch.round, drand) * 1000 : undefined
  const retries = relayOptions?.retries
  if (retries?.spends.draining) return { action: 'waiting' }
  const expected = relayOptions?.expectedRound
  if (expected !== undefined && expected !== batch?.round) return { action: 'waiting' }
  if (head && batch) relayOptions?.onFunded?.(poolGameSnapshot(head))
  const now = Date.now()
  if (head && batch && drawAtMs !== undefined && drawAtMs <= now) {
    let settled
    let builder: arkade.ArkadeTransactionBuilder | undefined
    let startMs: number | undefined
    let failure: 'proof-failed' | 'build-failed' | 'submission-failed' = 'proof-failed'
    const attempt = { round: batch.round, txid: head.coin.txid, vout: head.coin.vout }
    try {
      const { relays, signal, fetch, timeoutMs, proofStore, retryNotFound = now - drawAtMs < 3000 } = relayOptions ?? {}
      const { signature } = await readArcadeRound(batch.round, {
        relays, signal, fetch, timeoutMs, proofStore, retryNotFound,
      }, drand)
      relayOptions?.signal?.throwIfAborted()
      if (retries?.spends.draining) return { action: 'waiting' }
      failure = 'build-failed'
      relayOptions?.onDrawProof?.({ ...attempt, signature })
      const signer = descriptor.beacon.fastSettlement === 1 ? relayOptions?.settlementWallet : undefined
      let publish: Awaited<ReturnType<typeof prepareFastSettlement>> | undefined
      if (signer) {
        const fast = buildBeaconSettlement(client, descriptor, head, signature, true).builder
        publish = await prepareFastSettlement(fast, signer, descriptor.operatorPubkey,
          signal, relayOptions?.onFastSettlement).catch(() => undefined)
        signal?.throwIfAborted()
        if (retries?.spends.draining) return { action: 'waiting' }
        if (publish) builder = fast
      }
      builder ??= buildBeaconSettlement(client, descriptor, head, signature).builder
      failure = 'submission-failed'
      startMs = Date.now()
      settled = await (retries ? retries.spends.send(builder, index(client), publish) : publish ? publish() : builder.send())
    } catch (error) {
      const endMs = Date.now()
      relayOptions?.signal?.throwIfAborted()
      if (error instanceof PoolSpendConflict) return { action: 'waiting' }
      const rejection = drand === undefined && builder && failure === 'submission-failed' && relayOptions?.onSettlement
        ? await rejectedSettlement(builder, error).catch(() => undefined) : undefined
      // Only a matching transaction, emulation context and Quicknet instruction can block other vaults.
      const MissingProof = drand === 'evmnet' ? EvmnetProofUnavailableError : QuicknetProofUnavailableError
      const issue = failure === 'proof-failed' && error instanceof MissingProof && error.round === batch.round ? 'proof-unavailable'
        : rejection?.failedCheck ? 'unsupported-proof' : undefined
      if (rejection && startMs !== undefined && endMs >= startMs) rejection.attemptWindow = { startMs, endMs }
      relayOptions?.onSettlement?.({ ...attempt, outcome: issue ?? failure, issue, rejectedSettlement: rejection })
      if (expected !== undefined || relayOptions?.refundOrders === false || retries?.spends.draining) throw error
      // An operator rejecting settlement must not strand unadmitted orders behind it.
      const refund = await refundNextBeaconOrder(client, descriptor, retries, relayOptions?.signal)
      if (refund.action === 'refunded') return refund
      throw error
    }
    relayOptions?.onSettlement?.({ ...attempt, outcome: 'submitted' })
    const tx = 'indexed' in settled ? settled.indexed : Transaction.fromPSBT(base64.decode(settled.signedArkTx))
    return { action: 'settled', txid: settled.txid, receipts: await receipts(client, descriptor, head, tx) }
  }
  if (expected !== undefined) return { action: 'waiting', drawAtMs }
  if (!head) relayOptions?.onMissingHead?.()
  else if (!batch) relayOptions?.onIdle?.(poolGameSnapshot(head))
  if (descriptor.beacon.elasticDirect === 1) {
    if (isElasticBank(descriptor) && head && relayOptions?.elasticKeeper && poolGameSnapshot(head).readyForOperations) {
      return elasticStep(client, descriptor, head, relayOptions.elasticKeeper, retries, relayOptions.signal)
    }
    return { action: 'waiting', drawAtMs }
  }
  if (descriptor.beacon.pairedDirect === 1) {
    if (head && !batch && !relayOptions?.recoveryOnly && poolGameSnapshot(head).readyForOperations) {
      return pairedLiquidityStep(client, descriptor, head, retries, relayOptions?.signal, relayOptions?.refundOrders,
        relayOptions?.allowPairedFill)
    }
    if (relayOptions?.refundOrders !== false) {
      const refund = await refundNextBeaconOrder(client, descriptor, retries, relayOptions?.signal)
      if (refund.action === 'refunded') return refund
    }
    return { action: 'waiting', drawAtMs }
  }
  if (head && !batch && !relayOptions?.recoveryOnly && !isRecoveryOnlyVault(descriptor, client.network?.name) &&
      poolGameSnapshot(head).readyForOperations) {
    const nav = Number(head.state.navSats)
    const find = () => chooseOrders(client, descriptor, nav, retries)
    const atomic = descriptor.beacon.atomicLiquidity === 1
    const [read, transfers] = await Promise.allSettled([
      atomic ? scanAdmission(client, descriptor.bootstrapTxid, find) : find(),
      liquidityCandidates(client, descriptor),
    ])
    relayOptions?.signal?.throwIfAborted()
    if (retries?.spends.draining) return { action: 'waiting' }
    const requests = transfers.status === 'fulfilled' ? transfers.value : []
    const liquidity = requests.length ? firstLiquidity(client, descriptor, head, requests, retries) : undefined
    if (read.status === 'rejected' && !liquidity) throw read.reason
    const snapshot = read.status === 'fulfilled' ? read.value : undefined
    // A slow read may have started on a previous head. Recheck both budgets,
    // input reservations and deadlines against this turn before building.
    const minTTL = poolInputPolicy(client).minTTL, now = clock()
    const candidates = snapshot?.candidates.filter(({ order, id }) =>
      timely(order, minTTL, now) && retries?.ready('admit', id) !== false) ?? []
    const plan = planMixedBatch(descriptor, candidates, nav, liquidity)
    const selected = plan.wagers.map(item => item.order)
    const lp = plan.includeLiquidity ? liquidity?.lp : undefined
    const expired = snapshot?.expired
    if (lp && !selected.length) {
      return submitLiquidity(client, buildLiquidityFill(client, descriptor, head, lp), lp, retries)
    }
    if (!selected.length && relayOptions?.refundOrders !== false) {
      return chooseRefund(client, descriptor, expired, requests, retries)
    }
    if (selected.length) {
      // The next round strictly after two seconds is 3–5 whole seconds ahead.
      // Admission still has to pass the contract's operator-time check.
      const round = futureBeaconRound(clock(), 2, drand)
      const admission = buildBeaconAdmission(client, descriptor, head, selected, round, lp)
      const participants = lp ? [...selected, lp] : selected
      let result
      try {
        result = retries
          ? await retries.admit(participants.map(order => order.coin.txid), () => retries.spends.send(admission, index(client)))
          : await admission.send()
        if (!result) return { action: 'waiting' }
      } catch (error) {
        relayOptions?.signal?.throwIfAborted()
        if (error instanceof PoolSpendConflict) return { action: 'waiting' }
        if (!await matchesRejectedAdmission(admission, error)) throw error
        if (retries?.failedAdmission(error, participants)) throw error
        const unsupported = drand === undefined && unsupportedQuicknet(error)
        if (lp && !unsupported) retries?.failedLiquidity(lp.coin.txid)
        if (descriptor.beacon.admissionProof !== 1 || !unsupported) throw error
        const program = createPoolGameVault(client, descriptor).unlock.admit({ arkadeScript: [round] }).fn.arkadeScript
        if (!program || !rejectedAdmission(error, program)) throw error
        relayOptions?.onAdmissionProof?.('rejected')
        if (relayOptions?.refundOrders === false || retries?.spends.draining) throw error
        // A full batch can end selection before the first expired order is visible.
        const refundable = expired ?? await firstRefund(client, descriptor, retries)
        relayOptions?.signal?.throwIfAborted()
        const refund = await chooseRefund(client, descriptor, refundable, requests, retries)
        if (refund.action === 'refunded') return refund
        throw error
      }
      if (descriptor.beacon.admissionProof === 1) relayOptions?.onAdmissionProof?.('accepted')
      return { action: 'admitted', txid: result.txid }
    }
  } else if (relayOptions?.refundOrders !== false) {
    const refund = await refundNextBeaconOrder(client, descriptor, retries, relayOptions?.signal)
    relayOptions?.signal?.throwIfAborted()
    if (refund.action === 'refunded') return refund
  }
  return { action: 'waiting', drawAtMs }
}
