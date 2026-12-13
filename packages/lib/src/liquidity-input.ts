import {
  arkade, asset, buildOffchainTx, Extension, getAllNormalizedVtxos, isVtxoSpent, Transaction, UnknownPacket, VtxoScript,
  type VirtualCoin, type Wallet,
} from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { traceRenewalChain } from '@arkade-os/spellbook/renewal'
import { selectFunding } from '@arkade-os/spellbook/funding'
import { MAX_BEACON_FUNDING_INPUTS } from './beacon-market'
import liquidityArtifact from './artifact/beacon_liquidity.json'
import { LIQUIDITY_ORDER_PACKET, decodeLiquidityOrder, encodeLiquidityOrder, type LiquidityOrder } from './liquidity-order'
import {
  assetFields, createPoolGameVault, poolInputPolicy, readPoolGamePosition, signPoolWalletStage, submitPoolWalletStage, verifyPoolBootstrap,
  type PoolBootstrapStage, type PoolGameDescriptor,
} from './pool-game-vault'
import { assertVaultFundingAllowed, POOL_RESERVE_SATS } from './pool-protocol'
import { createPoolTransactionReader } from './pool-transactions'

export { LIQUIDITY_ORDER_PACKET } from './liquidity-order'

const program = arkade.programFromArtifact(liquidityArtifact, { singleOperatorKey: true })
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
  return new arkade.ArkadeContract(client, program, {
    operatorKey: client.operatorKey, controlId: assetFields(descriptor.controlAssetId), shareId: assetFields(descriptor.shareAssetId),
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
  validFor = 120, shareLot?: Point): Promise<string> {
  const gate = liquidityOrderContract(client, descriptor)
  if (kind === 'deposit') assertVaultFundingAllowed(descriptor, client.network.name, wallet.network.name)
  if (!Number.isInteger(validFor) || validFor < 3 || validFor > 120) throw new Error('Liquidity order lifetime is out of range')
  if (wallet.network.name !== client.network.name || client.network.name !== descriptor.network) throw new Error('Liquidity order network mismatch')
  const vault = createPoolGameVault(client, descriptor)
  const [, position] = await Promise.all([
    verifyPoolBootstrap(vault, descriptor, index(client)),
    readPoolGamePosition(vault, descriptor, index(client)),
  ])
  if (!position) throw new Error('Liquidity orders require an active vault')
  const expires = clock() + validFor, horizon = (expires + poolInputPolicy(client).minTTL + 60) * 1000
  const carrier = Number(POOL_RESERVE_SATS)
  const coins = (await wallet.getSpendableVtxos({ withRecoverable: false, requireSynced: true, genericallySpendableOnly: true }))
    .filter(coin => unlocked(coin, horizon) && Number.isSafeInteger(coin.value) && coin.value >= carrier)
  if (amount <= 0n || minimum <= 0n || (kind === 'deposit' ? amount > 1_000_000n : amount > 1_000_000_000_000n)) {
    throw new Error('Invalid liquidity order amount')
  }
  const member = kind === 'withdraw' ? coins.find(coin =>
    (!shareLot || samePoint(coin, shareLot)) && (sharesAt(coin, descriptor) ?? 0n) >= amount) : undefined
  const funding = kind === 'deposit' ? selectFunding(coins.filter(coin => !coin.assets?.length), Number(amount) + carrier,
    { maxInputs: MAX_BEACON_FUNDING_INPUTS, minChange: 0 }) :
    member ? [member] : []
  if (!funding.length) throw new Error(kind === 'deposit' ? 'Fresh wallet funds must cover the deposit and its 330-sat carrier' :
    'The withdrawal needs a fresh wallet share coin with enough shares')
  const script = VtxoScript.decode(funding[0].tapTree).pkScript
  if (script.length !== 34 || script[0] !== 0x51 || script[1] !== 0x20 || hex.encode(script) !== funding[0].script ||
      funding[0].script === hex.encode(gate.pkScript) || funding[0].script === hex.encode(vault.pkScript)) throw new Error('Invalid liquidity order payout')
  const ticket = encodeLiquidityOrder({ kind, payout: script.slice(2), amount, minimum, expires, nonce: crypto.getRandomValues(new Uint8Array(16)) })
  if (expires <= clock()) throw new Error('Liquidity order expired during preparation')
  const held = member ? sharesAt(member, descriptor)! : 0n
  const total = funding.reduce((value, coin) => value + BigInt(coin.value), 0n)
  const surplus = member ? 0n : total - amount - POOL_RESERVE_SATS
  const change = surplus >= POOL_RESERVE_SATS ? surplus : 0n
  const value = total - change
  const packets = [...(held ? [shareTransfer(descriptor, held)] : []), new UnknownPacket(LIQUIDITY_ORDER_PACKET, ticket)]
  const outputs = [{ script: gate.pkScript, amount: value }, ...(change ? [{ script, amount: change }] : []), Extension.create(packets).txOut()]
  const inputs = funding.map(({ txid, vout, forfeitTapLeafScript, tapTree, value }) =>
    ({ txid, vout, tapLeafScript: forfeitTapLeafScript, tapTree, value }))
  const lock = wallet.reserveVtxos(funding.map(({ txid, vout }) => ({ txid, vout })))
  try {
    const stage = await signPoolWalletStage(wallet, buildOffchainTx(inputs, outputs, client.checkpoint))
    await save(stage)
    return (await submitPoolWalletStage(wallet, stage, save)).arkTxid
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
    return { coin: { ...coin, sourceTx: tx.toBytes() }, order: decodeLiquidityOrder(packet) }
  } catch { return }
}

export async function readLiquidityOrder(client: Client, descriptor: PoolGameDescriptor, orderTxid: string): Promise<FundedLiquidityOrder | undefined> {
  if (orderTxid.length !== 64 || !/^[a-f0-9]+$/.test(orderTxid)) throw new Error('Invalid liquidity order ID')
  const point = { txid: orderTxid, vout: 0 }, indexer = index(client)
  const script = hex.encode(liquidityOrderContract(client, descriptor).pkScript)
  const first = (await indexer.getVtxos({ outpoints: [point], spendableOnly: false })).vtxos.find(coin => samePoint(coin, point))
  if (!first || first.script !== script || first.arkTxId) return
  const read = createPoolTransactionReader(indexer)
  const original = fromSource(first, await read(first.txid), script, descriptor)
  if (!original) return
  if (!first.settledBy) return original
  const history = await getAllNormalizedVtxos(indexer, [script], { spendableOnly: false })
  const commitment = hex.encode(encodeLiquidityOrder(original.order))
  let successor: FundedLiquidityOrder | undefined
  const latest = await traceRenewalChain(first, history, async coin => {
    const candidate = fromSource(coin, await read(coin.txid), script, descriptor)
    if (!candidate || hex.encode(encodeLiquidityOrder(candidate.order)) !== commitment) return false
    successor = candidate
    return true
  })
  if (latest && successor && samePoint(latest, successor.coin) && !latest.arkTxId) return successor
}

export async function discoverLiquidityOrders(client: Client, descriptor: PoolGameDescriptor): Promise<FundedLiquidityOrder[]> {
  const script = hex.encode(liquidityOrderContract(client, descriptor).pkScript), indexer = index(client)
  const now = Date.now()
  const coins = (await getAllNormalizedVtxos(indexer, [script], { spendableOnly: true }))
    .filter(coin => coin.script === script && unlocked(coin, now) && sharesAt(coin, descriptor) !== undefined)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.txid.localeCompare(b.txid) || a.vout - b.vout)
  const read = createPoolTransactionReader(indexer)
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
  signal?: AbortSignal): Promise<string | undefined> {
  signal?.throwIfAborted()
  const funded = typeof order === 'string' ? await readLiquidityOrder(client, descriptor, order) : order
  if (!funded || !unlocked(funded.coin, Date.now()) || funded.order.expires > clock()) return
  const tx = buildLiquidityRefund(client, descriptor, funded)
  signal?.throwIfAborted()
  return (await tx.send()).txid
}
