import {
  arkade, asset, buildOffchainTx, Extension, getAllNormalizedVtxos, isVtxoSpent, Transaction, UnknownPacket,
  type VirtualCoin, type Wallet,
} from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { encodeBeaconTicket, decodeBeaconTicket, encodeBeaconBatch, decodeBeaconBatch } from '@arkade-os/spellbook/beacon-order'
import { traceRenewalChain, traceRenewalOrigin } from '@arkade-os/spellbook/renewal'
import { selectWagerBatch, selectWagerBatchFromPages, type WagerCandidate } from '@arkade-os/spellbook/odds'
import { selectFunding, maxFundingAmount } from '@arkade-os/spellbook/funding'
import { createQuicknetVerifier, deriveQuicknetDraw, futureRound, quicknetRandomness, timeOfRound, type QuicknetFetchOptions } from './beacon'
import {
  assetFields, createPoolGameVault, poolGameSnapshot, poolInputPolicy, poolStatePackets, readPoolGamePosition, readPoolGamePositionAt,
  signPoolWalletStage, submitPoolWalletStage, verifyPoolBootstrap, type PoolBootstrapStage,
  type PoolGameDescriptor, type PoolGamePosition,
} from './pool-game-vault'
import { betCode, maxBeaconStake, quoteBeaconBet, winsBeaconBet, type Side } from './beacon-games'
export * from './beacon-games'
import orderArtifact from './artifact/beacon_order.json'

const orderProgram = arkade.programFromArtifact(orderArtifact, { singleOperatorKey: true })
const { verify: verifyRound, fetchRound } = createQuicknetVerifier()
const domain = new TextEncoder().encode('coinflip/quicknet/v1')
const clock = () => Math.floor(Date.now() / 1000)
export const MAX_BATCH = 6
export const MIN_STAKE = 500
export const MAX_BEACON_FUNDING_INPUTS = 8
const MIN_CHANGE = 330
export interface FlipReceipt {
  round: number
  signature: string
  randomness: string
  txid: string
  orderTxid: string
  stakeSats: number
  payoutSats: number
  side?: Side
  result?: Side
  code?: number
  roll?: number
  slot: number
  ticketHex: string
  edgeBps: number
}
export interface BeaconOrder {
  coin: arkade.Utxo
  ticket: Uint8Array
  expires: number
}
type Client = arkade.Arkade
type Step = { action: 'waiting' | 'admitted' | 'settled' | 'refunded'; txid?: string; receipts?: FlipReceipt[] }

