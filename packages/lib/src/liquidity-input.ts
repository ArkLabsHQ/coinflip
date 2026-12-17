import {
  arkade, asset, buildOffchainTx, Extension, getAllNormalizedVtxos, isVtxoSpent, P2A, Transaction, UnknownPacket, VtxoScript,
  type VirtualCoin, type Wallet,
} from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { traceRenewalChain } from '@arkade-os/spellbook/renewal'
import { assertRefundableFunding, selectFunding } from '@arkade-os/spellbook/funding'
import { BEACON_TICKET_SIZE } from '@arkade-os/spellbook/beacon-order'
import { compareFunding } from './beacon-scheduling'
import { MAX_BEACON_FUNDING_INPUTS, MAX_BATCH, fundedBeaconExposure } from './beacon-market'
import liquidityArtifact from './artifact/beacon_liquidity.json'
import elasticLiquidityArtifact from './artifact/beacon_elastic_liquidity.json'
import partialLiquidityArtifact from './artifact/beacon_elastic_partial_liquidity.json'
import {
  LIQUIDITY_ORDER_PACKET, decodeLiquidityOrder, encodeLiquidityOrder, quoteElasticLiquidityOrder, quoteElasticPartialFill, quoteLiquidityOrder,
  type LiquidityOrder,
} from './liquidity-order'
import {
  assetFields, carryStatePackets, createPoolGameVault, createPoolSourceInspector, poolGamePositionFromSource, poolGameSnapshot, poolInputPolicy,
  readElasticPoolSnapshots, readPoolGamePosition, signPoolWalletStage, submitPoolWalletStage, verifyPoolBootstrap,
  type PoolBootstrapStage, type PoolGameDescriptor, type PoolGameState,
} from './pool-game-vault'
import { assertVaultFundingAllowed, elasticDescriptors, POOL_RESERVE_SATS, validateBeaconVaultPolicy } from './pool-protocol'
import { createOrderSourceReader, createPoolTransactionReader, indexedPoolSpendInputs } from './pool-transactions'
import { checkGroup, sameBytes } from './shared-pool-history'

export { LIQUIDITY_ORDER_PACKET } from './liquidity-order'

const program = arkade.programFromArtifact(liquidityArtifact, { singleOperatorKey: true })
const elasticProgram = arkade.programFromArtifact(elasticLiquidityArtifact, { singleOperatorKey: true })
const partialProgram = arkade.programFromArtifact(partialLiquidityArtifact, { singleOperatorKey: true })
const clock = () => Math.floor(Date.now() / 1000)
type Client = arkade.Arkade
type Point = Pick<VirtualCoin, 'txid' | 'vout'>

export interface FundedLiquidityOrder {
  coin: VirtualCoin & { sourceTx: Uint8Array }
  order: LiquidityOrder
}

export function liquidityOrderContract(client: Client, descriptor: PoolGameDescriptor): arkade.ArkadeContract {
  if (validateBeaconVaultPolicy(descriptor.beacon).atomicLiquidity !== 1) {
    throw new Error('Liquidity orders require an atomic Beacon vault')
  }
  const elastic = descriptor.beacon.elasticDirect === 1
  const control = (elastic ? elasticDescriptors(descriptor)[0] : descriptor).controlAssetId
  const gate = descriptor.beacon.partialFill === 1 ? partialProgram : elastic ? elasticProgram : program
  return new arkade.ArkadeContract(client, gate, {
    operatorKey: client.operatorKey, controlId: assetFields(control), shareId: assetFields(descriptor.shareAssetId),
    recoveryMargin: BigInt(poolInputPolicy(client).recoveryMarginSeconds),
  })
}

function index(client: Client) {
  if (!client.indexer) throw new Error('An indexer is required for liquidity orders')
  return client.indexer
}

const samePoint = (a: Point, b: Point) => a.txid === b.txid && a.vout === b.vout
const payable = (program: Uint8Array) => new Uint8Array([0x51, 0x20, ...program])

