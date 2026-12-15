import { json, Router, type RequestHandler } from 'express'
import { AdminWork } from '../shutdown.js'
import { createDuelRoutes } from './duels.js'
import { PoolError, type PoolService } from '../pool/service.js'
import type { BeaconService } from './service.js'
import { TABLE_RESPONSE_TIMEOUT_MS, INDEX_RESPONSE_TIMEOUT_MS, waitForRead } from '../pool/reads.js'
import { directRouting, type BeaconRoutePool } from './direct-routing.js'

export function createBeaconRoutes(beacon: BeaconRoutePool, peer?: BeaconRoutePool, games?: BeaconService[], withdrawalsOnly = false): Router {
  const router = Router()
  const direct = directRouting(beacon, peer, games)
  if (withdrawalsOnly) {
    router.post('/api/beacon/direct', (_req, res) => res.status(409).json({ status: 'not-submitted' }))
    router.post('/api/beacon/route', (_req, res) => res.status(409).json({ error: 'This pool only accepts withdrawals.' }))
  } else mountGames(router, direct)
  router.get('/api/beacon', async (_req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const { primary, peer, games } = await waitForRead(direct.table(), TABLE_RESPONSE_TIMEOUT_MS)
      res.json({ ...primary, peer, games, ...(withdrawalsOnly && { withdrawalsOnly: true }) })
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
  router.get('/api/beacon/receipts/:orderTxid', createReceiptRoute(direct.receipt))
  return router
}

function mountGames(router: Router, direct: ReturnType<typeof directRouting>) {
  router.use(createDuelRoutes())
  // All game vaults use the same arkd. One slow or ambiguous submit clears the hint.
  const fastAdmissions: number[] = []
  const now = () => performance.now()
  router.post('/api/beacon/route', json({ limit: '1kb', inflate: false }), async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const controlAssetId = await waitForRead(direct.choose(req.body?.stakeSats, req.body?.code), TABLE_RESPONSE_TIMEOUT_MS)
      if (controlAssetId) res.json({ controlAssetId,
        ...(fastAdmissions.length === 3 && now() - fastAdmissions[0] <= 300_000 && { shortDraw: true }) })
      else res.status(409).json({ error: 'No vault can currently accept this wager' })
    } catch (error) {
      if (error instanceof RangeError) res.status(400).json({ error: 'Invalid wager terms' })
      else res.status(503).json({ error: 'Wager routing is unavailable' })
    }
  })
  router.post('/api/beacon/direct', json({ limit: '4kb', inflate: false }), async (req, res) => {
    res.set('Cache-Control', 'no-store')
    let sent = false
    const started = now()
    try {
      const pool = await direct.admissionPool(req.body?.controlAssetId)
      if (!pool?.directAdmission) throw new Error('Unavailable')
      const durations: string[] = []
      let prior = started
      const txid = await pool.directAdmission(req.body, () => { sent = true }, phase => {
        const time = now()
        durations.push(phase + ';dur=' + (time - prior).toFixed(1))
        prior = time
      })
      const end = now()
      if (durations.length) res.set('Server-Timing', durations.join(', '))
      if (sent && end - started <= 1500) {
        fastAdmissions.push(end)
        if (fastAdmissions.length > 3) fastAdmissions.shift()
      } else fastAdmissions.length = 0
      res.json({ status: 'accepted', txid })
    } catch {
      // A transport failure after submit is ambiguous. Never leak signed
      // transactions, relay signatures or the provider's raw error metadata.
      if (sent) {
        fastAdmissions.length = 0
        res.status(202).json({ status: 'checking' })
      }
      else res.status(409).json({ status: 'not-submitted' })
    }
  })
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

type AdminBeacon = Pick<BeaconService, 'state' | 'executorStatus' | 'proofRecovery' | 'settlementAttempts' | 'resumeAdmissions'>

export function createBeaconAdminRoutes(pool: Pick<PoolService, 'bootstrap' | 'bootstrapStatus'> & Partial<Pick<PoolService, 'bootstrapReview'>>, beacon: AdminBeacon,
  work = new AdminWork(), directOnly = false, peer?: AdminBeacon & Pick<BeaconService, 'descriptor'>, games?: BeaconService[]): Router {
  const router = Router()
  const control = games && (beacon as BeaconService).attachGames(games)
  if (control) router.post('/api/admin/beacon/scale', work.handle(async (req, res) => {
    try {
      if (await pool.bootstrapStatus() !== 'ready') {
        res.status(409).json({ error: 'Activate a treasury before changing capacity.' })
        return
      }
      res.json(await control.change(req.body?.mode, req.body?.lane))
    } catch (error) {
      res.status(error instanceof RangeError ? 400 : 409).json({ error: 'Capacity change unavailable.' })
    }
  }))
  router.get('/api/admin/beacon', work.handle(async (_req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const bootstrapStatus = await pool.bootstrapStatus()
      const state = await beacon.state(true)
      const status = bootstrapStatus === 'creating' || bootstrapStatus === 'unknown' ? 'initializing' : state.status
      const peerState = peer && state.descriptor?.beacon.pairedDirect === 1 ? peer.state(true) : undefined
      const [proofRecovery, settlementAttempts, secondary] = await Promise.all([
        beacon.proofRecovery(state.snapshot, state.descriptor?.beacon.drand), beacon.settlementAttempts(state.snapshot),
        peerState?.catch(() => undefined),
      ])
      const review = status === 'initializing' ? await pool.bootstrapReview?.() : undefined
      const slots = games && await Promise.all(games.map(async game => ({
        ...await game.state(true).catch(() => ({ status: 'unavailable', snapshot: null })), executor: game.executorStatus(),
      })))
      res.json({ ...state, status, bootstrapStatus, ...review, executor: beacon.executorStatus(), proofRecovery, settlementAttempts,
        ...(control && { scale: (await control.ready()).status(), games: slots }),
        ...(secondary && peer && { peer: { ...secondary, executor: peer.executorStatus() } }) })
    } catch {
      res.status(503).json({ error: 'Beacon setup status is unavailable' })
    }
  }))
  router.post('/api/admin/beacon/resume', work.handle(async (req, res) => {
    try {
      const control = req.body?.controlAssetId
      let target: AdminBeacon = beacon
      if (control !== undefined) {
        if (typeof control !== 'string' || !/^[a-f0-9]{68}$/.test(control)) {
          res.status(400).json({ error: 'Invalid vault control asset' })
          return
        }
        const index = games && (await Promise.all(games.map(g => g.descriptor()))).findIndex(d => d?.controlAssetId === control)
        if (games && index !== undefined && index >= 0) target = games[index]
        else if (peer && (await peer.descriptor())?.controlAssetId === control) target = peer
        else if ((await beacon.state()).descriptor?.controlAssetId !== control) {
          res.status(409).json({ error: 'Vault unavailable' })
          return
        }
      }
      if (await target.resumeAdmissions(req.body?.quicknetCheck)) {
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
      const setup = req.body?.beacon
      if (!!games !== (setup?.elasticDirect === 1)) {
        res.status(409).json({ error: 'Use the Elastic dashboard for four game vaults.' })
        return
      }
      if ((!games && !peer && setup?.pairedDirect === 1) ||
          (peer && setup?.pairedDirect !== 1 && await pool.bootstrapStatus() === 'unconfigured')) {
        res.status(409).json({ error: 'Use the paired Direct dashboard to create a shared pool with two vaults.' })
        return
      }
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