function index(client: Client) {
  if (!client.indexer) throw new Error('An indexer is required for coinflip')
  return client.indexer
}
function fixed(n: number, length: number) {
  if (!Number.isSafeInteger(n) || n < 0 || n >= 2 ** (8 * length - 1)) throw new Error('Invalid ticket number')
  return Uint8Array.from({ length }, (_, i) => Math.floor(n / 256 ** i) % 256)
}
function decode(ticket: Uint8Array) {
  const { stakeSats, expires, code, script } = decodeBeaconTicket(ticket)
  if (stakeSats < MIN_STAKE || stakeSats > 1_000_000) throw new Error('Invalid beacon order')
  return { stakeSats, expires, code: betCode(code), script }
}
export function encodeTicket(script: Uint8Array, stake: number, side: Side | number, expires: number, id: Uint8Array) {
  const ticket = encodeBeaconTicket(script, stake, betCode(side), expires, id)
  decode(ticket)
  return ticket
}
export function drawFlip(signature: Uint8Array, ticket: Uint8Array, slot: number, edgeBps: number) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_BATCH || !Number.isInteger(edgeBps) || edgeBps < 0 ||
    edgeBps > 1000 || signature.length !== 48) throw new Error('Invalid draw parameters')
  const { code, stakeSats, script } = decode(ticket)
  const roll = deriveQuicknetDraw(signature, domain, ticket, slot)[0] % 64
  const side = (value: number): Side => value % 2 ? 'tails' : 'heads'
  const coin = code < 2 ? { side: side(code), result: side(roll) } : {}
  const quote = quoteBeaconBet(stakeSats, code, edgeBps)
  return { ...coin, code, roll, stakeSats, script, payoutSats: winsBeaconBet(code, roll) ? quote.payoutSats : 0 }
}
export function verifyFlipReceipt(receipt: FlipReceipt): boolean {
  try {
    const { round, signature, randomness, slot, ticketHex, edgeBps } = receipt
    if (!verifyRound(round, signature) || randomness !== hex.encode(quicknetRandomness(signature))) return false
    const draw = drawFlip(hex.decode(signature), hex.decode(ticketHex), slot, edgeBps)
    const legacy = draw.code < 2 && receipt.code === undefined && receipt.roll === undefined
    return (legacy || receipt.code === draw.code && receipt.roll === draw.roll) &&
      draw.payoutSats === receipt.payoutSats && draw.result === receipt.result &&
      draw.side === receipt.side && draw.stakeSats === receipt.stakeSats
  } catch { return false }
}
export function beaconOrderContract(client: Client, descriptor: PoolGameDescriptor): arkade.ArkadeContract {
  if (!descriptor.beacon) throw new Error('A beacon vault is required')
  return new arkade.ArkadeContract(client, orderProgram, { operatorKey: client.operatorKey, controlId: assetFields(descriptor.controlAssetId), recoveryMargin: poolInputPolicy(client).recoveryMarginSeconds })
}
function exposure(descriptor: PoolGameDescriptor, ticket: Uint8Array) {
  const { code, stakeSats } = decode(ticket)
  if (code > 1 && descriptor.beacon?.games !== 2) throw new Error('This vault only accepts coin flips')
  const quote = quoteBeaconBet(stakeSats, code, descriptor.minHouseEdgeBps)
  if (quote.payoutSats <= stakeSats) throw new Error('Choose a wager with a positive winning return')
  return quote.exposureSats
}

function batchLimits(descriptor: PoolGameDescriptor, navSats: number) {
  return {
    maxOrders: MAX_BATCH,
    capacitySats: 1_000_000 - navSats,
    exposureSats: Math.floor(navSats * descriptor.maxStakeBps / 10_000),
  }
}

type Wager = WagerCandidate & { order: BeaconOrder }

function timely(order: BeaconOrder, minTTL: number, now: number) {
  return order.expires > now + 1 && !!order.coin.expiresAt &&
    order.coin.expiresAt.getTime() > (now + minTTL + 60) * 1000
}

function wagerCandidates(orders: BeaconOrder[], descriptor: PoolGameDescriptor, minTTL: number, seen: Set<string>) {
  const now = clock(), candidates: Wager[] = []
  for (const order of orders) {
    const { coin } = order
    if (!timely(order, minTTL, now) || seen.has(coin.txid)) continue
    let exposureSats: number
    try { exposureSats = exposure(descriptor, order.ticket) } catch { continue }
    seen.add(coin.txid)
    candidates.push({ id: coin.txid, stakeSats: coin.value, exposureSats, order })
  }
  return candidates
}

async function chooseOrders(client: Client, descriptor: PoolGameDescriptor, navSats: number) {
  const limits = batchLimits(descriptor, navSats), minTTL = poolInputPolicy(client).minTTL
  let expired: BeaconOrder | undefined
  async function* pages() {
    const seen = new Set<string>()
    for await (const orders of orderPages(client, descriptor, MAX_BATCH)) {
      expired ??= orders.find(refundable)
      yield wagerCandidates(orders, descriptor, minTTL, seen)
    }
  }

  let chosen = await selectWagerBatchFromPages(pages(), limits)
  // Reading later pages can outlast an earlier ticket. Refresh once from a
  // complete snapshot before picking a round, without spending a stale order.
  const now = clock()
  if (chosen.some(({ order }) => !timely(order, minTTL, now))) {
    const orders = await discoverBeaconOrders(client, descriptor)
    expired = orders.find(refundable)
    chosen = selectWagerBatch(wagerCandidates(orders, descriptor, minTTL, new Set()), limits)
  }
  return { selected: chosen.map(candidate => candidate.order), expired }
}

const fundingPolicy = { maxInputs: MAX_BEACON_FUNDING_INPUTS, minChange: MIN_CHANGE }