function unlocked(coin: VirtualCoin, now: number) {
  return !isVtxoSpent(coin) && !coin.isSwept && !coin.isUnrolled && coin.expiresAtHeight == null &&
    !!coin.expiresAt && coin.expiresAt.getTime() > now
}

function sharesAt(coin: VirtualCoin, descriptor: PoolGameDescriptor): bigint | undefined {
  const holdings = coin.assets ?? []
  if (holdings.length === 0) return 0n
  if (holdings.length === 1 && holdings[0].assetId === descriptor.shareAssetId && holdings[0].amount > 0n) return holdings[0].amount
}

function shareTransfer(descriptor: PoolGameDescriptor, shares: bigint) {
  return asset.Packet.create([asset.AssetGroup.create(asset.AssetId.fromString(descriptor.shareAssetId), null,
    [asset.AssetInput.create(0, shares)], [asset.AssetOutput.create(0, shares)], [])])
}

export async function stageLiquidityOrder(wallet: Wallet, client: Client, descriptor: PoolGameDescriptor,
  kind: LiquidityOrder['kind'], amount: bigint, minimum: bigint, save: (stage: PoolBootstrapStage) => Promise<void>,
  validFor = 120, shareLot?: Point, beforeSend?: () => void, available?: (point: Point) => boolean, pricing?: true | 'partial'): Promise<string> {
  const gate = liquidityOrderContract(client, descriptor)
  if (kind === 'deposit') assertVaultFundingAllowed(descriptor, client.network.name, wallet.network.name)
  if (!Number.isInteger(validFor) || validFor < 3 || validFor > 120) throw new Error('Liquidity order lifetime is out of range')
  if (wallet.network.name !== client.network.name || client.network.name !== descriptor.network) throw new Error('Liquidity order network mismatch')
  const elastic = descriptor.beacon.elasticDirect === 1
  if (pricing !== undefined && (!elastic || kind !== 'withdraw' || pricing !== (descriptor.beacon.partialFill === 1 ? 'partial' : true))) {
    throw new Error('Withdrawal pricing does not match the vault contract')
  }
  const pool = elastic ? elasticDescriptors(descriptor)[0] : descriptor
  const vault = createPoolGameVault(client, pool)
  const [, [position, ...games]] = await Promise.all([
    verifyPoolBootstrap(vault, pool, index(client)),
    pricing === 'partial' ? readElasticPoolSnapshots(client, pool, index(client))
      : readPoolGamePosition(vault, pool, index(client)).then(head => [head && poolGameSnapshot(head)]),
  ])
  if (!position) throw new Error('Liquidity orders require an active vault')
  const expires = clock() + validFor, horizon = (expires + poolInputPolicy(client).minTTL + 60) * 1000
  const carrier = Number(POOL_RESERVE_SATS)
  const coins = (await wallet.getSpendableVtxos({ withRecoverable: false, requireSynced: true, genericallySpendableOnly: true }))
    .filter(coin => (!available || available(coin)) && unlocked(coin, horizon) && Number.isSafeInteger(coin.value) && coin.value >= carrier)
  if (amount <= 0n || minimum <= 0n || (kind === 'deposit' ? amount > 1_000_000n : amount > 1_000_000_000_000n)) {
    throw new Error('Invalid liquidity order amount')
  }
  if (!elastic && kind === 'withdraw' && minimum > 1_000_000n) throw new RangeError('Invalid liquidity order minimum')
  if (pricing === true && amount >= BigInt(position.supply)) throw new Error('A cash-only exit must leave shares outstanding')
  const member = kind === 'withdraw' ? coins.find(coin =>
    (!shareLot || samePoint(coin, shareLot)) && (sharesAt(coin, descriptor) ?? 0n) >= amount) : undefined
  const funding = kind === 'deposit' ? selectFunding(coins.filter(coin => !coin.assets?.length), Number(amount) + carrier,
    { maxInputs: MAX_BEACON_FUNDING_INPUTS, minChange: 0 }) :
    member ? [member] : []
  if (!funding.length) throw new Error(kind === 'deposit' ? 'Fresh wallet funds must cover the deposit and its 330-sat carrier' :
    'The withdrawal needs a fresh wallet share coin with enough shares')
  const script = VtxoScript.decode(funding[0].tapTree).pkScript
  if (script.length !== 34 || script[0] !== 0x51 || script[1] !== 0x20 || hex.encode(script) !== funding[0].script ||
      funding[0].script === hex.encode(gate.pkScript) ||
      funding[0].script === hex.encode(vault.pkScript)) throw new Error('Invalid liquidity order payout')
  const order: LiquidityOrder = { kind, ...(pricing === true && { cashOnly: true }), ...(pricing === 'partial' && { partialFill: true }),
    payout: script.slice(2), amount, minimum, expires,
    nonce: crypto.getRandomValues(new Uint8Array(16)) }
  const ticket = encodeLiquidityOrder(order)
  if (expires <= clock()) throw new Error('Liquidity order expired during preparation')
  const held = member ? sharesAt(member, descriptor)! : 0n
  const total = funding.reduce((value, coin) => value + BigInt(coin.value), 0n)
  const surplus = member ? 0n : total - amount - POOL_RESERVE_SATS
  const change = surplus >= POOL_RESERVE_SATS ? surplus : 0n
  const value = total - change
  if (elastic) {
    const bank = { ...position, supply: BigInt(position.supply), navSats: BigInt(position.navSats) }
    if (bank.activeCount === 0) quoteElasticLiquidityOrder(descriptor.beacon, bank, order, { value, shares: held })
    else if (order.partialFill) {
      if (!bank.readyForOperations) throw new Error('Partial redemption requires a fresh treasury')
      const slots = games.map(game => {
        if (!game?.readyForOperations) throw new Error('Partial redemption requires four fresh game heads')
        return { navSats: BigInt(game.navSats) }
      })
      quoteElasticPartialFill(descriptor.beacon, bank, slots, order, { value, shares: held })
    }
  }
  const packets = [...(held ? [shareTransfer(descriptor, held)] : []), new UnknownPacket(LIQUIDITY_ORDER_PACKET, ticket)]
  const outputs = [{ script: gate.pkScript, amount: value }, ...(change ? [{ script, amount: change }] : []), Extension.create(packets).txOut()]
  const inputs = funding.map(({ txid, vout, forfeitTapLeafScript, tapTree, value }) =>
    ({ txid, vout, tapLeafScript: forfeitTapLeafScript, tapTree, value }))
  const lock = wallet.reserveVtxos(funding.map(({ txid, vout }) => ({ txid, vout })))
  try {
    const built = buildOffchainTx(inputs, outputs, client.checkpoint)
    assertRefundableFunding(Extension.fromTx(built.arkTx).getAssetPacket(), 0,
      held ? { assetId: descriptor.shareAssetId, amount: held } : undefined)
    const stage = await signPoolWalletStage(wallet, built)
    await save(stage)
    return (await submitPoolWalletStage(wallet, stage, save, beforeSend)).arkTxid
  } finally { lock.release() }
}

