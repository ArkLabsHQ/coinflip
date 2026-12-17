import { createHash } from 'node:crypto'
import { ArkAddress, Extension, Transaction, getAllNormalizedVtxos, isVtxoSpent, type Wallet, type arkade } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { liquidityOrderContract, recoverLiquidityOutcome, stageLiquidityOrder } from 'arkade-coinflip/dist/liquidity-input.js'
import { LIQUIDITY_ORDER_PACKET, decodeLiquidityOrder } from 'arkade-coinflip/dist/liquidity-order.js'
import { isElasticBank } from 'arkade-coinflip/dist/pool-protocol.js'
import { readRetiredPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import {
  createPoolGameVault, readElasticPoolSnapshots, submitPoolWalletStage, verifyPoolBootstrap, verifyPoolWalletStage,
  type PoolBootstrapStage, type PoolGameDescriptor,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import type { SQLiteBeaconReceipts } from './repository.js'

export class RetirementError extends Error {}
type Point = { txid: string; vout: number }
type Plan = { controlAssetId: string; heads: Point[]; navSats: string; supply: string; lot: Point; carrier: number }
type Journal = { plan: Plan; stage: PoolBootstrapStage }
export type RetirementAction = { confirm: 'retire' | 'archive'; controlAssetId: string; revision: string; retirementTxid?: string }
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const point = ({ txid, vout }: Point) => ({ txid, vout })
const samePoint = (a: Point, b: Point) => a.txid === b.txid && a.vout === b.vout

function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new RetirementError(reason)
}

export async function founderRedemption(wallet: Wallet, client: arkade.Arkade, bank: PoolGameDescriptor,
  journal: SQLiteBeaconReceipts['redemptions'], checkIdle: () => Promise<void>, action?: RetirementAction,
  archive?: (id: string, txid: string) => Promise<void>) {
  const { controlAssetId: id, network, operatorPayoutPkScript: payout } = bank
  check(isElasticBank(bank) && bank.beacon.atomicLiquidity === 1 &&
    (bank.beacon.partialFill === undefined || bank.beacon.partialFill === 1) &&
    ['regtest', 'mutinynet'].includes(network) && network === wallet.network.name && network === client.network.name,
    'Only Elastic test pools can be retired here.')
  check(!action || action.controlAssetId === id, 'The pool changed. Review it again.')
  const [address, key, info] = await Promise.all([wallet.getAddress(), wallet.identity.xOnlyPublicKey(), wallet.getArkadeInfo({ requireLive: true })])
  check(info.network === network && hex.encode(key) === bank.operatorPubkey && hex.encode(ArkAddress.decode(address).pkScript) === payout,
    'This wallet does not match the founder and reserve address.')
  const indexer = wallet.indexerProvider
  const gate = hex.encode(liquidityOrderContract(client, bank).pkScript)
  const clear = async () => {
    const [, queue] = await Promise.all([checkIdle(), getAllNormalizedVtxos(indexer, [gate], { spendableOnly: true })])
    check(!queue.length, 'Wait for outstanding LP transfers or refunds.')
  }
  async function review(locked?: Plan) {
    const [heads, coins] = await Promise.all([
      readElasticPoolSnapshots(client, bank, indexer),
      locked ? [] : wallet.getSpendableVtxos({ requireSynced: true, withRecoverable: false, genericallySpendableOnly: true }),
      verifyPoolBootstrap(createPoolGameVault(client, bank), bank, indexer), clear(),
    ])
    const [head, ...games] = heads
    check(head && head.activeCount === 0 && games.length === 4 && games.every(game => game?.navSats === '0') &&
      heads.every(value => value?.readyForOperations && value.phase === 'idle' && !value.batch),
      'All four game vaults must be closed and all five outputs fresh and idle.')
    const { navSats, supply } = head
    const lots = coins.filter(c => c.assets?.some(a => a.assetId === bank.shareAssetId))
    check(locked || lots.length === 1, 'The operator needs the complete supply in one spendable share output.')
    const lot = locked?.lot ?? point(lots[0])
    const indexed = (await indexer.getVtxos({ outpoints: [lot], spendableOnly: false })).vtxos
    const coin = indexed[0]
    check(indexed.length === 1 && samePoint(coin, lot) && !isVtxoSpent(coin) && !coin.isSwept && !coin.isUnrolled &&
      coin.script === payout && coin.assets?.length === 1 && coin.assets[0].assetId === bank.shareAssetId &&
      coin.assets[0].amount === BigInt(supply) && BigInt(supply) > 0n && BigInt(navSats) > 0n &&
      (locked || (lots[0].script === payout && lots[0].value === coin.value && lots[0].assets?.length === 1 &&
        lots[0].assets[0].amount === coin.assets[0].amount)), 'The operator must own every outstanding share.')
    return { controlAssetId: id, heads: heads.map(value => point(value!.outpoint)), navSats, supply, lot, carrier: coin.value }
  }
  let prior = await journal.load(id)
  const saved: Journal | undefined = prior ? JSON.parse(prior) : undefined
  function validate(plan: Plan, stage: PoolBootstrapStage) {
    const tx = Transaction.fromPSBT(base64.decode(stage.arkTx))
    const order = decodeLiquidityOrder(Extension.fromTx(tx).getPacketByType(LIQUIDITY_ORDER_PACKET)!.serialize())
    check(plan.controlAssetId === id && tx.id === stage.arkTxid && tx.inputsLength === 1 && stage.inputOutpoints.length === 1 &&
      samePoint(stage.inputOutpoints[0], plan.lot) && hex.encode(tx.getOutput(0).script!) === gate &&
      tx.getOutput(0).amount === BigInt(plan.carrier) && order.kind === 'withdraw' && !order.cashOnly && !order.partialFill &&
      '5120' + hex.encode(order.payout) === payout && String(order.amount) === plan.supply && String(order.minimum) === plan.navSats,
      'The saved transaction differs from the withdrawal review.')
    return order
  }
  const pending = (orderTxid: string) => ({ status: 'pending', controlAssetId: id, orderTxid })
  let retry: PoolBootstrapStage | undefined
  if (saved) {
    const { plan, stage } = saved
    const order = validate(plan, stage)
    const orderTxid = stage.arkTxid
    const result = await recoverLiquidityOutcome(client, bank, orderTxid)
    if (result && !result.refunded) {
      const report = await readRetiredPoolActivity(client, bank)
      check(result.memberShares === 0n && result.memberSats === BigInt(plan.carrier) + BigInt(plan.navSats) &&
        report.burnTxid === result.txid && report.sharesBurned === plan.supply && report.finalWithdrawalSats === plan.navSats,
        'The indexed outcome does not prove a full final redemption.')
      const revision = digest([plan, orderTxid, report.burnTxid])
      const retired = { ...plan, orderTxid, retirementTxid: result.txid, revision }
      await clear()
      if (action?.confirm !== 'archive') return { ...retired, status: 'retired' }
      check(archive && action.revision === revision && action.retirementTxid === result.txid && await journal.load(id) === prior,
        'Review the exact retirement transaction before archiving.')
      await archive(id, result.txid)
      return { ...retired, status: 'archived' }
    }
    if (!result) {
      if (stage.confirmed || await verifyPoolWalletStage(wallet, stage)) return pending(orderTxid)
      check(order.expires * 1000 > Date.now(), 'The previous submission expired without a confirmed outcome. Check its indexed spend.')
      retry = stage
    } else {
      check(result.memberShares === BigInt(plan.supply) && result.memberSats === BigInt(plan.carrier),
        'The indexed refund has not restored the entire share output.')
    }
  }
  const plan = await review()
  if (retry) check(digest(saved!.plan) === digest(plan), 'The interrupted withdrawal no longer matches these outputs.')
  const revision = digest([plan, prior])
  if (!action) return { ...plan, status: retry ? 'retry' : 'ready', revision, orderTxid: retry?.arkTxid }
  check(action.confirm === 'retire' && action.revision === revision, 'Review the current pool and all founder shares first.')
  let sending = false
  const save = async (stage: PoolBootstrapStage) => {
    if (!stage.submitted) return
    if (!stage.finalizeCheckpointTxs && !stage.confirmed) {
      const order = validate(plan, stage)
      check(digest(await review(plan)) === digest(plan) && order.expires * 1000 > Date.now(),
        'Inputs changed before submission. Review again.')
    }
    const next = JSON.stringify({ plan, stage })
    await journal.save(id, prior, next)
    prior = next
    sending = true
  }
  if (retry) {
    const hold = wallet.reserveVtxos([plan.lot])
    try { await submitPoolWalletStage(wallet, retry, save) } finally { hold.release() }
    return pending(retry.arkTxid)
  }
  // Both Elastic contracts require an exact full-supply redemption with all game vaults parked.
  const orderTxid = await stageLiquidityOrder(wallet, client, bank, 'withdraw', BigInt(plan.supply), BigInt(plan.navSats),
    save, 120, plan.lot, () => check(sending, 'The transaction was not saved.'))
  return pending(orderTxid)
}
