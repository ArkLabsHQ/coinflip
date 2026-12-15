import { asset, Extension, isVtxoSpent, type arkade, type Transaction, type VirtualCoin } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { poolInputPolicy } from './fresh-pool-input'
import type { PoolGameDescriptor, PoolGameSnapshot, PoolGameState } from './pool-game-vault'
import type { createPoolTransactionReader } from './pool-transactions'

export class PoolHeadChanged extends Error {}
export class PoolReportMismatch extends Error {}

export interface PoolHistoryDeposit { shares: bigint; costSats: bigint; script: string; value: bigint }
export type PoolHistoryPoint = PoolGameState & { txid: string; lockedStakeSats: bigint; deposit?: PoolHistoryDeposit }
type SourceReader = ReturnType<typeof createPoolTransactionReader>
export type ReportEvent = {
  txid: string; kind: 'seed' | 'deposit' | 'withdrawal' | 'admission' | 'renewal' | 'settlement'
  amountSats: string; feeSats: string; stakeSats: string; payoutSats: string; round: number | undefined
}
type LocatedPoint = { point: PoolHistoryPoint; coin: VirtualCoin; source: Transaction }
const { AssetInputType } = asset
const sameBytes = (a?: Uint8Array, b?: Uint8Array) => !!a && !!b && hex.encode(a) === hex.encode(b)

function event(txid: string, kind: ReportEvent['kind'], amount = 0n, fee = 0n, stake = 0n, payout = 0n, round?: number): ReportEvent {
  return { txid, kind, amountSats: String(amount), feeSats: String(fee), stakeSats: String(stake), payoutSats: String(payout), round }
}

function currentHead(coins: VirtualCoin[]) {
  const live = coins.filter(coin => !isVtxoSpent(coin))
  if (live.length !== 1) throw new PoolHeadChanged('Expected one indexed head per vault')
  return live[0]
}

function finalHead(coins: VirtualCoin[]) {
  const ids = new Set(coins.map(coin => coin.txid))
  const last = coins.filter(coin => coin.arkTxId && !ids.has(coin.arkTxId))
  if (last.length !== 1 || coins.some(coin => !isVtxoSpent(coin))) throw new PoolReportMismatch('Missing vault retirement head')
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
    throw new PoolReportMismatch('Vault snapshot differs from its indexed state')
  }
}

/** Match an Ark transaction input to its exact spent VTXO and checkpoint. */
async function checkCheckpoint(next: Transaction, vin: number, previous: VirtualCoin, read: SourceReader) {
  const input = next.getInput(vin)
  if (!input.txid || input.index !== 0 || previous.arkTxId !== next.id || previous.spentBy !== hex.encode(input.txid)) {
    throw new PoolReportMismatch('Pool spend is missing its checkpoint link')
  }
  const [checkpoint] = await read.requireAll([hex.encode(input.txid)])
  const source = checkpoint.getInput(0)
  if (checkpoint.inputsLength !== 1 || !source.txid || hex.encode(source.txid) !== previous.txid || source.index !== previous.vout ||
      source.witnessUtxo?.amount !== BigInt(previous.value) || hex.encode(source.witnessUtxo.script) !== previous.script) {
    throw new PoolReportMismatch('Pool checkpoint differs from its previous output')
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
      throw new PoolReportMismatch('Pool renewal changes authenticated state')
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
    throw new PoolReportMismatch('Liquidity asset accounting differs from its transaction')
  }
}
