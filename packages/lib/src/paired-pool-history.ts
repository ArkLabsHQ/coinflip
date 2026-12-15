import { asset, Extension, getAllNormalizedVtxos, isVtxoSpent, P2A, type arkade, type Transaction, type VirtualCoin } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { pinVaultLineage, traceVaultLineage } from '@arkade-os/spellbook/token-vault'
import { poolInputPolicy } from './fresh-pool-input'
import { requireFundedLiquidityOrder } from './liquidity-input'
import { decodeLiquidityOrder, LIQUIDITY_ORDER_PACKET, quotePairedLiquidityOrder } from './liquidity-order'
import {
  createPoolGameVault, createPoolSourceInspector, pairedDescriptors, POOL_RESERVE_SATS, readPoolBootstrapSources,
  type PoolGameDescriptor, type PoolGameSnapshot, type PoolGameState,
} from './pool-game-vault'
import { createPoolInputReader, createPoolTransactionReader } from './pool-transactions'

export class PoolHeadChanged extends Error {}
export class PoolReportMismatch extends Error {}

export interface PoolHistoryDeposit { shares: bigint; costSats: bigint; script: string; value: bigint }
export type PoolHistoryPoint = PoolGameState & { txid: string; lockedStakeSats: bigint; deposit?: PoolHistoryDeposit }
type SourceReader = ReturnType<typeof createPoolTransactionReader>
type HistoryIndex = NonNullable<arkade.Arkade['indexer']>
export type ReportEvent = {
  txid: string; kind: 'seed' | 'deposit' | 'withdrawal' | 'admission' | 'renewal' | 'settlement'
  amountSats: string; feeSats: string; stakeSats: string; payoutSats: string; round: number | undefined
}
export type LocatedPoint = { point: PoolHistoryPoint; coin: VirtualCoin; source: Transaction }
type LaneHistory = { chain: VirtualCoin[]; entries: LocatedPoint[]; bootstrap: Awaited<ReturnType<typeof readPoolBootstrapSources>> }
type Paired<T> = [T, T]

// Keep the verified source prefix per indexer. A different activation, script,
// branch or indexed link invalidates it. No current head is cached.
const verified = new WeakMap<HistoryIndex, {
  policy: string
  lanes: Paired<{ pin: ReturnType<typeof pinVaultLineage>; entries: LocatedPoint[] }>
  events: Map<string, { event: ReportEvent; deposit?: PoolHistoryDeposit }>
}>()
const { AssetInputType } = asset
const sameBytes = (a?: Uint8Array, b?: Uint8Array) => !!a && !!b && hex.encode(a) === hex.encode(b)

function event(txid: string, kind: ReportEvent['kind'], amount = 0n, fee = 0n, stake = 0n, payout = 0n, round?: number): ReportEvent {
  return { txid, kind, amountSats: String(amount), feeSats: String(fee), stakeSats: String(stake), payoutSats: String(payout), round }
}

function currentHead(coins: VirtualCoin[]) {
  const live = coins.filter(coin => !isVtxoSpent(coin))
  if (live.length !== 1) throw new PoolHeadChanged('The paired pool does not have two indexed current heads')
  return live[0]
}

function finalHead(coins: VirtualCoin[]) {
  const ids = new Set(coins.map(coin => coin.txid))
  const last = coins.filter(coin => coin.arkTxId && !ids.has(coin.arkTxId))
  if (last.length !== 1 || coins.some(coin => !isVtxoSpent(coin))) throw new PoolReportMismatch('Missing paired retirement heads')
  return last[0]
}

