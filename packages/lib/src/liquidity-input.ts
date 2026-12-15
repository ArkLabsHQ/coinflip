import {
  arkade, asset, buildOffchainTx, Extension, getAllNormalizedVtxos, isVtxoSpent, Transaction, UnknownPacket, VtxoScript,
  type VirtualCoin, type Wallet,
} from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { traceRenewalChain } from '@arkade-os/spellbook/renewal'
import { selectFunding } from '@arkade-os/spellbook/funding'
import { BEACON_TICKET_SIZE } from '@arkade-os/spellbook/beacon-order'
import { compareFunding } from './beacon-scheduling'
import { MAX_BEACON_FUNDING_INPUTS, MAX_BATCH, fundedBeaconExposure } from './beacon-market'
import liquidityArtifact from './artifact/beacon_liquidity.json'
import pairedLiquidityArtifact from './artifact/beacon_paired_liquidity.json'
import elasticLiquidityArtifact from './artifact/beacon_elastic_liquidity.json'
import {
  LIQUIDITY_ORDER_PACKET, decodeLiquidityOrder, encodeLiquidityOrder, quoteElasticLiquidityOrder, quoteLiquidityOrder,
  quotePairedLiquidityOrder, type LiquidityOrder,
} from './liquidity-order'
import {
  assetFields, createPoolGameVault, poolGamePositionFromSource, poolGameSnapshot, poolInputPolicy, readPoolGamePosition, signPoolWalletStage, submitPoolWalletStage, verifyPoolBootstrap,
  type PoolBootstrapStage, type PoolGameDescriptor,
} from './pool-game-vault'
import { assertVaultFundingAllowed, elasticDescriptors, pairedDescriptors, POOL_RESERVE_SATS } from './pool-protocol'
import { createOrderSourceReader, createPoolTransactionReader, indexedPoolSpendInputs } from './pool-transactions'

export { LIQUIDITY_ORDER_PACKET } from './liquidity-order'

const program = arkade.programFromArtifact(liquidityArtifact, { singleOperatorKey: true })
const pairedProgram = arkade.programFromArtifact(pairedLiquidityArtifact, { singleOperatorKey: true })
const elasticProgram = arkade.programFromArtifact(elasticLiquidityArtifact, { singleOperatorKey: true })
const clock = () => Math.floor(Date.now() / 1000)
type Client = arkade.Arkade
type Point = Pick<VirtualCoin, 'txid' | 'vout'>

export interface FundedLiquidityOrder {
  coin: VirtualCoin & { sourceTx: Uint8Array }
  order: LiquidityOrder
}

