import { json, Router, type RequestHandler } from 'express'
import { AdminWork } from '../shutdown.js'
import { createDuelRoutes } from './duels.js'
import { PoolError, type PoolService } from '../pool/service.js'
import type { BeaconService } from './service.js'
import { TABLE_RESPONSE_TIMEOUT_MS, INDEX_RESPONSE_TIMEOUT_MS, waitForRead } from '../pool/reads.js'
import { directRouting, type BeaconRoutePool } from './direct-routing.js'
import { RetirementError } from './retire.js'

export function createBeaconRoutes(beacon: BeaconRoutePool, games?: BeaconRoutePool[]): Router {
  const router = Router()
  const direct = directRouting(beacon, games)
  mountGames(router, direct)
  router.get('/api/beacon', async (_req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      const { primary, games } = await waitForRead(direct.table(), TABLE_RESPONSE_TIMEOUT_MS)
      res.json({ ...primary, games })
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

export function createBeaconAdminRoutes(pool: Pick<PoolService, 'bootstrap' | 'bootstrapStatus'> & Partial<Pick<PoolService, 'bootstrapReview' | 'archiveRetired'>>, beacon: AdminBeacon,
  work = new AdminWork(), games?: BeaconService[]): Router {
  const router = Router()
  const control = games && (beacon as BeaconService).attachGames(games)
  let changing = false
  if (control && games) {
    const retirement = (confirm?: 'retire' | 'archive') => work.handle(async (req, res) => {
      res.set('Cache-Control', 'no-store')
      if (changing) { res.status(409).json({ error: 'Pool change in progress.' }); return }
      const { controlAssetId, revision, retirementTxid } = req.body ?? {}
      const valid = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
      if (confirm && (req.body?.confirm !== confirm || !valid(revision) ||
          typeof controlAssetId !== 'string' || !/^[a-f0-9]{68}$/.test(controlAssetId) ||
          (confirm === 'archive' && !valid(retirementTxid)))) {
        res.status(400).json({ error: 'Review the current pool and confirm this action.' })
        return
      }
      changing = true
      try {
        const action = confirm ? { confirm, controlAssetId, revision, retirementTxid } : undefined
        const result = await (beacon as BeaconService).retireFounder(games, action, pool.archiveRetired?.bind(pool))
        if (confirm === 'archive' && result.status !== 'archived') throw new RetirementError('Retirement is not confirmed.')
        res.status(result.status === 'pending' ? 202 : 200).json(result)
      } catch (error) {
        if (error instanceof RetirementError) res.status(409).json({ error: error.message })
        else res.status(503).json({ error: 'Could not verify retirement. Check the original order again before retrying.' })
      } finally { changing = false }
    })
    router.get('/api/admin/beacon/retire', retirement())
    router.post('/api/admin/beacon/retire', retirement('retire'))
    router.post('/api/admin/beacon/archive', retirement('archive'))
  }
  if (control) router.post('/api/admin/beacon/scale', work.handle(async (req, res) => {
    if (changing) { res.status(409).json({ error: 'Pool change in progress.' }); return }
    changing = true
    try {
      if (await pool.bootstrapStatus() !== 'ready') {
        res.status(409).json({ error: 'Activate a treasury before changing capacity.' })
        return
      }
      res.json(await control.change(req.body?.mode, req.body?.lane))
    } catch (error) {
      res.status(error instanceof RangeError ? 400 : 409).json({ error: 'Capacity change unavailable.' })
    } finally { changing = false }
  }))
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
      const slots = games && await Promise.all(games.map(async game => {
        const executor = game.executorStatus()
        try {
          const slot = await game.state(true)
          if (!slot.snapshot) return { ...slot, executor }
          const [proofRecovery, settlementAttempts] = await Promise.all([
            game.proofRecovery(slot.snapshot, slot.descriptor?.beacon.drand), game.settlementAttempts(slot.snapshot),
          ])
          return { ...slot, executor, proofRecovery, settlementAttempts }
        } catch { return { status: 'unavailable', snapshot: null, executor } }
      }))
      res.json({ ...state, status, bootstrapStatus, ...review, executor: beacon.executorStatus(), proofRecovery, settlementAttempts,
        ...(control && { scale: (await control.ready()).status(), games: slots }) })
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
    if (changing) { res.status(409).json({ error: 'Pool change in progress.' }); return }
    try {
      const setup = req.body?.beacon
      if (games && setup?.partialFill !== 1 && await pool.bootstrapStatus() === 'unconfigured') {
        res.status(409).json({ error: 'New Elastic pools require the partial withdrawal covenant.' })
        return
      }
      if (games && (setup?.elasticDirect !== 1 || setup.drand !== 'evmnet')) {
        res.status(409).json({ error: 'Create an Elastic treasury with four game vaults and drand evmnet.' })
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
