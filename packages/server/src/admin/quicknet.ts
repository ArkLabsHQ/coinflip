import { Router } from 'express'
import { createHash } from 'node:crypto'
import { arkade, ArkAddress, buildOffchainTx, isVtxoSpent, Transaction, type Wallet } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { selectBeaconFunding } from 'arkade-coinflip/beacon-market'
import { quicknetCheck } from 'arkade-coinflip/dist/quicknet-check.js'
import {
  poolInputPolicy, signPoolWalletStage, submitPoolWalletStage, verifyPoolWalletStage, type PoolBootstrapStage,
} from 'arkade-coinflip/dist/pool-game-vault.js'
import { observeKeeperSubmissions, rejectedQuicknetCheck } from 'arkade-coinflip/dist/beacon-recovery.js'
import { traceKeeperSubmit } from '../beacon/submit-trace.js'
import { operatorUrl } from '../wallet.js'
import type { SQLExecutor } from '../db.js'
import type { AdminWork } from '../shutdown.js'
import type { BeaconService } from '../beacon/service.js'
import type { Drand } from '../beacon/proof.js'

type Check = ReturnType<typeof quicknetCheck>
type Saved = { id: string; address: string; stage: string }
type CheckFunding = PoolBootstrapStage & { drand?: Drand; rejection?: ReturnType<typeof rejectedQuicknetCheck> }
type Action = 'run' | 'retry' | 'refund'
class CheckError extends Error {}

const holds = new WeakMap<Wallet, Awaited<ReturnType<Wallet['reserveVtxos']>>>()
function reserve(wallet: Wallet, points: PoolBootstrapStage['inputOutpoints']) {
  const previous = holds.get(wallet)
  if (!previous) {
    holds.set(wallet, wallet.reserveVtxos(points))
    return
  }
  if (previous.outpoints.length !== points.length || previous.outpoints.some(({ txid, vout }, i) =>
    txid !== points[i].txid || vout !== points[i].vout)) {
    throw new CheckError('The check funding inputs changed. Check the original volume.')
  }
}
function release(wallet: Wallet) {
  holds.get(wallet)?.release()
  holds.delete(wallet)
}
function load(db: SQLExecutor) {
  return db.get<Saved>('SELECT id, address, stage FROM beacon_operator_check WHERE slot=1')
}

export async function restoreCheckHold(wallet: Wallet, db: SQLExecutor) {
  try {
    const saved = await load(db)
    if (!saved) return
    const stage = JSON.parse(saved.stage) as PoolBootstrapStage
    if (!stage.confirmed) reserve(wallet, stage.inputOutpoints)
  } catch {
    // Keep an unrelated vault's renewal and settlement running. The check
    // must reload its saved stage and reserve the exact inputs before sending.
    console.warn('Cannot restore beacon check reservations. Inspect the check in the operator console.')
  }
}

async function prepare(wallet: Wallet, client: arkade.Arkade, check: Check, recipient: Uint8Array) {
  const coins = await wallet.getSpendableVtxos({ requireSynced: true, withRecoverable: false, genericallySpendableOnly: true })
  const expiry = Date.now() + (poolInputPolicy(client).minTTL + 120) * 1000
  const inputs = selectBeaconFunding(coins.filter(c => !c.assets?.length && !isVtxoSpent(c) && !c.isSwept && !c.isUnrolled &&
    c.expiresAtHeight === undefined && c.expiresAt && c.expiresAt.getTime() >= expiry), check.amount)
  if (!inputs.length) throw new CheckError('The check needs 1,000 fresh, asset-free sats and spendable change. Refresh the operator wallet.')
  const change = inputs.reduce((sum, coin) => sum + coin.value, 0) - check.amount
  const outputs = [{ script: ArkAddress.decode(check.address).pkScript, amount: BigInt(check.amount) }]
  if (change) outputs.push({ script: recipient, amount: BigInt(change) })
  const built = buildOffchainTx(inputs.map(({ txid, vout, value, tapTree, forfeitTapLeafScript }) =>
    ({ txid, vout, value, tapTree, tapLeafScript: forfeitTapLeafScript })), outputs, client.checkpoint)
  reserve(wallet, inputs.map(({ txid, vout }) => ({ txid, vout })))
  return signPoolWalletStage(wallet, built)
}