function fromSource(coin: VirtualCoin, tx: Transaction | undefined, script: string, descriptor: PoolGameDescriptor): FundedLiquidityOrder | undefined {
  if (!tx || tx.id !== coin.txid || coin.script !== script || !Number.isSafeInteger(coin.value) || BigInt(coin.value) < POOL_RESERVE_SATS) return
  const held = sharesAt(coin, descriptor)
  if (held === undefined) return
  try {
    const output = tx.getOutput(coin.vout), extension = Extension.fromTx(tx)
    if (output.amount !== BigInt(coin.value) || !output.script || hex.encode(output.script) !== script) return
    const outputs = extension.getAssetPacket()?.groups.flatMap(group => group.outputs.filter(entry => entry.vout === coin.vout)
      .map(entry => ({ assetId: group.assetId?.toString(), amount: entry.amount }))) ?? []
    if (held === 0n ? outputs.length !== 0 : outputs.length !== 1 || outputs[0].assetId !== descriptor.shareAssetId || outputs[0].amount !== held) return
    const packet = extension.getPacketByType(LIQUIDITY_ORDER_PACKET)?.serialize()
    if (!packet) return
    const order = decodeLiquidityOrder(packet)
    if ((order.partialFill && descriptor.beacon.partialFill !== 1) || (order.cashOnly && descriptor.beacon.partialFill === 1)) return
    if (descriptor.beacon.elasticDirect !== 1 && (order.cashOnly || (order.kind === 'withdraw' && order.minimum > 1_000_000n))) return
    return { coin: { ...coin, sourceTx: tx.toBytes() }, order }
  } catch { return }
}