function sameSnapshot(lane: { entries: Omit<LocatedPoint, 'source'>[] }, snapshot: PoolGameSnapshot, client: arkade.Arkade) {
  const { coin, point } = lane.entries[lane.entries.length - 1]
  if (coin.txid !== snapshot.outpoint.txid || coin.vout !== snapshot.outpoint.vout) {
    throw new PoolHeadChanged('The indexed vault has moved')
  }
  const policy = poolInputPolicy(client)
  if (point.navSats.toString() !== snapshot.navSats || point.supply.toString() !== snapshot.supply ||
      point.phase !== snapshot.phase || point.activeCount !== snapshot.activeCount || point.batch?.round !== snapshot.batch?.round ||
      point.batch?.ticketsHex !== snapshot.batch?.ticketsHex || String(coin.value) !== snapshot.valueSats ||
      (coin.expiresAt?.getTime() ?? null) !== snapshot.expiresAt ||
      (coin.expiresAtHeight ?? null) !== snapshot.expiresAtHeight ||
      policy.recoveryMarginSeconds !== snapshot.recoveryMarginSeconds || policy.minTTL !== snapshot.requiredLifetimeSeconds) {
    throw new PoolReportMismatch('Paired vault snapshot differs from its indexed state')
  }
}

/** Match an Ark transaction input to its exact spent VTXO and checkpoint. */
async function checkCheckpoint(next: Transaction, vin: number, previous: VirtualCoin, read: SourceReader) {
  const input = next.getInput(vin)
  if (!input.txid || input.index !== 0 || previous.arkTxId !== next.id || previous.spentBy !== hex.encode(input.txid)) {
    throw new PoolReportMismatch('Paired pool spend is missing its checkpoint link')
  }
  const [checkpoint] = await read.requireAll([hex.encode(input.txid)])
  const source = checkpoint.getInput(0)
  if (checkpoint.inputsLength !== 1 || !source.txid || hex.encode(source.txid) !== previous.txid || source.index !== previous.vout ||
      source.witnessUtxo?.amount !== BigInt(previous.value) || hex.encode(source.witnessUtxo.script) !== previous.script) {
    throw new PoolReportMismatch('Paired pool checkpoint differs from its previous output')
  }
}

async function independent(lane: PoolGameDescriptor, before: Omit<LocatedPoint, 'source'>, after: LocatedPoint, read: SourceReader) {
  const previous = before.point, next = after.point
  const groups = Extension.fromTx(after.source).getAssetPacket()?.groups
  const control = groups?.[0]
  if (next.supply !== previous.supply || after.coin.vout !== 0 || groups?.length !== 1 ||
      control?.assetId?.toString() !== lane.controlAssetId || control.controlAsset || control.inputs.length !== 1 ||
      control.outputs.length !== 1 || control.outputs[0].vout !== 0 || control.outputs[0].amount !== 1n) {
    throw new PoolReportMismatch('Independent vault action changes circulation or control')
  }
  const input = control.inputs[0]
  if (input.input.type === AssetInputType.Proof) {
    if (before.coin.arkTxId || input.vin !== 0 || input.amount !== 0n || next.phase !== previous.phase ||
        next.navSats !== previous.navSats || next.activeCount !== previous.activeCount || next.lockedStakeSats !== previous.lockedStakeSats ||
        next.batch?.round !== previous.batch?.round || next.batch?.ticketsHex !== previous.batch?.ticketsHex) {
      throw new PoolReportMismatch('Paired pool renewal changes authenticated state')
    }
    return event(next.txid, 'renewal', 0n, 0n, 0n, 0n, next.batch?.round)
  }
  if (input.vin !== 0 || input.amount !== 1n) throw new PoolReportMismatch('Invalid independent control spend')
  await checkCheckpoint(after.source, 0, before.coin, read)
  const navChange = next.navSats - previous.navSats
  if (previous.phase === 'idle' && next.phase === 'funded' && navChange === 0n && next.lockedStakeSats > 0n) {
    return event(next.txid, 'admission', next.lockedStakeSats, 0n, next.lockedStakeSats, 0n, next.batch?.round)
  }
  if (previous.phase === 'funded' && next.phase === 'idle' && navChange <= previous.lockedStakeSats) {
    return event(next.txid, 'settlement', navChange, 0n, previous.lockedStakeSats, previous.lockedStakeSats - navChange, previous.batch?.round)
  }
  throw new PoolReportMismatch('Invalid independent vault transition')
}