function rejectionDetail(value: CheckFunding['rejection']) {
  if (value?.kind !== 'unsupported-proof') return
  const { candidateTxid, position, observedAt, rayId } = value
  if (typeof candidateTxid !== 'string' || !/^[a-f0-9]{64}$/.test(candidateTxid) ||
      !Number.isSafeInteger(position) || position < 0 || position > 99999999 ||
      !Number.isSafeInteger(observedAt) || observedAt <= 0 ||
      (rayId !== undefined && (typeof rayId !== 'string' || !/^[a-f0-9]{16}$/.test(rayId)))) return
  return { kind: value.kind, candidateTxid, position, observedAt, rayId }
}

function checkView(check: Check, drand: Drand, status: string, saved?: Saved, txid?: string, fundedAt?: number) {
  const { address, amount, round } = check
  return { address, amount, round, ...(drand && { drand }), status, txid, fundedAt, expiresAt: fundedAt && fundedAt + 900_000,
    outpoint: saved && status !== 'ready' ? saved.id + ':0' : undefined,
    revision: createHash('sha256').update(JSON.stringify([address, saved?.id, status])).digest('hex'),
  }
}

async function inspect(wallet: Wallet, check: Check, drand: Drand, saved: Saved | undefined, cutoff: number) {
  const { address, amount } = check
  const view = (status: string, txid?: string, fundedAt?: number) => checkView(check, drand, status, saved, txid, fundedAt)
  if (!saved) return view('ready')
  const stage = JSON.parse(saved.stage) as CheckFunding
  const tx = Transaction.fromPSBT(base64.decode(stage.arkTx))
  if (saved.address !== address || tx.id !== saved.id || tx.id !== stage.arkTxid ||
      tx.getOutput(0).amount !== BigInt(amount) ||
      hex.encode(tx.getOutput(0).script!) !== hex.encode(ArkAddress.decode(address).pkScript)) {
    throw new CheckError('The saved check does not match this wallet and operator. Check the original volume.')
  }
  if (!stage.confirmed && !await verifyPoolWalletStage(wallet, stage)) return view('funding')
  const result = await check.inspect({ txid: saved.id, vout: 0 })
  const at = result.fundedAt
  if (result.status === 'verified') {
    if (at === undefined || !Number.isSafeInteger(at) || at > Date.now()) return view('pending', result.txid)
    if (at <= cutoff || Date.now() - at > 900_000) return view('expired', result.txid, at)
  }
  const rejection = result.status === 'funded' && rejectionDetail(stage.rejection)
  return { ...view(result.status, result.txid, at), ...(rejection && { rejection }) }
}