export function selectBeaconFunding<T extends { value: number }>(coins: readonly T[], stake: number): T[] {
  return selectFunding(coins, stake, fundingPolicy)
}

export function maxBeaconFundingStake(values: readonly number[], cap: number): number {
  return maxFundingAmount(values, cap, fundingPolicy)
}

export async function stageBeaconOrder(wallet: Wallet, client: Client, descriptor: PoolGameDescriptor, stake: number, side: Side | number,
  save: (stage: PoolBootstrapStage) => Promise<void>, validFor = 45): Promise<string> {
  const code = betCode(side)
  if (code > 1 && descriptor.beacon?.games !== 2) throw new Error('This vault only accepts coin flips')
  const contract = createPoolGameVault(client, descriptor)
  await verifyPoolBootstrap(contract, descriptor, index(client))
  const position = await readPoolGamePosition(contract, descriptor, index(client))
  if (!position || !poolGameSnapshot(position).readyForOperations || !Number.isSafeInteger(stake) || stake < MIN_STAKE ||
      stake > maxBeaconStake(Number(position.state.navSats), descriptor.maxStakeBps, code, descriptor.minHouseEdgeBps) ||
      quoteBeaconBet(stake, code, descriptor.minHouseEdgeBps).payoutSats <= stake) throw new Error('Stake is outside the available vault limit')
  if (!Number.isInteger(validFor) || validFor < 3 || validFor > 120) throw new Error('Order lifetime is out of range')
  const expires = clock() + validFor, ttl = poolInputPolicy(client).minTTL
  const coins = await wallet.getSpendableVtxos({ withRecoverable: false, requireSynced: true, genericallySpendableOnly: true })
  const funding = selectBeaconFunding(coins.filter(c => !c.assets?.length && !isVtxoSpent(c) && !c.isSwept && !c.isUnrolled &&
    c.expiresAt && c.expiresAt.getTime() > (expires + ttl + 60) * 1000 && c.expiresAtHeight === undefined), stake)
  if (!funding.length) throw new Error('Choose a stake your fresh wallet funds can cover with spendable change')
  const lock = wallet.reserveVtxos(funding.map(({ txid, vout }) => ({ txid, vout })))
  try {
    const script = hex.decode(funding[0].script), ticket = encodeTicket(script, stake, side, expires, crypto.getRandomValues(new Uint8Array(16)))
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
    return (await submitPoolWalletStage(wallet, stage, save)).arkTxid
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
async function* orderPages(client: Client, descriptor: PoolGameDescriptor, firstPageSize = 32) {
  const script = hex.encode(beaconOrderContract(client, descriptor).pkScript)
  const coins = await getAllNormalizedVtxos(index(client), [script], { spendableOnly: true })
  const candidates = coins.filter(c => c.vout === 0 && !c.assets?.length && !isVtxoSpent(c) && c.value >= MIN_STAKE && c.value <= 1_000_000)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.txid.localeCompare(b.txid))
  for (let i = 0; i < candidates.length;) {
    const group = candidates.slice(i, i + (i === 0 ? firstPageSize : 32))
    i += group.length
    const found: BeaconOrder[] = []
    const { txs } = await index(client).getVirtualTxs(group.map(c => c.txid))
    const byId = new Map(txs.map(b => { const tx = Transaction.fromPSBT(base64.decode(b)); return [tx.id, tx] }))
    for (const coin of group) {
      const tx = byId.get(coin.txid)
      if (!tx) continue
      try {
        const ticket = packet(tx, 44), terms = decode(ticket)
        if (terms.stakeSats !== coin.value || tx.getOutput(0).amount !== BigInt(coin.value) ||
            hex.encode(tx.getOutput(0).script!) !== script) continue
        found.push({ coin: { ...coin, sourceTx: tx.toBytes() }, ticket, expires: terms.expires })
      } catch { continue }
    }
    yield found
  }
}

export async function discoverBeaconOrders(client: Client, descriptor: PoolGameDescriptor): Promise<BeaconOrder[]> {
  const found: BeaconOrder[] = []
  for await (const orders of orderPages(client, descriptor)) found.push(...orders)
  return found
}

async function firstRefund(client: Client, descriptor: PoolGameDescriptor) {
  for await (const orders of orderPages(client, descriptor)) {
    const expired = orders.find(refundable)
    if (expired) return expired
  }
}

function continuation(builder: arkade.ArkadeTransactionBuilder, descriptor: PoolGameDescriptor, position: PoolGamePosition, funded: boolean) {
  const group = asset.AssetGroup.create(asset.AssetId.fromString(descriptor.controlAssetId), null,
    [asset.AssetInput.create(0, 1n)], [asset.AssetOutput.create(0, 1n)], [])
  builder.withPacket(asset.Packet.create([group]))
  for (const p of poolStatePackets({ ...position.state, phase: funded ? 'funded' : 'idle' })) builder.withPacket(p)
  return builder
}
export function buildBeaconAdmission(client: Client, descriptor: PoolGameDescriptor, position: PoolGamePosition,
  orders: BeaconOrder[], round: number): arkade.ArkadeTransactionBuilder {
  if (position.state.phase !== 'idle' || !orders.length || orders.length > MAX_BATCH || new Set(orders.map(o => o.coin.txid)).size !== orders.length) {
    throw new Error('Invalid batch')
  }
  const vault = createPoolGameVault(client, descriptor), order = beaconOrderContract(client, descriptor)
  const stakes = orders.reduce((n, o) => n + decode(o.ticket).stakeSats, 0)
  const risk = orders.reduce((n, o) => n + exposure(descriptor, o.ticket), 0)
  const limits = batchLimits(descriptor, Number(position.state.navSats))
  if (risk > limits.exposureSats || stakes > limits.capacitySats) throw new Error('Batch exceeds vault exposure')
  const tx = vault.functions.admit({ arkadeScript: [round] }).from(position.coin)
  for (const o of orders) tx.from(o.coin, order.unlock.fill())
  tx.to(vault.pkScript, BigInt(position.coin.value + stakes)).withPacket(new UnknownPacket(36, encodeBeaconBatch(orders.map(o => o.ticket), MAX_BATCH)))
    .withPacket(new UnknownPacket(37, fixed(round, 4)))
  return continuation(tx, descriptor, position, true)
}
function draws(position: PoolGamePosition, signature: string, edgeBps: number) {
  const batch = position.state.batch
  if (!batch || !verifyRound(batch.round, signature)) throw new Error('Proof is invalid for this funded round')
  const bytes = hex.decode(batch.ticketsHex)
  return decodeBeaconBatch(bytes, MAX_BATCH).map((ticket, slot) => {
    return { ...drawFlip(hex.decode(signature), ticket, slot, edgeBps), ticketHex: hex.encode(ticket), slot }
  })
}
export function buildBeaconSettlement(client: Client, descriptor: PoolGameDescriptor, position: PoolGamePosition, signature: string): { builder: arkade.ArkadeTransactionBuilder; results: ReturnType<typeof draws> } {
  const vault = createPoolGameVault(client, descriptor), proof = hex.decode(signature)
  const results = draws(position, signature, descriptor.minHouseEdgeBps)
  const payouts = results.filter(r => r.payoutSats).map(r => ({ script: r.script, amount: BigInt(r.payoutSats) }))
  const remaining = BigInt(position.coin.value) - payouts.reduce((n, p) => n + p.amount, 0n)
  const tx = vault.functions.settle({ arkadeScript: [proof] }).from(position.coin).to([{ script: vault.pkScript, amount: remaining }, ...payouts])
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

async function receipts(client: Client, descriptor: PoolGameDescriptor, head: PoolGamePosition, settlement: Transaction,
  verifiedAdmission?: PoolGamePosition): Promise<FlipReceipt[]> {
  const signature = hex.encode(packet(settlement, 45)), edgeBps = descriptor.minHouseEdgeBps
  const results = draws(head, signature, edgeBps)
  // Replay already walked forward from the admission. Only a keeper starting at the head needs its ancestry.
  const original = verifiedAdmission ?? await traverseRenewals(client, descriptor, head, false)
  const admission = Transaction.fromRaw(original.sourceTx)
  const ids = results.map(r => hex.encode(admission.getInput(1 + r.slot).txid!))
  const { txs } = await index(client).getVirtualTxs(ids)
  const checkpoints = new Map(txs.map(b => { const tx = Transaction.fromPSBT(base64.decode(b)); return [tx.id, tx] }))
  const orderScript = hex.encode(beaconOrderContract(client, descriptor).pkScript)
  let vout = 1, total = 0
  const records = results.map(({ script, ...draw }) => {
    const checkpoint = checkpoints.get(ids[draw.slot]), order = checkpoint?.getInput(0)
    if (checkpoint?.inputsLength !== 1 || !order?.txid || order.index !== 0 ||
        order.witnessUtxo?.amount !== BigInt(draw.stakeSats) || hex.encode(order.witnessUtxo.script) !== orderScript) {
      throw new Error('Admission checkpoint differs from the order')
    }
    if (draw.payoutSats) {
      const payment = settlement.getOutput(vout++)
      if (payment.amount !== BigInt(draw.payoutSats) || hex.encode(payment.script!) !== hex.encode(script)) throw new Error('Settlement payout differs from the verified draw')
      total += draw.payoutSats
    }
    return { ...draw, orderTxid: hex.encode(order.txid), edgeBps, round: head.state.batch!.round, txid: settlement.id, signature, randomness: hex.encode(quicknetRandomness(signature)) }
  })
  const output = settlement.getOutput(0)
  if (output.amount !== BigInt(head.coin.value - total) || hex.encode(output.script!) !== head.coin.script || settlement.outputsLength !== vout + 2) throw new Error('Invalid settled vault balance')
  return records
}
/** Read-only milestones for a ticket. Only the returned receipt proves an outcome. */
export type BeaconReceiptProgress = { phase: 'admitted' | 'verifying'; round: number }

export async function recoverBeaconReceipt(client: Client, descriptor: PoolGameDescriptor, orderTxid: string,
  report?: (progress: BeaconReceiptProgress) => void): Promise<FlipReceipt | 'refunded' | undefined> {
  try {
    return await indexedReceipt(client, descriptor, orderTxid, report)
  } catch (error) {
    // The input can be marked settled before its replacement is visible.
    // Leave the journal intact, just as for an unindexed admission.
    if (error instanceof PendingRenewal) return undefined
    throw error
  }
}

async function indexedReceipt(client: Client, descriptor: PoolGameDescriptor, orderTxid: string,
  report?: (progress: BeaconReceiptProgress) => void): Promise<FlipReceipt | 'refunded' | undefined> {
  if (!/^[0-9a-f]{64}$/.test(orderTxid)) throw new Error('Invalid order ID')
  const load = async (txid: string) => (await index(client).getVtxos({ outpoints: [{ txid, vout: 0 }], spendableOnly: false })).vtxos
    .find(c => c.txid === txid && c.vout === 0)
  const first = await load(orderTxid)
  if (!first) return undefined
  const script = beaconOrderContract(client, descriptor).pkScript
  if (first.script !== hex.encode(script)) throw new Error('Not a vault order')
  const order = first.settledBy && !first.arkTxId ? await followBeaconRenewals(client, { txid: orderTxid, vout: 0 }, script, [44]) : first
  if (!order.arkTxId || !await load(order.arkTxId)) return undefined
  // The index can return PSBTs in any order. Fetch both immutable transactions in one round trip.
  const { txs } = await index(client).getVirtualTxs([order.arkTxId, orderTxid])
  const sources = new Map(txs.map(raw => {
    const tx = Transaction.fromPSBT(base64.decode(raw))
    return [tx.id, tx]
  }))
  const admission = sources.get(order.arkTxId), original = sources.get(orderTxid)
  if (!admission || !original) return undefined
  const vault = createPoolGameVault(client, descriptor)
  const ticket = packet(original, 44)
  if (admission.inputsLength === 1) {
    if (admission.getOutput(0).amount !== BigInt(order.value) || hex.encode(admission.getOutput(0).script!) !== hex.encode(decode(ticket).script)) throw new Error('Mismatched refund')
    return 'refunded'
  }
  const initial = await readPoolGamePositionAt(vault, descriptor, { txid: admission.id, vout: 0 }, index(client))
  const batch = initial.state.batch
  if (!batch || !decodeBeaconBatch(hex.decode(batch.ticketsHex), MAX_BATCH).some(item => hex.encode(item) === hex.encode(ticket))) {
    throw new Error('Ticket is missing from admission')
  }
  report?.({ phase: 'admitted', round: batch.round })
  const head = await traverseRenewals(client, descriptor, initial, true)
  const spent = head.coin as VirtualCoin
  if (!spent?.arkTxId || !await load(spent.arkTxId)) return undefined
  report?.({ phase: 'verifying', round: batch.round })
  const record = (await receipts(client, descriptor, head, await source(client, spent.arkTxId), initial)).find(r => r.orderTxid === order.txid)
  if (!record || record.ticketHex !== hex.encode(ticket)) throw new Error('Ticket is missing from settlement')
  return { ...record, orderTxid }
}

function refundable(order: BeaconOrder) {
  return order.expires <= clock() && !!order.coin.sourceTx && !Extension.fromTx(Transaction.fromRaw(order.coin.sourceTx)).getAssetPacket()
}

async function sendRefund(client: Client, descriptor: PoolGameDescriptor, order: BeaconOrder): Promise<Step> {
  const contract = beaconOrderContract(client, descriptor)
  const tx = contract.functions.refund().from(order.coin).to(decode(order.ticket).script, BigInt(order.coin.value))
  return { action: 'refunded', txid: (await tx.send()).txid }
}

export async function refundExpiredBeaconOrder(client: Client, descriptor: PoolGameDescriptor, orderTxid: string): Promise<Step> {
  if (!/^[0-9a-f]{64}$/.test(orderTxid)) throw new Error('Invalid order ID')
  const script = beaconOrderContract(client, descriptor).pkScript
  const coin = await followBeaconRenewals(client, { txid: orderTxid, vout: 0 }, script, [44])
  if (isVtxoSpent(coin)) return { action: 'waiting' }
  const tx = await source(client, coin.txid)
  const ticket = packet(tx, 44), { stakeSats, expires } = decode(ticket)
  if (stakeSats !== coin.value || coin.assets?.length || Extension.fromTx(tx).getAssetPacket()) throw new Error('Invalid refund source')
  if (expires > clock()) return { action: 'waiting' }
  return sendRefund(client, descriptor, { coin: { ...coin, sourceTx: tx.toBytes() }, ticket, expires })
}

export async function executeBeaconStep(client: Client, descriptor: PoolGameDescriptor, relayOptions?: QuicknetFetchOptions): Promise<Step> {
  const vault = createPoolGameVault(client, descriptor)
  const head = await readPoolGamePosition(vault, descriptor, index(client), { includeExpired: true })
  const batch = head?.state.batch
  if (head && batch && timeOfRound(batch.round) <= clock() && !head.coin.isSwept) {
    let signature: string
    try { signature = (await fetchRound(batch.round, relayOptions)).signature }
    catch (error) {
      relayOptions?.signal?.throwIfAborted()
      const expired = await firstRefund(client, descriptor)
      if (expired) return sendRefund(client, descriptor, expired)
      throw error
    }
    const { builder } = buildBeaconSettlement(client, descriptor, head, signature)
    const settled = await builder.send()
    return { action: 'settled', txid: settled.txid, receipts: await receipts(client, descriptor, head, Transaction.fromPSBT(base64.decode(settled.signedArkTx))) }
  }
  let expired: BeaconOrder | undefined
  if (head && !batch && poolGameSnapshot(head).readyForOperations) {
    const plan = await chooseOrders(client, descriptor, Number(head.state.navSats))
    const { selected } = plan
    expired = plan.expired
    if (selected.length) {
      const result = await buildBeaconAdmission(client, descriptor, head, selected, futureRound(clock(), 4)).send()
      return { action: 'admitted', txid: result.txid }
    }
  } else expired = await firstRefund(client, descriptor)
  return expired ? sendRefund(client, descriptor, expired) : { action: 'waiting' }
}