type Groups = NonNullable<ReturnType<Extension['getAssetPacket']>>['groups']
export { checkCheckpoint, checkGroup, currentHead, event, finalHead, independent, sameBytes, sameSnapshot }
function checkGroup(group: Groups[number] | undefined, vin: number, input: bigint, vout: number, output: bigint) {
  if (!group || group.controlAsset ||
      group.inputs.length !== (input > 0n ? 1 : 0) || group.outputs.length !== (output > 0n ? 1 : 0) ||
      (input > 0n && (group.inputs[0].input.type !== AssetInputType.Local || group.inputs[0].vin !== vin || group.inputs[0].amount !== input)) ||
      (output > 0n && (group.outputs[0].vout !== vout || group.outputs[0].amount !== output))) {
    throw new PoolReportMismatch('Paired liquidity asset accounting differs from its transaction')
  }
}

async function liquidity(client: arkade.Arkade, descriptors: Paired<PoolGameDescriptor>, before: Paired<LocatedPoint>,
  tx: Transaction, read: SourceReader, readCoin: ReturnType<typeof createPoolInputReader>, after?: Paired<LocatedPoint>) {
  const [primary] = descriptors
  const [older, other] = before
  const nav = older.point.navSats + other.point.navSats, supply = older.point.supply
  const vout = after ? 3 : 2
  const extension = Extension.fromTx(tx), groups = extension.getAssetPacket()?.groups
  const memberInput = tx.getInput(1)
  if (tx.inputsLength !== 3 || tx.outputsLength !== vout + 2 || !memberInput.txid || groups?.length !== 3 ||
      older.point.phase !== 'idle' || other.point.phase !== 'idle' || supply !== other.point.supply ||
      tx.getOutput(vout).amount !== 0n || !Extension.isExtension(tx.getOutput(vout).script!) ||
      tx.getOutput(vout + 1).amount !== 0n || !sameBytes(tx.getOutput(vout + 1).script, P2A.script) ||
      extension.getPacketByType(LIQUIDITY_ORDER_PACKET)) {
    throw new PoolReportMismatch('Invalid paired liquidity structure')
  }
  const [memberCheckpoint] = await read.requireAll([hex.encode(memberInput.txid)])
  const prior = memberCheckpoint.getInput(0)
  if (!prior.txid || prior.index === undefined) throw new PoolReportMismatch('Incomplete paired liquidity order checkpoint')
  const orderOutpoint = { txid: hex.encode(prior.txid), vout: prior.index }
  const [member, [source]] = await Promise.all([readCoin(orderOutpoint), read.requireAll([orderOutpoint.txid])])
  if (!member || !isVtxoSpent(member)) throw new PoolReportMismatch('Missing indexed paired liquidity funding')
  await Promise.all([
    checkCheckpoint(tx, 0, older.coin, read), checkCheckpoint(tx, 1, member, read), checkCheckpoint(tx, 2, other.coin, read),
  ])
  const spent = Extension.fromTx(source)
  const terms = decodeLiquidityOrder(spent.getPacketByType(LIQUIDITY_ORDER_PACKET)?.serialize() ?? new Uint8Array())
  const { script, held } = requireFundedLiquidityOrder(client, primary, { coin: { ...member, sourceTx: source.toBytes() }, order: terms })
  const quote = quotePairedLiquidityOrder(primary.beacon, [older.point, other.point], terms, { value: BigInt(member.value), shares: held })
  const payout = tx.getOutput(1)
  if (!sameBytes(payout.script, script) || payout.amount !== quote.memberSats) {
    throw new PoolReportMismatch('Paired liquidity order changes the authorized payout or shares')
  }
  const group = (id: string) => groups.find(candidate => candidate.assetId?.toString() === id)
  for (const [i, descriptor] of descriptors.entries()) checkGroup(group(descriptor.controlAssetId), i * 2, 1n, i * 2, after ? 1n : 0n)
  if (!after) {
    const reserve = tx.getOutput(0)
    checkGroup(group(primary.shareAssetId), 1, supply, 1, 0n)
    if (terms.kind !== 'withdraw' || terms.amount !== supply || held !== supply || terms.minimum > nav ||
        payout.amount !== nav + BigInt(member.value) || reserve.amount !== POOL_RESERVE_SATS * 2n ||
        !sameBytes(reserve.script, hex.decode(primary.operatorPayoutPkScript)) || [32, 35, 36, 37].some(type => extension.getPacketByType(type))) {
      throw new PoolReportMismatch('Paired retirement does not return all equity and both reserves')
    }
    return { event: event(tx.id, 'withdrawal', nav) }
  }

  const deposit = terms.kind === 'deposit'
  const amount = deposit ? terms.amount : payout.amount - BigInt(member.value)
  const { nextSupply, primaryNav, secondaryNav, memberShares, feeSats } = quote
  const [left, right] = after
  if (left.point.phase !== 'idle' || right.point.phase !== 'idle' || left.coin.vout !== 0 || right.coin.vout !== 2 ||
      left.point.supply !== nextSupply || right.point.supply !== nextSupply ||
      left.point.navSats !== primaryNav || right.point.navSats !== secondaryNav) {
    throw new PoolReportMismatch('Paired liquidity outputs do not match the global NAV and supply')
  }
  checkGroup(group(primary.shareAssetId), 1, held, 1, memberShares)
  return {
    event: event(tx.id, deposit ? 'deposit' : 'withdrawal', amount, feeSats),
    deposit: deposit ? { shares: memberShares, costSats: amount, script: hex.encode(script), value: payout.amount } : undefined,
  }
}