export function requireFundedLiquidityOrder(client: Client, descriptor: PoolGameDescriptor, funded: FundedLiquidityOrder) {
  const { coin, order } = funded
  const contract = liquidityOrderContract(client, descriptor)
  const indexed = fromSource(coin, Transaction.fromRaw(coin.sourceTx), hex.encode(contract.pkScript), descriptor)
  if (!indexed || hex.encode(encodeLiquidityOrder(indexed.order)) !== hex.encode(encodeLiquidityOrder(order))) {
    throw new Error('Liquidity input differs from its terms')
  }
  return { contract, script: payable(indexed.order.payout), held: sharesAt(coin, descriptor)! }
}

export async function readLiquidityOrder(client: Client, descriptor: PoolGameDescriptor, orderTxid: string): Promise<FundedLiquidityOrder | undefined> {
  const latest = await traceLiquidityOrder(client, descriptor, orderTxid)
  if (latest && !latest.coin.arkTxId) return latest
}

async function traceLiquidityOrder(client: Client, descriptor: PoolGameDescriptor, orderTxid: string): Promise<FundedLiquidityOrder | undefined> {
  if (orderTxid.length !== 64 || !/^[a-f0-9]+$/.test(orderTxid)) throw new Error('Invalid liquidity order ID')
  const point = { txid: orderTxid, vout: 0 }, indexer = index(client)
  const script = hex.encode(liquidityOrderContract(client, descriptor).pkScript)
  const first = (await indexer.getVtxos({ outpoints: [point], spendableOnly: false })).vtxos.find(coin => samePoint(coin, point))
  if (!first || first.script !== script) return
  const read = createPoolTransactionReader(indexer)
  const original = fromSource(first, await read(first.txid), script, descriptor)
  if (!original) return
  if (!first.settledBy || first.arkTxId) return original
  const history = await getAllNormalizedVtxos(indexer, [script], { spendableOnly: false })
  const commitment = hex.encode(encodeLiquidityOrder(original.order))
  let successor: FundedLiquidityOrder | undefined
  const latest = await traceRenewalChain(first, history, async coin => {
    const candidate = fromSource(coin, await read(coin.txid), script, descriptor)
    if (!candidate || hex.encode(encodeLiquidityOrder(candidate.order)) !== commitment) return false
    successor = candidate
    return true
  })
  if (latest && successor && samePoint(latest, successor.coin)) return successor
}

function isControl(coin: VirtualCoin, id: string) {
  return coin.assets?.length === 1 && coin.assets[0].assetId === id && coin.assets[0].amount === 1n
}

