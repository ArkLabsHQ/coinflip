import { json, Router, type RequestHandler } from 'express'
import { AdminWork } from '../shutdown.js'
import { createDuelRoutes } from './duels.js'
import { PoolError, type PoolService } from '../pool/service.js'
import type { BeaconService } from './service.js'
import { TABLE_RESPONSE_TIMEOUT_MS, INDEX_RESPONSE_TIMEOUT_MS, waitForRead } from '../pool/reads.js'

export function createBeaconRoutes(beacon: Pick<BeaconService, 'state' | 'receipt' | 'activity' | 'retirement'> & Partial<Pick<BeaconService, 'directAdmission'>>): Router {
  const router = Router()
  router.post('/api/beacon/direct', json({ limit: '4kb', inflate: false }), async (req, res) => {
    res.set('Cache-Control', 'no-store')
    let sent = false
    try {
      if (!beacon.directAdmission) throw new Error('Unavailable')
      const txid = await beacon.directAdmission(req.body, () => { sent = true })
      res.json({ status: 'accepted', txid })
    } catch {
      // A transport failure after submit is ambiguous. Never leak signed
      // transactions, relay signatures or the provider's raw error metadata.
      if (sent) res.status(202).json({ status: 'checking' })
      else res.status(409).json({ status: 'not-submitted' })
    }
  })
  router.use(createDuelRoutes())
  router.get('/api/beacon', async (_req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      res.json(await waitForRead(beacon.state(), TABLE_RESPONSE_TIMEOUT_MS))
    } catch {
      res.status(503).json({ error: 'Beacon table is unavailable' })
    }
  })
  router.get('/api/beacon/activity', async (_req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      res.json(await waitForRead(beacon.activity(), INDEX_RESPONSE_TIMEOUT_MS))
    } catch {
      res.status(503).json({ error: 'Pool history is incomplete. Retry after the index updates.' })
    }
  })
  router.get('/api/beacon/retirement', async (_req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const report = await waitForRead(beacon.retirement(), INDEX_RESPONSE_TIMEOUT_MS)
      if (report) res.json(report)
      else res.status(404).json({ error: 'Pool is not retired' })
    } catch {
      res.status(503).json({ error: 'Pool retirement has not been verified' })
    }
  })
  router.get('/api/beacon/receipts/:orderTxid', createReceiptRoute(id => beacon.receipt(id)))
  return router
}

export function createReceiptRoute(lookup: BeaconService['receipt']): RequestHandler<{ orderTxid: string }> {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store')
    const orderTxid = req.params.orderTxid
    if (!/^[\da-f]{64}$/i.test(orderTxid)) {
      res.status(400).json({ error: 'Invalid order transaction ID' })
      return
    }
    try {
      res.json(await waitForRead(lookup(orderTxid.toLowerCase()), INDEX_RESPONSE_TIMEOUT_MS))
    } catch {
      res.status(503).json({ error: 'Receipt lookup is unavailable' })
    }
  }
}

export function createBeaconAdminRoutes(pool: Pick<PoolService, 'bootstrap' | 'bootstrapStatus'> & Partial<Pick<PoolService, 'bootstrapReview'>>, beacon: Pick<BeaconService, 'state' | 'executorStatus' | 'proofRecovery' | 'settlementAttempts' | 'resumeAdmissions'>,
  work = new AdminWork(), directOnly = false): Router {
  const router = Router()
  router.get('/api/admin/beacon', work.handle(async (_req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const bootstrapStatus = await pool.bootstrapStatus()
      const state = await beacon.state(true)
      const status = bootstrapStatus === 'creating' || bootstrapStatus === 'unknown' ? 'initializing' : state.status
      const [proofRecovery, settlementAttempts] = await Promise.all([
        beacon.proofRecovery(state.snapshot, state.descriptor?.beacon.drand), beacon.settlementAttempts(state.snapshot),
      ])
      const review = status === 'initializing' ? await pool.bootstrapReview?.() : undefined
      res.json({ ...state, status, bootstrapStatus, ...review, executor: beacon.executorStatus(), proofRecovery, settlementAttempts })
    } catch {
      res.status(503).json({ error: 'Beacon setup status is unavailable' })
    }
  }))
  router.post('/api/admin/beacon/resume', work.handle(async (req, res) => {
    try {
      if (await beacon.resumeAdmissions(req.body?.quicknetCheck)) {
        res.json({ resumed: true })
      } else {
        res.status(409).json({ error: 'Use a paused, idle checked vault and a proof funded after the latest rejection and keeper restart.' })
      }
    } catch {
      res.status(503).json({ error: 'Could not verify a recent beacon check. Confirm the funding outpoint and indexed proof.' })
    }
  }))
  router.post('/api/admin/beacon/bootstrap', work.handle(async (req, res) => {
    try {
      if (directOnly && req.body?.beacon?.directAdmission !== 1 &&
          await pool.bootstrapStatus() === 'unconfigured') {
        res.status(409).json({ error: 'Open the Direct pool to create a direct-admission vault.' })
        return
      }
      await pool.bootstrap(req.body)
      res.json(await beacon.state(true))
    } catch (error) {
      res.status(error instanceof PoolError ? error.status : 503)
        .json({ error: error instanceof PoolError ? error.message : 'Beacon setup is unavailable' })
    }
  }))
  return router
}