type Step = { primary: number; secondary: number } | { lane: 0 | 1; index: number }

function mergeChronology(left: LocatedPoint[], right: LocatedPoint[]) {
  const leftIds = new Set(left.map(entry => entry.coin.txid)), rightIds = new Set(right.map(entry => entry.coin.txid))
  const common = new Set([...leftIds].filter(txid => rightIds.has(txid)))
  const merged: Step[] = []
  let i = 1, j = 1
  while (i < left.length || j < right.length) {
    const a = left[i]?.coin, b = right[j]?.coin
    if (a && b && a.txid === b.txid) { merged.push({ primary: i++, secondary: j++ }); continue }
    const availableA = a && !common.has(a.txid), availableB = b && !common.has(b.txid)
    if (!availableA && !availableB) throw new PoolReportMismatch('Paired vaults disagree about their liquidity history')
    // Independent events are ordered by the indexed creation time when both
    // are eligible, without crossing either branch's order or a joint spend.
    const timeA = a?.createdAt?.getTime() ?? 0, timeB = b?.createdAt?.getTime() ?? 0
    const earlier = availableA && (!availableB || timeA < timeB || timeA === timeB && a.txid < b.txid)
    if (earlier) merged.push({ lane: 0, index: i++ })
    else merged.push({ lane: 1, index: j++ })
  }
  return merged
}