export function verifyCarry(ext: Extension, tx: Transaction, vaults: readonly arkade.ArkadeContract[],
  inputs: readonly VirtualCoin[], supply: bigint, activeCount: number, games: readonly PoolGameState[]) {
  const entries = ext.getEmulatorPacket()?.entries
  if (tx.inputsLength !== 6 || tx.outputsLength !== 8 || vaults.length !== 6 || inputs.length !== 6 ||
      entries?.length !== 6 || ext.getPacketByType(36) || ext.getPacketByType(37) ||
      tx.getOutput(6).amount !== 0n || !Extension.isExtension(tx.getOutput(6).script!) ||
      tx.getOutput(7).amount !== 0n || !sameBytes(tx.getOutput(7).script, P2A.script)) {
    throw new Error('Invalid game carry extension')
  }
  for (const packet of carryStatePackets(supply, activeCount, games)) {
    if (!sameBytes(ext.getPacketByType(packet.type())?.serialize(), packet.serialize())) {
      throw new Error('Game carry changed the committed state')
    }
  }
  for (const [vin, vault] of vaults.entries()) {
    const leaf = vin === 0 ? vault.unlock.liquidity() : vin === 1 ? vault.unlock.fill() : vault.unlock.carry()
    const matches = entries.filter(entry => entry.vin === vin)
    if (matches.length !== 1 || !sameBytes(matches[0].script, leaf.fn.arkadeScript)) {
      throw new Error('Partial fill used an unexpected contract action')
    }
    if (vin >= 2 && (tx.getOutput(vin).amount !== BigInt(inputs[vin].value) ||
        !sameBytes(tx.getOutput(vin).script, vault.pkScript))) throw new Error('Game carry changed the vault output')
  }
}