export function createQuicknetRoutes(wallet: Wallet, db: SQLExecutor, work: AdminWork,
  beacon: Pick<BeaconService, 'checkProvider' | 'checkCutoff'> & Partial<Pick<BeaconService, 'checkCutoffFor'>>) {
  const router = Router()
  let busy = false
  async function run(selection: unknown, action?: Action, revision?: string) {
    if (!['mutinynet', 'regtest'].includes(wallet.network.name ?? '')) throw new CheckError('Only MutinyNet and regtest support this check.')
    if (selection !== undefined && selection !== 'evmnet' && selection !== 'quicknet') throw new CheckError('Unsupported drand chain.')
    const desired: Drand = selection === 'evmnet' || (selection === undefined && wallet.network.name === 'mutinynet') ? 'evmnet' : undefined
    const provider = observeKeeperSubmissions(beacon.checkProvider,
      (send, capture) => traceKeeperSubmit(operatorUrl, send, capture))
    const info = await provider.getInfo()
    if (info.network !== wallet.network.name) throw new CheckError('Wallet and operator networks differ.')
    const client = await arkade.Arkade.connect({ arkade: { getInfo: async () => info,
      submitTx: provider.submitTx.bind(provider), finalizeTx: provider.finalizeTx.bind(provider) },
      indexer: wallet.indexerProvider, network: wallet.network })
    try {
      const recipient = ArkAddress.decode(await wallet.getAddress()).pkScript
      const desiredCheck = quicknetCheck(client, hex.encode(recipient), desired)
      let saved = await load(db)
      let drand: Drand = saved ? (JSON.parse(saved.stage) as CheckFunding).drand : desired
      if (drand !== undefined && drand !== 'evmnet') throw new CheckError('The saved check has an invalid drand chain.')
      let check = drand === desired ? desiredCheck : quicknetCheck(client, hex.encode(recipient), drand)
      const read = () => inspect(wallet, check, drand, saved, beacon.checkCutoffFor?.(drand) ?? beacon.checkCutoff)
      let current = await read()
      if (drand !== desired && ['verified', 'expired', 'refunded'].includes(current.status)) {
        current = checkView(desiredCheck, desired, 'ready', saved)
      }
      if (!action) return current
      if (current.revision !== revision) throw new CheckError('This check has changed. Refresh before confirming.')
      if (action === 'run') {
        if (!['ready', 'expired', 'refunded'].includes(current.status)) throw new CheckError('Finish the existing check first.')
        if (holds.has(wallet)) throw new CheckError('The previous check still has reserved inputs. Refresh its status.')
        try {
          drand = desired
          check = desiredCheck
          const stage = { ...await prepare(wallet, client, check, recipient), ...(drand && { drand }) }
          const next = await db.get<Saved>(`INSERT INTO beacon_operator_check(slot,id,address,stage) VALUES (1,?,?,?)
            ON CONFLICT(slot) DO UPDATE SET id=excluded.id, address=excluded.address, stage=excluded.stage
            WHERE beacon_operator_check.id=? RETURNING id,address,stage`,
          [stage.arkTxid, check.address, JSON.stringify(stage), saved?.id ?? null])
          if (!next) throw new CheckError('Another check was started. Refresh status.')
          saved = next
        } catch (error) { release(wallet); throw error }
      } else if (current.status !== 'funded' && !(action === 'retry' && current.status === 'funding')) {
        throw new CheckError('Refresh and wait for an unspent check output.')
      }
      if (!saved) throw new CheckError('No check funding to resume.')
      const { id } = saved
      let stage = JSON.parse(saved.stage) as CheckFunding
      if (!stage.confirmed) {
        reserve(wallet, stage.inputOutpoints)
        stage = await submitPoolWalletStage(wallet, stage, async next => {
          const updated = await db.get<Saved>('UPDATE beacon_operator_check SET stage=? WHERE slot=1 AND id=? RETURNING id,address,stage',
            [JSON.stringify(next), id])
          if (!updated) throw new CheckError('The saved funding changed. Refresh the check.')
          saved = updated
        })
      }
      release(wallet)
      let issue: string | undefined
      let rejection: CheckFunding['rejection']
      try {
        await check.submit({ txid: id, vout: 0 }, action === 'refund' ? 'refund' : 'check')
      } catch (error) {
        if (action !== 'refund' && drand === undefined) rejection = rejectedQuicknetCheck(error)
        if (!rejection) issue = action === 'refund' ? 'Refund not confirmed. Refresh to check the original output.'
          : 'The operator did not confirm the proof. Retry this check or refund the same 1,000 sats.'
      }
      if (rejection || stage.rejection) {
        const updated = await db.get<Saved>('UPDATE beacon_operator_check SET stage=? WHERE slot=1 AND id=? AND stage=? RETURNING id,address,stage',
          [JSON.stringify({ ...stage, rejection }), id, saved.stage])
        if (!updated) throw new CheckError('The saved check changed. Refresh its status.')
        saved = updated
      }
      const result = await read()
      return result.status === 'funded' && issue ? { ...result, issue } : result
    } finally { await client.dispose() }
  }

  const endpoint = '/api/admin/quicknet'
  router.get(endpoint, work.handle(async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try { res.json(await run(req.query.drand)) }
    catch (error) { res.status(503).json({ error: error instanceof CheckError ? error.message : 'Cannot verify the check status. Refresh shortly.' }) }
  }))
  router.post(endpoint, work.handle(async (req, res) => {
    res.set('Cache-Control', 'no-store')
    if (!req.is('application/json')) { res.status(415).json({ error: 'JSON required.' }); return }
    const { action, revision } = req.body ?? {}
    if (!['run', 'retry', 'refund'].includes(action) || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) ||
        Object.keys(req.body).length !== 2) { res.status(400).json({ error: 'Invalid check request.' }); return }
    if (busy) { res.status(409).json({ error: 'A check is already in progress.' }); return }
    busy = true
    try { res.json(await run(req.query.drand, action, revision)) }
    catch (error) {
      if (error instanceof CheckError) res.status(409).json({ error: error.message })
      else res.status(503).json({ error: 'Check incomplete. Refresh to recover the original funding before retrying.' })
    } finally { busy = false }
  }))
  return router
}