export async function readPairedPoolHistory(client: arkade.Arkade, descriptor: PoolGameDescriptor,
  snapshot: PoolGameSnapshot | 'retired', eventTxids?: ReadonlySet<string>, shared?: SourceReader) {
  const indexer = client.indexer
  if (!indexer) throw new Error('Missing pool index')
  const descriptors = pairedDescriptors(descriptor)
  const local = descriptors[0].controlAssetId === descriptor.controlAssetId ? 0 : 1
  const vaults = descriptors.map(lane => createPoolGameVault(client, lane))
  const scripts = vaults.map(vault => hex.encode(vault.pkScript))
  const read = shared ?? createPoolTransactionReader(indexer)
  const readCoin = createPoolInputReader(indexer)
  const key = JSON.stringify([descriptors, scripts])
  const prior = verified.get(indexer)
  const cache = prior?.policy === key ? prior : undefined
  const coins = await getAllNormalizedVtxos(indexer, scripts, { spendableOnly: false })
  const lanes = await Promise.all(descriptors.map(async (lane, i): Promise<LaneHistory> => {
    const outputs = coins.filter(coin => coin.script === scripts[i] && (coin.vout === 0 || i === 1 && coin.vout === 2) &&
      coin.assets?.length === 1 && coin.assets[0].assetId === lane.controlAssetId && coin.assets[0].amount === 1n)
    const head = snapshot === 'retired' ? finalHead(outputs) : currentHead(outputs)
    const chain = traceVaultLineage(outputs, lane.bootstrapTxid, head.txid)
    if (chain[chain.length - 1].vout !== head.vout || snapshot === 'retired' && chain.length !== outputs.length) {
      throw new PoolReportMismatch('Paired vault history has mismatched output lineage')
    }
    const stored = cache?.lanes[i]
    const prefix = stored?.pin.matchesPrefix(chain) && stored.entries.every((entry, n) => entry.coin.vout === chain[n].vout)
      ? stored.entries : []
    const bootstrap = await readPoolBootstrapSources(vaults[i], lane, read)
    const inspect = createPoolSourceInspector(vaults[i], lane)
    const sources = await read.requireAll(chain.slice(Math.max(prefix.length, 1)).map(coin => coin.txid))
    if (!prefix.length) sources.unshift(bootstrap.activation)
    const verifiedEntries = sources.map((source, n) => {
      const coin = chain[prefix.length + n], { state } = inspect(source, coin)
      const point = { ...state, txid: coin.txid, lockedStakeSats: BigInt(coin.value) - POOL_RESERVE_SATS - state.navSats }
      return { point, coin, source }
    })
    // A cached source must use the current indexed status for its outgoing link.
    const entries = [...prefix.map((entry, n) => ({ ...entry, coin: chain[n] })), ...verifiedEntries]
    if (entries[0].point.navSats !== bootstrap.navSats || entries[0].point.supply !== bootstrap.supply ||
        entries[0].point.phase !== 'idle' || entries[0].coin.vout !== i * 2) {
      throw new PoolReportMismatch('Paired vault branch does not reconcile to activation')
    }
    return { chain, entries, bootstrap }
  })) as Paired<LaneHistory>
  if (snapshot !== 'retired') sameSnapshot(lanes[local], snapshot, client)
  const [left, right] = lanes.map(lane => lane.entries) as Paired<LocatedPoint[]>
  const end = [left[left.length - 1], right[right.length - 1]] as Paired<LocatedPoint>
  const initial = left[0].point.navSats + right[0].point.navSats
  const initialSupply = left[0].point.supply, supply = end[0].point.supply
  if (left[0].point.navSats !== initial / 2n || right[0].point.supply !== initialSupply || end[1].point.supply !== supply) {
    throw new PoolHeadChanged('Paired vaults do not share the same supply and activation')
  }
  const chronology = mergeChronology(left, right)
  const nextEvents = new Map<string, { event: ReportEvent; deposit?: PoolHistoryDeposit }>()
  const link = ({ coin }: LocatedPoint) => [coin.txid, coin.vout, coin.arkTxId, coin.spentBy, coin.settledBy].join(':')
  async function verifiedEvent(token: string, verify: () => Promise<{ event: ReportEvent; deposit?: PoolHistoryDeposit }>) {
    const result = cache?.events.get(token) ?? await verify()
    nextEvents.set(token, result)
    return result
  }
  const outcomes = await Promise.all(chronology.map(async step => {
    if ('lane' in step) {
      const { lane, index } = step
      const before = lanes[lane].entries[index - 1], after = lanes[lane].entries[index]
      return verifiedEvent(link(before) + ':' + after.coin.txid, async () => ({
        event: await independent(descriptors[lane], before, after, read),
      }))
    }
    const { primary, secondary } = step
    const before: Paired<LocatedPoint> = [left[primary - 1], right[secondary - 1]]
    const after: Paired<LocatedPoint> = [left[primary], right[secondary]]
    return verifiedEvent(before.map(link).join(':') + ':' + after[0].coin.txid,
      () => liquidity(client, descriptors, before, after[0].source, read, readCoin, after))
  }))
  const equity = end[0].point.navSats + end[1].point.navSats
  const locked = end[0].point.lockedStakeSats + end[1].point.lockedStakeSats
  if (snapshot === 'retired') {
    const txid = end[0].coin.arkTxId
    if (!txid || txid !== end[1].coin.arkTxId || locked) throw new PoolReportMismatch('Missing atomic paired retirement')
    const [closed] = await read.requireAll([txid])
    await liquidity(client, descriptors, end, closed, read, readCoin)
  } else {
    // Verify that no lane moved during a potentially long replay.
    const outpoints = end.map(({ coin: { txid, vout } }) => ({ txid, vout }))
    const { vtxos } = await indexer.getVtxos({ outpoints, spendableOnly: false })
    if (vtxos.length !== 2 || end.some(({ coin: head }) => !vtxos.some(coin =>
      coin.txid === head.txid && coin.vout === head.vout && coin.value === head.value && coin.script === head.script && !isVtxoSpent(coin)))) {
      throw new PoolHeadChanged('A paired vault moved during history verification')
    }
  }
  const events = [event(descriptor.bootstrapTxid, 'seed', initial), ...outcomes.map(outcome => outcome.event)]
  let deposits = 0n, withdrawals = 0n, fees = 0n, staked = 0n, paid = 0n
  for (const row of events) {
    if (row.kind === 'deposit') deposits += BigInt(row.amountSats)
    if (row.kind === 'withdrawal') withdrawals += BigInt(row.amountSats)
    if (row.kind === 'settlement') { staked += BigInt(row.stakeSats); paid += BigInt(row.payoutSats) }
    fees += BigInt(row.feeSats)
  }
  if (equity !== initial + deposits - withdrawals + staked - paid) throw new PoolReportMismatch('Paired pool equity does not reconcile')
  const founder = lanes[0].bootstrap.activation.getOutput(1)
  const depositLots = new Map<string, PoolHistoryDeposit | undefined>(outcomes.map(result => [result.event.txid, result.deposit]))
  if (founder.script && founder.amount !== undefined) depositLots.set(descriptor.bootstrapTxid,
    { shares: initialSupply, costSats: initial, script: hex.encode(founder.script), value: founder.amount })
  const points = lanes[local].entries.map(({ point }) => ({ ...point, deposit: depositLots.get(point.txid) }))
  verified.set(indexer, { policy: key, lanes: lanes.map(lane => ({
    pin: pinVaultLineage(lane.chain), entries: lane.entries,
  })) as NonNullable<typeof cache>['lanes'], events: nextEvents })
  const selected = eventTxids ? events.filter(row => eventTxids.has(row.txid)) : events.slice(-60)
  return {
    report: {
      head: end[local].coin.txid, siblingHead: end[1 - local].coin.txid, equitySats: String(equity),
      initialSupply: String(initialSupply), supply: String(supply), initialSats: String(initial), depositsSats: String(deposits),
      withdrawalsSats: String(withdrawals), feesSats: String(fees), stakedSats: String(staked), paidSats: String(paid),
      gamePnlSats: String(staked - paid), lockedStakeSats: String(locked), events: selected.reverse(),
    },
    points, chain: lanes[local].chain, read,
  }
}