export function liquidityOrderContract(client: Client, descriptor: PoolGameDescriptor): arkade.ArkadeContract {
  if (descriptor.beacon?.games !== 2 || descriptor.beacon.admissionProof !== 1 || descriptor.beacon.atomicLiquidity !== 1) {
    throw new Error('Liquidity orders require an atomic Beacon vault')
  }
  const paired = descriptor.beacon.pairedDirect === 1
  const elastic = descriptor.beacon.elasticDirect === 1
  const control = (elastic ? elasticDescriptors(descriptor)[0] : paired ? pairedDescriptors(descriptor)[0] : descriptor).controlAssetId
  return new arkade.ArkadeContract(client, elastic ? elasticProgram : paired ? pairedProgram : program, {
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
  validFor = 120, shareLot?: Point, beforeSend?: () => void, available?: (point: Point) => boolean, cashOnly?: true): Promise<string> {
  const gate = liquidityOrderContract(client, descriptor)
  if (kind === 'deposit') assertVaultFundingAllowed(descriptor, client.network.name, wallet.network.name)
  if (!Number.isInteger(validFor) || validFor < 3 || validFor > 120) throw new Error('Liquidity order lifetime is out of range')
  if (wallet.network.name !== client.network.name || client.network.name !== descriptor.network) throw new Error('Liquidity order network mismatch')
  const paired = descriptor.beacon.pairedDirect === 1
  const elastic = descriptor.beacon.elasticDirect === 1
  if (cashOnly !== undefined && (!elastic || kind !== 'withdraw' || cashOnly !== true)) {
    throw new Error('Cash-only exits require an elastic pool withdrawal')
  }
  // Only the treasury has authoritative supply. A stalled game must not gate a cash exit.
  const descriptors = elastic ? [elasticDescriptors(descriptor)[0]] : paired ? pairedDescriptors(descriptor) : [descriptor]
  const vaults = descriptors.map(lane => createPoolGameVault(client, lane))
  const [, ...positions] = await Promise.all([
    verifyPoolBootstrap(vaults[0], descriptors[0], index(client)),
    ...vaults.map((vault, i) => readPoolGamePosition(vault, descriptors[i], index(client))),
  ])
  if (positions.some(position => !position)) throw new Error('Liquidity orders require an active vault')
  if (paired && !elastic && positions[0]!.state.supply !== positions[1]!.state.supply) {
    throw new Error('Wait for both vaults to index the same share supply')
  }
  const expires = clock() + validFor, horizon = (expires + poolInputPolicy(client).minTTL + 60) * 1000
  const carrier = Number(POOL_RESERVE_SATS)
  const coins = (await wallet.getSpendableVtxos({ withRecoverable: false, requireSynced: true, genericallySpendableOnly: true }))
    .filter(coin => (!available || available(coin)) && unlocked(coin, horizon) && Number.isSafeInteger(coin.value) && coin.value >= carrier)
  if (amount <= 0n || minimum <= 0n || (kind === 'deposit' ? amount > 1_000_000n : amount > 1_000_000_000_000n)) {
    throw new Error('Invalid liquidity order amount')
  }
  if (!elastic && kind === 'withdraw' && minimum > (paired ? 2_000_000n : 1_000_000n)) throw new RangeError('Invalid liquidity order minimum')
  if (cashOnly && amount >= positions[0]!.state.supply) throw new Error('A cash-only exit must leave shares outstanding')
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
      vaults.some(vault => funding[0].script === hex.encode(vault.pkScript))) throw new Error('Invalid liquidity order payout')
  const order: LiquidityOrder = { kind, ...(cashOnly && { cashOnly }), payout: script.slice(2), amount, minimum, expires,
    nonce: crypto.getRandomValues(new Uint8Array(16)) }
  const ticket = encodeLiquidityOrder(order)
  if (expires <= clock()) throw new Error('Liquidity order expired during preparation')
  const held = member ? sharesAt(member, descriptor)! : 0n
  const total = funding.reduce((value, coin) => value + BigInt(coin.value), 0n)
  const surplus = member ? 0n : total - amount - POOL_RESERVE_SATS
  const change = surplus >= POOL_RESERVE_SATS ? surplus : 0n
  const value = total - change
  if (elastic) {
    const bank = positions[0]!.state
    // The keeper can return idle capital before filling the signed minimum.
    if (bank.activeCount === 0) quoteElasticLiquidityOrder(descriptor.beacon, bank, order, { value, shares: held })
  } else if (paired && positions.every(position => position!.state.phase === 'idle')) {
    quotePairedLiquidityOrder(descriptor.beacon, [positions[0]!.state, positions[1]!.state], order, { value, shares: held })
  }
  const packets = [...(held ? [shareTransfer(descriptor, held)] : []), new UnknownPacket(LIQUIDITY_ORDER_PACKET, ticket)]
  const outputs = [{ script: gate.pkScript, amount: value }, ...(change ? [{ script, amount: change }] : []), Extension.create(packets).txOut()]
  const inputs = funding.map(({ txid, vout, forfeitTapLeafScript, tapTree, value }) =>
    ({ txid, vout, tapLeafScript: forfeitTapLeafScript, tapTree, value }))
  const lock = wallet.reserveVtxos(funding.map(({ txid, vout }) => ({ txid, vout })))
  try {
    const stage = await signPoolWalletStage(wallet, buildOffchainTx(inputs, outputs, client.checkpoint))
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
    if (descriptor.beacon.elasticDirect !== 1 && (order.cashOnly || (order.kind === 'withdraw' && order.minimum > 2_000_000n))) return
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

/** A missing order is not a receipt. Follow its renewal chain and prove the indexed spend paid its exact owner. */
export async function recoverLiquidityOutcome(client: Client, descriptor: PoolGameDescriptor, orderTxid: string) {
  const funded = await traceLiquidityOrder(client, descriptor, orderTxid)
  if (!funded?.coin.arkTxId || !funded.coin.spentBy) return
  const { coin, order } = funded
  const indexer = index(client), read = createPoolTransactionReader(indexer)
  const tx = await read(funded.coin.arkTxId)
  if (!tx) return
  const elastic = descriptor.beacon.elasticDirect === 1
  const paired = descriptor.beacon.pairedDirect === 1, refunded = tx.inputsLength === 1
  const orderIndex = refunded ? 0 : paired ? 1 : tx.inputsLength - 1
  if (tx.inputsLength < 1 || tx.inputsLength > MAX_BATCH + 2 ||
      (!refunded && (elastic ? ![2, 6].includes(tx.inputsLength) : paired && tx.inputsLength !== 3)) ||
      hex.encode(tx.getInput(orderIndex).txid!) !== coin.spentBy) throw new Error('Invalid liquidity spend')
  const fetched = await Promise.all(Array.from({ length: tx.inputsLength }, (_, i) => read(hex.encode(tx.getInput(i).txid!))))
  const checkpoints = fetched.filter((cp): cp is Transaction => !!cp)
  if (checkpoints.length !== tx.inputsLength) return
  const inputs = await indexedPoolSpendInputs(indexer, { arkTx: tx, checkpoints })
  if (!inputs) return
  if (!samePoint(inputs[orderIndex], coin)) throw new Error('Wrong liquidity checkpoint')
  const vout = refunded ? 0 : 1, point = { txid: tx.id, vout }
  let memberSats = BigInt(coin.value), memberShares = sharesAt(coin, descriptor)!
  const secondPoint = { txid: tx.id, vout: 2 }
  let secondaryOutput: ReturnType<Transaction['getOutput']> | undefined
  if (elastic && !refunded) {
    const [bank, ...games] = elasticDescriptors(descriptor)
    const contract = createPoolGameVault(client, bank)
    const [source] = await Promise.all([read(inputs[0].txid), verifyPoolBootstrap(contract, bank, indexer)])
    if (!source) return
    const before = poolGamePositionFromSource(contract, bank, inputs[0], source, inputs[0]).state
    const quote = quoteElasticLiquidityOrder(bank.beacon, before, order, { value: memberSats, shares: memberShares })
    const retired = quote.nextSupply === 0n
    const ext = Extension.fromTx(tx), groups = ext.getAssetPacket()?.groups
    if (tx.outputsLength !== 4 || tx.inputsLength !== (retired ? 6 : 2) || groups?.length !== tx.inputsLength ||
        ext.getPacketByType(LIQUIDITY_ORDER_PACKET)) throw new Error('Invalid elastic liquidity spend')
    const verifyGroup = (assetId: string, slot: number, input: bigint, output: bigint) => {
      const group = groups.find(g => g.assetId?.toString() === assetId)
      if (!group || group.controlAsset || group.inputs.length !== Number(input > 0n) ||
          (input && (group.inputs[0].input.type !== asset.AssetInputType.Local ||
            group.inputs[0].vin !== slot || group.inputs[0].amount !== input)) ||
          group.outputs.length !== Number(output > 0n) ||
          (output && (group.outputs[0].vout !== slot || group.outputs[0].amount !== output))) {
        throw new Error('Incorrect elastic asset accounting')
      }
    }
    verifyGroup(bank.controlAssetId, 0, 1n, retired ? 0n : 1n)
    verifyGroup(bank.shareAssetId, 1, memberShares, quote.memberShares)
    if (retired) {
      const reserve = tx.getOutput(0)
      if (reserve.amount !== 5n * POOL_RESERVE_SATS || !reserve.script || hex.encode(reserve.script) !== bank.operatorPayoutPkScript ||
          [32, 33, 34, 35, 36, 37].some(type => ext.getPacketByType(type))) throw new Error('Incorrect treasury retirement')
      const sources = await Promise.all(inputs.slice(2).map(input => read(input.txid)))
      for (const [i, game] of games.entries()) {
        const prior = sources[i], coin = inputs[i + 2]
        if (!prior) return
        const parked = poolGamePositionFromSource(createPoolGameVault(client, game), game, coin, prior, coin)
        if (parked.state.phase !== 'idle' || parked.state.navSats !== 0n) throw new Error('Retirement consumed an active game')
        verifyGroup(game.controlAssetId, i + 2, 1n, 0n)
      }
    } else {
      const after = poolGamePositionFromSource(contract, bank, { txid: tx.id, vout: 0 }, tx).state
      if (after.phase !== 'idle' || after.supply !== quote.nextSupply || after.navSats !== quote.nextNavSats ||
          after.activeCount !== before.activeCount) throw new Error('Incorrect treasury liquidity accounting')
    }
    memberSats = quote.memberSats
    memberShares = quote.memberShares
  } else if (paired && !refunded) {
    const [primary, secondary] = pairedDescriptors(descriptor)
    const first = createPoolGameVault(client, primary), second = createPoolGameVault(client, secondary)
    const [firstSource, secondSource] = await Promise.all([
      read(inputs[0].txid), read(inputs[2].txid), verifyPoolBootstrap(first, primary, indexer),
    ])
    if (!firstSource || !secondSource) return
    const prior0 = poolGamePositionFromSource(first, primary, inputs[0], firstSource, inputs[0])
    const prior2 = poolGamePositionFromSource(second, secondary, inputs[2], secondSource, inputs[2])
    const quote = quotePairedLiquidityOrder(descriptor.beacon, [prior0.state, prior2.state], order, { value: memberSats, shares: memberShares })
    if (quote.nextSupply === 0n) {
      const reserve = tx.getOutput(0), ext = Extension.fromTx(tx), groups = ext.getAssetPacket()?.groups
      if (tx.outputsLength !== 4 || reserve.amount !== 2n * POOL_RESERVE_SATS ||
          !reserve.script || hex.encode(reserve.script) !== descriptor.operatorPayoutPkScript ||
          ext.getPacketByType(32) || ext.getPacketByType(35) || groups?.length !== 3 ||
          ![[primary.controlAssetId, 0, 1n], [descriptor.shareAssetId, 1, memberShares], [secondary.controlAssetId, 2, 1n]]
            .every(([id, vin, amount]) => {
              const burn = groups.find(group => group.assetId?.toString() === id)
              return burn && !burn.controlAsset && burn.inputs.length === 1 && burn.inputs[0].vin === vin &&
                burn.inputs[0].amount === amount && burn.outputs.length === 0
            })) throw new Error('Incorrect paired retirement accounting')
    } else {
      if (tx.outputsLength !== 5) throw new Error('Incorrect paired liquidity output count')
      const after0 = poolGamePositionFromSource(first, primary, { txid: tx.id, vout: 0 }, tx)
      const after2 = poolGamePositionFromSource(second, secondary, secondPoint, tx)
      if (after0.state.phase !== 'idle' || after2.state.phase !== 'idle' ||
          after0.state.supply !== quote.nextSupply || after2.state.supply !== quote.nextSupply ||
          after0.state.navSats !== quote.primaryNav || after2.state.navSats !== quote.secondaryNav) {
        throw new Error('Incorrect paired liquidity accounting')
      }
      secondaryOutput = tx.getOutput(2)
    }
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
  const coins = (await indexer.getVtxos({ outpoints: secondaryOutput ? [point, secondPoint] : [point], spendableOnly: false })).vtxos
  if (secondaryOutput) {
    const second = coins.filter(c => samePoint(c, secondPoint))
    if (second.length !== 1 || BigInt(second[0].value) !== secondaryOutput.amount ||
        !secondaryOutput.script || second[0].script !== hex.encode(secondaryOutput.script)) return
  }
  const indexed = coins.filter(c => samePoint(c, point))
  if (indexed.length !== 1 || indexed[0].script !== script || BigInt(indexed[0].value) !== memberSats ||
      sharesAt(indexed[0], descriptor) !== memberShares) return
  return { txid: tx.id, refunded, order, memberSats, memberShares }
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