/** A missing order is not a receipt. Follow its renewal chain and prove the indexed spend paid its exact owner. */
export async function recoverLiquidityOutcome(client: Client, descriptor: PoolGameDescriptor, orderTxid: string) {
  const funded = await traceLiquidityOrder(client, descriptor, orderTxid)
  if (!funded?.coin.arkTxId || !funded.coin.spentBy) return
  const { coin, order } = funded
  const indexer = index(client), read = createPoolTransactionReader(indexer)
  const tx = await read(funded.coin.arkTxId)
  if (!tx) return
  const elastic = descriptor.beacon.elasticDirect === 1
  const refunded = tx.inputsLength === 1
  const orderIndex = refunded ? 0 : elastic ? 1 : tx.inputsLength - 1
  if (tx.inputsLength < 1 || tx.inputsLength > MAX_BATCH + 2 ||
      (!refunded && elastic && ![2, 6].includes(tx.inputsLength)) ||
      hex.encode(tx.getInput(orderIndex).txid!) !== coin.spentBy) throw new Error('Invalid liquidity spend')
  const fetched = await Promise.all(Array.from({ length: tx.inputsLength }, (_, i) => read(hex.encode(tx.getInput(i).txid!))))
  const checkpoints = fetched.filter((cp): cp is Transaction => !!cp)
  if (checkpoints.length !== tx.inputsLength) return
  const inputs = await indexedPoolSpendInputs(indexer, { arkTx: tx, checkpoints })
  if (!inputs) return
  if (!samePoint(inputs[orderIndex], coin)) throw new Error('Wrong liquidity checkpoint')
  const vout = refunded ? 0 : 1, point = { txid: tx.id, vout }
  let memberSats = BigInt(coin.value), memberShares = sharesAt(coin, descriptor)!
  let burnShares: bigint | undefined
  const controls: (Point & { assetId: string })[] = []
  if (elastic && !refunded) {
    const [bank, ...games] = elasticDescriptors(descriptor)
    const contract = createPoolGameVault(client, bank)
    const [sources] = await Promise.all([
      Promise.all(inputs.map((input, i) => i === 1 ? undefined : read(input.txid))),
      verifyPoolBootstrap(contract, bank, indexer),
    ])
    const vaults = [contract, liquidityOrderContract(client, bank)]
    const states: PoolGameState[] = []
    for (const [vin, input] of inputs.entries()) {
      if (vin === 1) continue
      const source = sources[vin]
      if (!source) return
      const lane = vin === 0 ? bank : games[vin - 2]
      const vault = vin === 0 ? contract : createPoolGameVault(client, lane)
      if (!isControl(input, lane.controlAssetId) || input.script !== hex.encode(vault.pkScript)) {
        throw new Error('Incorrect indexed vault control')
      }
      vaults[vin] = vault
      states.push(createPoolSourceInspector(vault, lane)(source, input).state)
    }
    const [before, ...slots] = states
    const carry = order.partialFill && before.activeCount !== 0
    const member = { value: memberSats, shares: memberShares }
    const quote = carry ? quoteElasticPartialFill(bank.beacon, before, slots, order, member)
      : quoteElasticLiquidityOrder(bank.beacon, before, order, member)
    const retired = quote.nextSupply === 0n
    const ext = Extension.fromTx(tx), groups = ext.getAssetPacket()?.groups
    if (tx.outputsLength !== (carry ? 8 : 4) || tx.inputsLength !== (retired || carry ? 6 : 2) ||
        groups?.length !== tx.inputsLength || ext.getPacketByType(LIQUIDITY_ORDER_PACKET) ||
        (!carry && ext.getPacketByType(47))) throw new Error('Invalid elastic liquidity spend')
    const verifyGroup = (assetId: string, slot: number, input: bigint, output: bigint) => {
      checkGroup(groups.find(g => g.assetId?.toString() === assetId), slot, input, slot, output)
      if (carry && slot !== 1) controls.push({ txid: tx.id, vout: slot, assetId })
    }
    verifyGroup(bank.controlAssetId, 0, 1n, retired ? 0n : 1n)
    verifyGroup(bank.shareAssetId, 1, memberShares, quote.memberShares)
    if (carry || retired) games.forEach((game, i) => verifyGroup(game.controlAssetId, i + 2, 1n, retired ? 0n : 1n))
    if (retired) {
      const reserve = tx.getOutput(0)
      if (reserve.amount !== 5n * POOL_RESERVE_SATS || !reserve.script || hex.encode(reserve.script) !== bank.operatorPayoutPkScript ||
          [32, 33, 34, 35, 36, 37].some(type => ext.getPacketByType(type))) throw new Error('Incorrect treasury retirement')
      if (slots.some(slot => slot.phase !== 'idle' || slot.navSats !== 0n)) throw new Error('Retirement consumed an active game')
    } else {
      if (carry) verifyCarry(ext, tx, vaults, inputs, quote.nextSupply, before.activeCount!, slots)
      const after = poolGamePositionFromSource(contract, bank, { txid: tx.id, vout: 0 }, tx).state
      if (after.phase !== 'idle' || after.supply !== quote.nextSupply || after.navSats !== quote.nextNavSats ||
          after.activeCount !== before.activeCount) throw new Error('Incorrect treasury liquidity accounting')
    }
    if (order.partialFill) burnShares = memberShares - quote.memberShares
    memberSats = quote.memberSats
    memberShares = quote.memberShares
  } else if (!refunded) {
    const vault = createPoolGameVault(client, descriptor)
    const [prior] = await Promise.all([read(inputs[0].txid), verifyPoolBootstrap(vault, descriptor, indexer)])
    if (!prior) return
    const before = poolGamePositionFromSource(vault, descriptor, inputs[0], prior, inputs[0])
    const after = poolGamePositionFromSource(vault, descriptor, { txid: tx.id, vout: 0 }, tx)
    const quote = quoteLiquidityOrder(descriptor.beacon, before.state, order, { value: memberSats, shares: memberShares })
    const wagers = inputs.length - 2
    if (before.state.phase !== 'idle' || tx.outputsLength !== 4 || after.state.navSats !== quote.nextNavSats ||
        after.state.supply !== quote.nextSupply || (wagers === 0 ? after.state.phase !== 'idle' :
          after.state.batch?.ticketsHex.length !== wagers * BEACON_TICKET_SIZE * 2)) throw new Error('Incorrect liquidity accounting')
    if (wagers) fundedBeaconExposure(descriptor, poolGameSnapshot(after))
    memberSats = quote.memberSats
    memberShares = quote.memberShares
  }
  const payout = tx.getOutput(vout), script = hex.encode(payable(order.payout))
  const transfers = Extension.fromTx(tx).getAssetPacket()?.groups.flatMap(group => group.outputs.filter(entry => entry.vout === vout)
    .map(entry => ({ assetId: group.assetId?.toString(), amount: entry.amount }))) ?? []
  if (payout.amount !== memberSats || !payout.script || hex.encode(payout.script) !== script || (memberShares === 0n ?
    transfers.length !== 0 : transfers.length !== 1 || transfers[0].assetId !== descriptor.shareAssetId ||
      transfers[0].amount !== memberShares)) throw new Error('Incorrect liquidity payment')
  const outpoints = [point, ...controls.map(({ txid, vout }) => ({ txid, vout }))]
  const coins = (await indexer.getVtxos({ outpoints, spendableOnly: false })).vtxos
  for (const control of controls) {
    const matches = coins.filter(c => samePoint(c, control)), expected = tx.getOutput(control.vout)
    if (matches.length !== 1 || !isControl(matches[0], control.assetId) ||
        matches[0].script !== hex.encode(expected.script!) || BigInt(matches[0].value) !== expected.amount) return
  }
  const indexed = coins.filter(c => samePoint(c, point))
  if (indexed.length !== 1 || indexed[0].script !== script || BigInt(indexed[0].value) !== memberSats ||
      sharesAt(indexed[0], descriptor) !== memberShares) return
  return { txid: tx.id, refunded, order, memberSats, memberShares, ...(burnShares !== undefined && { burnShares }) }
}

