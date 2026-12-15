import { createHash } from 'node:crypto'
import { Router } from 'express'
import { arkade, ArkAddress, Extension, isVtxoSpent, P2A, Transaction, type Wallet } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import {
  createPoolGameVault, poolGameSnapshot, poolInputPolicy, readPoolGamePosition, submitPoolWalletStage,
  verifyPoolBootstrap, verifyPoolWalletStage, type PoolBootstrapStage, type PoolGameDescriptor,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import { pairedDescriptors, POOL_RESERVE_SATS } from 'arkade-coinflip/dist/pool-protocol.js'
import {
  liquidityOrderContract, recoverLiquidityOutcome, refundLiquidityOrder, stageLiquidityOrder,
} from 'arkade-coinflip/dist/liquidity-input.js'
import { decodeLiquidityOrder, LIQUIDITY_ORDER_PACKET } from 'arkade-coinflip/dist/liquidity-order.js'
import { readRetiredPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import type { SQLExecutor } from '../db.js'
import type { AdminWork } from '../shutdown.js'
import type { BeaconService } from '../beacon/service.js'
import type { PairedFillGate } from 'arkade-coinflip/dist/beacon-vault.js'

const OPERATOR = 'https://mutinynet.arkade.sh'
export const PAIRED_ACTIVATION = 'ebfb0ca37e1f8ddeca23ec624c493ef37b78bd779f1d1887ffd2c36b086f39d8'
const ID = /^[a-f0-9]{64}$/
const ORDER_LIFETIME = 120
const SCHEMA = `CREATE TABLE IF NOT EXISTS beacon_pair_retirement (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  id TEXT NOT NULL, review TEXT NOT NULL, stage TEXT NOT NULL,
  outcome TEXT CHECK (outcome IN ('retired', 'refunded'))
)`

class RetirementError extends Error {}
type Point = PoolBootstrapStage['inputOutpoints'][number]
type Review = {
  activation: string
  heads: Point[]
  lot: Point
  supply: string
  equity: string
  carrier: number
  address: string
}
type Row = { id: string; review: string; stage: string; outcome: 'retired' | 'refunded' | null }
type Saved = { id: string; review: Review; stage: PoolBootstrapStage; outcome: Row['outcome'] }
const reservations = new WeakMap<Wallet, Awaited<ReturnType<Wallet['reserveVtxos']>>>()
const same = (left: Point, right: Point) => left.txid === right.txid && left.vout === right.vout
const revision = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex')

function reserve(wallet: Wallet, points: Point[]) {
  const held = reservations.get(wallet)
  if (held) {
    if (held.outpoints.length !== points.length || !held.outpoints.every((point, i) => same(point, points[i]))) {
      throw new RetirementError('The saved retirement input changed.')
    }
  } else reservations.set(wallet, wallet.reserveVtxos(points))
}

function release(wallet: Wallet) {
  reservations.get(wallet)?.release()
  reservations.delete(wallet)
}

async function load(db: SQLExecutor): Promise<Saved | undefined> {
  await db.run(SCHEMA)
  const row = await db.get<Row>('SELECT id, review, stage, outcome FROM beacon_pair_retirement WHERE slot=1')
  if (!row) return
  const review = JSON.parse(row.review) as Review
  const stage = JSON.parse(row.stage) as PoolBootstrapStage
  const input = stage.inputOutpoints?.[0]
  if (!ID.test(row.id) || row.id !== stage.arkTxid || review.activation !== PAIRED_ACTIVATION ||
      stage.inputOutpoints?.length !== 1 || !input || !review.lot || !same(input, review.lot)) {
    throw new RetirementError('The retirement journal does not match the saved share input.')
  }
  return { id: row.id, review, stage, outcome: row.outcome }
}

/** Reestablish the share reservation and admission fence on process restart. */
export async function restoreRetirementHold(wallet: Wallet, db: SQLExecutor) {
  const saved = await load(db)
  if (saved && !saved.outcome && !saved.stage.confirmed) reserve(wallet, saved.stage.inputOutpoints)
  return !!saved && saved.outcome !== 'refunded'
}

export async function confirmedRetirement(db: SQLExecutor) {
  const saved = await load(db)
  return saved?.outcome === 'retired' ? saved.id : undefined
}

export const withdrawalsOnly: PairedFillGate = ({ order }) => order.kind === 'withdraw'

export async function retirementGate(db: SQLExecutor): Promise<PairedFillGate> {
  const saved = await load(db)
  if (!saved || saved.outcome) return () => false
  const { supply, equity, heads } = saved.review
  return ({ coin, order }, snapshots) =>
    coin.txid === saved.id && coin.vout === 0 && order.kind === 'withdraw' &&
    order.amount === BigInt(supply) && order.minimum === BigInt(equity) &&
    snapshots.every((s, i) => s.phase === 'idle' && same(s.outpoint, heads[i]) && s.supply === supply) &&
    BigInt(snapshots[0].navSats) + BigInt(snapshots[1].navSats) === BigInt(equity)
}

async function connect(wallet: Wallet, beacon: Pick<BeaconService, 'descriptor'> & Partial<Pick<BeaconService, 'checkProvider'>>) {
  const descriptor = await beacon.descriptor()
  if (!descriptor || wallet.network.name !== 'mutinynet' || descriptor.network !== 'mutinynet' ||
      descriptor.operatorUrl !== OPERATOR || descriptor.bootstrapTxid !== PAIRED_ACTIVATION ||
      descriptor.beacon.pairedDirect !== 1 || descriptor.beacon.directAdmission !== 1 ||
      descriptor.beacon.drand !== 'evmnet' || !('serverUrl' in wallet.arkProvider) || wallet.arkProvider.serverUrl !== OPERATOR) {
    throw new RetirementError('Retirement requires the pinned Direct pool on MutinyNet.')
  }
  return { descriptor, client: await arkade.Arkade.connect({
    arkade: beacon.checkProvider ?? wallet.arkProvider, indexer: wallet.indexerProvider, network: wallet.network,
  }) }
}

async function reviewPool(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor): Promise<Review> {
  const pair = pairedDescriptors(descriptor)
  const vaults = pair.map(lane => createPoolGameVault(client, lane))
  const [first, second, , coins, address] = await Promise.all([
    readPoolGamePosition(vaults[0], pair[0], wallet.indexerProvider),
    readPoolGamePosition(vaults[1], pair[1], wallet.indexerProvider),
    verifyPoolBootstrap(vaults[0], pair[0], wallet.indexerProvider),
    wallet.getSpendableVtxos({ requireSynced: true, withRecoverable: false, genericallySpendableOnly: true }),
    wallet.getAddress(),
  ])
  const supply = first?.state.supply
  if (!first || !second || !supply || supply !== second.state.supply || [first, second].some(position =>
    position.state.phase !== 'idle' || !poolGameSnapshot(position).readyForOperations)) {
    throw new RetirementError('Both vaults must be idle and ready with the same share supply.')
  }
  const script = hex.encode(ArkAddress.decode(address).pkScript)
  if (script !== descriptor.operatorPayoutPkScript) throw new RetirementError('The connected founder wallet differs from the original payout address.')
  const freshUntil = Date.now() + (poolInputPolicy(client).minTTL + ORDER_LIFETIME + 60) * 1000
  const lots = coins.filter(coin => !isVtxoSpent(coin) && !coin.isSwept && !coin.isUnrolled &&
    coin.expiresAtHeight == null && (coin.expiresAt?.getTime() ?? 0) > freshUntil &&
    Number.isSafeInteger(coin.value) && BigInt(coin.value) >= POOL_RESERVE_SATS && coin.script === script &&
    coin.assets?.length === 1 && coin.assets[0].assetId === descriptor.shareAssetId && coin.assets[0].amount === supply)
  if (lots.length !== 1) throw new RetirementError('Waiting for all LPs to withdraw. The founder wallet must hold all shares in one fresh output before closing.')
  const point = ({ txid, vout }: Point) => ({ txid, vout })
  return { activation: PAIRED_ACTIVATION, heads: [point(first.coin), point(second.coin)], lot: point(lots[0]),
    supply: String(supply), equity: String(first.state.navSats + second.state.navSats), carrier: lots[0].value, address }
}

function approvedStage(client: arkade.Arkade, descriptor: PoolGameDescriptor, review: Review, stage: PoolBootstrapStage) {
  const tx = Transaction.fromPSBT(base64.decode(stage.arkTx))
  const output = tx.getOutput(0)
  const extension = tx.getOutput(1), anchor = tx.getOutput(2)
  const ext = Extension.fromTx(tx)
  const packet = ext.getPacketByType(LIQUIDITY_ORDER_PACKET)?.serialize()
  const order = packet && decodeLiquidityOrder(packet)
  const script = hex.encode(ArkAddress.decode(review.address).pkScript)
  const group = ext.getAssetPacket()?.groups
  const share = group?.length === 1 && group[0]
  const supply = BigInt(review.supply)
  if (tx.id !== stage.arkTxid || tx.inputsLength !== 1 || tx.outputsLength !== 3 ||
      stage.inputOutpoints.length !== 1 || !same(stage.inputOutpoints[0], review.lot) ||
      !order || order.kind !== 'withdraw' || order.amount !== supply || order.minimum !== BigInt(review.equity) ||
      '5120' + hex.encode(order.payout) !== script || script !== descriptor.operatorPayoutPkScript ||
      output.amount !== BigInt(review.carrier) || !output.script ||
      hex.encode(output.script) !== hex.encode(liquidityOrderContract(client, descriptor).pkScript) ||
      extension.amount !== 0n || !extension.script || !Extension.isExtension(extension.script) ||
      anchor.amount !== 0n || !anchor.script || hex.encode(anchor.script) !== hex.encode(P2A.script) ||
      !share || share.assetId?.toString() !== descriptor.shareAssetId || share.controlAsset ||
      share.inputs.length !== 1 || share.inputs[0].vin !== 0 || share.inputs[0].amount !== supply ||
      share.outputs.length !== 1 || share.outputs[0].vout !== 0 || share.outputs[0].amount !== supply) {
    throw new RetirementError('The saved retirement does not match the confirmed share withdrawal.')
  }
  return order
}

async function inspect(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor, saved: Saved) {
  const order = approvedStage(client, descriptor, saved.review, saved.stage)
  const proof = await recoverLiquidityOutcome(client, descriptor, saved.id)
  const base = { ...saved.review, orderTxid: saved.id, expiresAt: order.expires * 1000 }
  if (proof) {
    if (proof.refunded ? proof.memberShares !== BigInt(saved.review.supply) : proof.memberShares !== 0n) {
      throw new RetirementError('The indexed withdrawal does not account for all saved shares.')
    }
    if (!proof.refunded) {
      const retirement = await readRetiredPoolActivity(client, descriptor).catch(() => undefined)
      if (retirement?.burnTxid !== proof.txid || retirement.sharesBurned !== saved.review.supply ||
          BigInt(retirement.finalWithdrawalSats) + BigInt(saved.review.carrier) !== proof.memberSats) {
        return { ...base, status: 'pending' as const }
      }
    }
    return { ...base, status: proof.refunded ? 'refunded' as const : 'retired' as const,
      txid: proof.txid, returnedSats: String(proof.memberSats) }
  }
  if (saved.outcome) throw new RetirementError('The saved withdrawal result is waiting for its index record.')
  const funded = saved.stage.confirmed || await verifyPoolWalletStage(wallet, saved.stage)
  const expired = Date.now() >= base.expiresAt
  return { ...base, status: funded ? expired ? 'refundable' as const : 'pending' as const
    : expired && !saved.stage.submitted ? 'expired' as const : 'funding' as const }
}

export function createRetirementRoutes(wallet: Wallet, db: SQLExecutor,
  beacon: Pick<BeaconService, 'descriptor'> & Partial<Pick<BeaconService, 'checkProvider'>>, work: AdminWork,
  fence: (freeze: boolean) => Promise<void> | void = () => {}) {
  const router = Router()
  const path = '/api/admin/beacon/retirement'
  let busy = false

  router.get(path, work.handle(async (_req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const { client, descriptor } = await connect(wallet, beacon)
      try {
        const saved = await load(db)
        if (saved) {
          const current = await inspect(wallet, client, descriptor, saved)
          if (current.status !== 'refunded' || saved.outcome !== 'refunded') {
            res.json({ ...current, recorded: saved.outcome === 'retired', revision: revision(current) })
            return
          }
        }
        const review = await reviewPool(wallet, client, descriptor)
        res.json({ ...review, status: 'ready', revision: revision(review) })
      } finally { await client.dispose() }
    } catch (error) {
      res.json({ status: 'unavailable', reason: error instanceof RetirementError ? error.message : 'The indexed retirement state is unavailable.' })
    }
  }))

  router.post(path, work.handle(async (req, res) => {
    res.set('Cache-Control', 'no-store')
    const { action, revision: expected } = req.body ?? {}
    if (!['retire', 'resume', 'refund', 'discard'].includes(action) || typeof expected !== 'string' || !ID.test(expected)) {
      res.status(400).json({ error: 'Refresh and confirm the exact retirement terms.' })
      return
    }
    if (busy) {
      res.status(409).json({ error: 'A retirement request is already in progress.' })
      return
    }
    busy = true
    try {
      const { client, descriptor } = await connect(wallet, beacon)
      try {
        let saved = await load(db)
        if (action === 'retire') {
          const previous = saved
          if (previous && (await inspect(wallet, client, descriptor, previous)).status !== 'refunded') {
            throw new RetirementError('Check the existing retirement before starting another.')
          }
          await fence(true)
          try {
            const review = await reviewPool(wallet, client, descriptor)
            if (revision(review) !== expected) throw new RetirementError('The pool terms changed. Review the current equity and shares.')
            await stageLiquidityOrder(wallet, client, descriptor, 'withdraw', BigInt(review.supply), BigInt(review.equity), async stage => {
              approvedStage(client, descriptor, review, stage)
              if (!saved || saved === previous) {
                const row = await db.get<Row>(`INSERT INTO beacon_pair_retirement(slot,id,review,stage,outcome) VALUES (1,?,?,?,NULL)
                  ON CONFLICT(slot) DO UPDATE SET id=excluded.id, review=excluded.review, stage=excluded.stage, outcome=NULL
                  WHERE beacon_pair_retirement.id=? RETURNING id,review,stage,outcome`,
                [stage.arkTxid, JSON.stringify(review), JSON.stringify(stage), previous?.id ?? null])
                if (!row) throw new RetirementError('A different retirement is saved. Refresh status.')
              } else {
                const row = await db.get<Row>('UPDATE beacon_pair_retirement SET stage=? WHERE id=? RETURNING id,review,stage,outcome',
                  [JSON.stringify(stage), saved.id])
                if (!row || row.id !== stage.arkTxid) throw new RetirementError('The retirement funding changed.')
              }
              saved = { id: stage.arkTxid, review, stage, outcome: null }
            }, ORDER_LIFETIME, review.lot)
          } finally {
            if (saved === previous) await fence(false)
            // Staging holds the same share input until its call exits.
            else if (saved && !saved.stage.confirmed) reserve(wallet, saved.stage.inputOutpoints)
          }
        } else {
          if (!saved) throw new RetirementError('No retirement is saved.')
          const current = await inspect(wallet, client, descriptor, saved)
          if (revision(current) !== expected) throw new RetirementError('The retirement status changed. Refresh before continuing.')
          if (action === 'discard' && current.status === 'expired') {
            await db.run('DELETE FROM beacon_pair_retirement WHERE id=?', [saved.id])
            release(wallet)
            await fence(false)
            res.json({ status: 'discarded' })
            return
          }
          if (action === 'refund' && current.status === 'refundable') {
            await refundLiquidityOrder(client, descriptor, saved.id)
          } else if (action === 'resume' && current.status === 'funding' && (saved.stage.submitted || current.expiresAt > Date.now())) {
            reserve(wallet, saved.stage.inputOutpoints)
            const id = saved.id
            saved.stage = await submitPoolWalletStage(wallet, saved.stage, async stage => {
              const next = await db.get<Row>('UPDATE beacon_pair_retirement SET stage=? WHERE id=? RETURNING id,review,stage,outcome',
                [JSON.stringify(stage), id])
              if (!next) throw new RetirementError('The saved retirement changed.')
            })
            release(wallet)
          } else if (action !== 'resume' || !['retired', 'refunded', 'pending', 'refundable', 'funding'].includes(current.status)) {
            throw new RetirementError('That action is unavailable for the current retirement state.')
          }
        }
        if (!saved) throw new RetirementError('The retirement was not recorded.')
        const current = await inspect(wallet, client, descriptor, saved)
        if (current.status === 'retired' && !saved.outcome) {
          const coins = await wallet.getSpendableVtxos({ requireSynced: true, withRecoverable: false, genericallySpendableOnly: true })
          const amounts = [2n * POOL_RESERVE_SATS, BigInt(current.returnedSats)]
          if (!amounts.every((amount, vout) => coins.some(c => c.txid === current.txid && c.vout === vout &&
              c.script === descriptor.operatorPayoutPkScript && BigInt(c.value) === amount && !c.assets?.length &&
              !isVtxoSpent(c) && !c.isSwept && !c.isUnrolled))) {
            throw new RetirementError('Waiting for both withdrawal outputs in the operator wallet. Check again shortly.')
          }
        }
        if (current.status === 'retired' || current.status === 'refunded') {
          await db.run('UPDATE beacon_pair_retirement SET outcome=? WHERE id=?', [current.status, saved.id])
          release(wallet)
          if (current.status === 'refunded') await fence(false)
        }
        res.json({ ...current, recorded: current.status === 'retired', revision: revision(current) })
      } finally { await client.dispose() }
    } catch (error) {
      res.status(error instanceof RetirementError ? 409 : 503)
        .json({ error: error instanceof RetirementError ? error.message : 'Retirement needs reconciliation. Refresh to check the original withdrawal.' })
    } finally { busy = false }
  }))
  return router
}