export async function discoverLiquidityOrders(client: Client, descriptor: PoolGameDescriptor): Promise<FundedLiquidityOrder[]> {
  const script = hex.encode(liquidityOrderContract(client, descriptor).pkScript), indexer = index(client)
  const now = Date.now()
  const coins = (await getAllNormalizedVtxos(indexer, [script], { spendableOnly: true }))
    .filter(coin => coin.script === script && /^[a-f0-9]{64}$/.test(coin.txid) && unlocked(coin, now) && sharesAt(coin, descriptor) !== undefined)
    .sort(compareFunding)
  const read = createOrderSourceReader(indexer, `liquidity:${script}`)
  const orders = await Promise.all(coins.map(async coin => fromSource(coin, await read(coin.txid), script, descriptor)))
  return orders.filter((order): order is FundedLiquidityOrder => order !== undefined)
}

export function buildLiquidityRefund(client: Client, descriptor: PoolGameDescriptor, { coin }: FundedLiquidityOrder): arkade.ArkadeTransactionBuilder {
  const gate = liquidityOrderContract(client, descriptor)
  const funded = fromSource(coin, Transaction.fromRaw(coin.sourceTx), hex.encode(gate.pkScript), descriptor)
  if (!funded) throw new Error('Liquidity refund differs from its indexed funding')
  const tx = gate.functions.refund().from(coin).to(payable(funded.order.payout), BigInt(coin.value))
  const shares = sharesAt(coin, descriptor)
  if (shares) tx.withPacket(shareTransfer(descriptor, shares))
  return tx
}

export async function refundLiquidityOrder(client: Client, descriptor: PoolGameDescriptor, order: string | FundedLiquidityOrder,
  signal?: AbortSignal, beforeSend?: () => void): Promise<string | undefined> {
  signal?.throwIfAborted()
  const funded = typeof order === 'string' ? await readLiquidityOrder(client, descriptor, order) : order
  if (!funded || !unlocked(funded.coin, Date.now()) || funded.order.expires > clock()) return
  const tx = buildLiquidityRefund(client, descriptor, funded)
  signal?.throwIfAborted()
  beforeSend?.()
  return (await tx.send()).txid
}
