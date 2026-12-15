import { EventSource } from 'eventsource'
import express from 'express'
import cors from 'cors'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { canProvisionElastic, claimElasticProvision, openGameJournals, openElasticDb, PrimaryDatabaseMissing, type PoolStorage } from './db.js'
import { isElasticBank } from 'arkade-coinflip/dist/pool-protocol.js'
import { openWallet, operatorUrl } from './wallet.js'
import { createQuicknetRoutes, restoreCheckHold } from './admin/quicknet.js'
import { adminAccess } from './admin/access.js'
import { createAdminRoutes, dashboard } from './admin/routes.js'
import { SQLitePoolRepository } from './pool/repository.js'
import { PoolService } from './pool/service.js'
import { makePoolAdapter } from './pool/adapter.js'
import { SQLiteBeaconReceipts } from './beacon/repository.js'
import { OperatorProofGate } from './beacon/operator-proof.js'
import { BeaconService } from './beacon/service.js'
import { createBeaconRoutes, createBeaconAdminRoutes } from './beacon/routes.js'
import { AdminWork, createProcessShutdown } from './shutdown.js'
import { buildFingerprint } from './build-fingerprint.js'

export { OperatorProofGate }
export { SQLiteBeaconReceipts, BEACON_SCHEMA } from './beacon/repository.js'
export { BeaconService, type BeaconPublicState, type BeaconReceiptState } from './beacon/service.js'
export { createBeaconRoutes, createBeaconAdminRoutes } from './beacon/routes.js'
export { PoolService, PoolError } from './pool/service.js'
export { SQLitePoolRepository, POOL_SCHEMA } from './pool/repository.js'

const adminHost = process.env.ADMIN_HOST || '127.0.0.1'
const gameIds = ['elastic:a', 'elastic:b', 'elastic:c', 'elastic:d']

async function restoreProofHistory(repo: SQLitePoolRepository, receipts: SQLiteBeaconReceipts,
  id: string, proofs: OperatorProofGate, lifetime: AbortSignal) {
  let retry: NodeJS.Timeout | undefined
  let closed = false
  const stopHistory = () => { closed = true; clearTimeout(retry) }
  const restore = async (delay = 1000) => {
    if (lifetime.aborted) return
    try {
      const saved = await repo.bootstrap()
      const descriptor = saved?.status === 'ready' && saved.descriptor_json ? JSON.parse(saved.descriptor_json) : undefined
      const asset = descriptor?.controlAssetId
      const stored = await receipts.lastRejection()
      const hold = asset ? await receipts.admissionHold(asset) : undefined
      let last = Math.max(stored, hold?.observedAt ?? 0, hold?.rejectedAt ?? 0, hold?.recovery?.rejectedAt ?? 0)
      if (!last && (hold?.failed || hold?.held && descriptor.beacon.admissionProof === 1)) last = Date.now()
      if (last > stored) await receipts.recordRejection(last)
      if (!closed && !lifetime.aborted) proofs.restored(id, last, hold?.failed ? asset : undefined, descriptor?.beacon?.drand)
    } catch (error) {
      if (closed || lifetime.aborted) return
      if (!retry) console.error('Cannot verify proof history for new liquidity', id, error)
      retry = setTimeout(() => { void restore(Math.min(delay * 2, 60_000)) }, delay).unref()
    }
  }
  // Existing vaults can recover while a different lane's proof history is unreadable.
  await restore()
  return stopHistory
}

async function openPool(storage: PoolStorage, proofs: OperatorProofGate, lifetime: AbortSignal) {
  const db = storage.executor
  const repo = new SQLitePoolRepository(db)
  const saved = await repo.bootstrap()
  if (saved?.status === 'ready' && (!saved.descriptor_json || !isElasticBank(JSON.parse(saved.descriptor_json)))) {
    throw new Error('Expected the Elastic treasury in this volume')
  }
  const receipts = new SQLiteBeaconReceipts(db)
  const stopHistory = await restoreProofHistory(repo, receipts, 'elastic', proofs, lifetime)
  const journals: PoolStorage[] = []
  const stopHistories = [stopHistory]
  function closeJournals() {
    for (const stop of stopHistories) stop()
    for (const journal of journals) journal.close()
  }
  let wallet: Awaited<ReturnType<typeof openWallet>> | undefined
  try {
    wallet = await openWallet(db, lifetime)
    lifetime.throwIfAborted()
    const adapter = makePoolAdapter(wallet)
    const pool = new PoolService(repo, adapter, proofs)
    await pool.restoreStartupHolds()
    await restoreCheckHold(wallet, db)
    const publicUrl = process.env.BEACON_EXECUTOR_URL?.trim()
    const adminUrl = process.env.BEACON_EXECUTOR_ADMIN_URL?.trim()
    if (!!publicUrl !== !!adminUrl) console.warn('Configure both Executor endpoints to delegate renewals.')
    const executor = publicUrl && adminUrl ? { publicUrl, adminUrl } : undefined
    const beacon = new BeaconService(wallet, repo, adapter, receipts, canStart => pool.maintain(canStart), executor, proofs)
    const identity = wallet
    const openControl = async (storage: PoolStorage, name: string, gameIndex: number) => {
      journals.push(storage)
      const gameRepo = new SQLitePoolRepository(storage.executor, repo, gameIndex)
      const history = new SQLiteBeaconReceipts(storage.executor)
      stopHistories.push(await restoreProofHistory(gameRepo, history, name, proofs, lifetime))
      const game = new PoolService(gameRepo, adapter, proofs)
      await game.restoreStartupHolds()
      return { pool: game, beacon: new BeaconService(identity, gameRepo, adapter, history,
        canStart => game.maintain(canStart), executor, proofs) }
    }
    const games = []
    for (const [index, name] of gameIds.entries()) games.push(await openControl(openGameJournals(index), name, index))
    const controls = [{ pool, beacon }, ...games]
    return { wallet, db, pool, beacon, controls, games: games.map(game => game.beacon), adminWork: new AdminWork(),
      start() { for (const control of controls) control.beacon.start() },
      close() { closeJournals(); storage.close() } }
  } catch (error) {
    closeJournals()
    await wallet?.dispose()
    throw error
  }
}

type Arcade = Awaited<ReturnType<typeof openPool>>

export async function bootstrap() {
  const protect = adminAccess(adminHost, process.env.ADMIN_BASIC_AUTH_B64)
  Object.assign(globalThis, { EventSource })
  const hosted = operatorUrl.replace(/\/$/, '') === 'https://mutinynet.arkade.sh'
  const lifetime = new AbortController()
  const proofs = new OperatorProofGate(['elastic', ...gameIds])
  const instance = randomUUID()
  let arcade: Arcade | undefined
  let opening: Promise<void> | undefined
  let retry: NodeJS.Timeout | undefined
  let startupError: PrimaryDatabaseMissing | undefined
  let provision = false
  let started = false
  let shutdown: Promise<void> | undefined
  const api = express()
  api.use(cors())
  const admin = express()
  admin.use(protect)
  admin.use(express.json({ limit: '16kb' }))

  const online = () => !!arcade && !lifetime.signal.aborted
  const unavailable = (res: express.Response) => res.status(503).set('Cache-Control', 'no-store')
  api.get(['/live', '/health'], (req, res) => {
    res.set('Cache-Control', 'no-store')
    if (buildFingerprint) res.set('X-CoinFlip-Build', buildFingerprint)
    if (lifetime.signal.aborted || (req.path !== '/live' && !online())) {
      unavailable(res).json({ status: 'unavailable' })
    } else if (req.path === '/live') res.status(204).end()
    else res.json({ status: 'ok' })
  })

  for (const app of [api, admin]) {
    app.get('/api/lanes', (req, res) => {
      res.set('X-CoinFlip-Instance', instance)
      if (buildFingerprint) res.set('X-CoinFlip-Build', buildFingerprint)
      res.set('Cache-Control', 'no-store')
      const lanes = provision ? [] : ['elastic']
      if (req.query.proofHistory !== 'true') { res.json({ lanes }); return }
      const drand = req.query.drand
      if (drand !== undefined && drand !== 'evmnet') {
        res.status(400).json({ error: 'Unsupported drand chain' }); return
      }
      const proofHistory = drand === undefined ? proofs.status() : { ...proofs.chainStatus(drand), drand }
      res.json({ lanes, proofHistory })
    })
    for (const path of app === admin ? ['/'] : ['/', '/pool', '/how-it-works']) {
      app.get('/lanes/elastic' + path, (req, res) => res.redirect(302, path + new URL(req.originalUrl, 'http://localhost').search))
    }
    app.use('/lanes', (_req, res) => { res.sendStatus(404) })
  }

  admin.get('/', dashboard)
  admin.get('/api/admin/beacon', (_req, res, next) => {
    if (provision) res.set('Cache-Control', 'no-store').json({ status: 'unprovisioned', canCreate: !lifetime.signal.aborted })
    else next()
  })
  admin.post('/api/admin/provision', async (req, res) => {
    if (!provision || req.body?.confirm !== 'elastic' || lifetime.signal.aborted) {
      res.status(409).json({ error: 'Refresh the Elastic console and confirm wallet creation.' })
      return
    }
    try { claimElasticProvision() }
    catch {
      res.status(409).json({ error: 'Cannot provision Elastic. Check the existing volume and restore missing data.' })
      return
    }
    provision = false
    await begin(true)
    if (online()) res.status(201).json({ provisioned: true })
    else res.status(202).json({ provisioning: true })
  })
  for (const app of [api, admin]) {
    app.use('/api', (_req, res, next) => {
      if (online()) next()
      else if (app === admin && startupError) unavailable(res).json({ error: startupError.message, code: startupError.code })
      else unavailable(res).json({ error: 'Pool is offline' })
    })
  }
  const web = express.Router()
  api.use(web)
  api.use('/api', (_req, res) => { res.sendStatus(404) })
  if (process.env.CLIENT_DIR) {
    const client = path.resolve(process.env.CLIENT_DIR)
    api.use(express.static(client))
    api.get('*', (_req, res) => res.sendFile(path.join(client, 'index.html')))
  }

  async function dispose(pool: Arcade) {
    try { await pool.wallet.dispose() } finally { pool.close() }
  }
  async function initialize(fresh: boolean, delay: number) {
    let storage: PoolStorage | undefined
    try {
      if (!fresh && canProvisionElastic()) {
        if (hosted) { provision = true; return }
        claimElasticProvision()
        fresh = true
      }
      storage = openElasticDb(fresh)
      startupError = undefined
      const pool = await openPool(storage, proofs, lifetime.signal)
      storage = undefined // openPool now owns the bank and game journals.
      if (lifetime.signal.aborted) { await dispose(pool); return }
      web.get('/api/network', (_req, res) => res.json({
        network: pool.wallet.network.name,
        operatorUrl: process.env.ARK_SERVER_PUBLIC_URL || operatorUrl,
        esploraUrl: process.env.ESPLORA_PUBLIC_URL || process.env.ESPLORA_URL || null,
      }))
      web.use(createBeaconRoutes(pool.beacon, pool.games))
      admin.use(createAdminRoutes(pool.wallet, pool.adminWork))
      admin.use(createQuicknetRoutes(pool.wallet, pool.db, pool.adminWork, pool.beacon))
      admin.use(createBeaconAdminRoutes(pool.pool, pool.beacon, pool.adminWork, pool.games))
      arcade = pool
      if (started) pool.start()
      console.log('Elastic online', pool.wallet.network.name)
    } catch (error) {
      storage?.close()
      if (lifetime.signal.aborted) return
      startupError = error instanceof PrimaryDatabaseMissing ? error : undefined
      console.error('Elastic initialization failed', error)
      retry = setTimeout(() => {
        if (!lifetime.signal.aborted) begin(false, Math.min(delay * 2, 60_000))
      }, delay).unref()
    }
  }
  function begin(fresh = false, delay = 5000) {
    return opening = initialize(fresh, delay)
  }
  begin()

  return {
    api, admin,
    start() {
      if (started || lifetime.signal.aborted) return
      started = true
      arcade?.start()
    },
    stop(requestsClosed?: Promise<void>) {
      if (shutdown) return shutdown
      lifetime.abort()
      clearTimeout(retry)
      const active = arcade
      const drains: Array<Promise<unknown> | undefined> = [opening, requestsClosed]
      if (active) {
        for (const control of active.controls) {
          control.pool.stopRenewals()
          drains.push(control.beacon.shutdown())
        }
        drains.push(active.adminWork.drain())
      }
      return shutdown = Promise.allSettled(drains).then(async results => {
        if (active) await dispose(active)
        const failed = results.find(result => result.status === 'rejected')
        if (failed) throw failed.reason
      })
    },
  }
}

async function main() {
  const { api, admin, start, stop } = await bootstrap()
  const publicServer = api.listen(Number(process.env.PUBLIC_PORT || 3001), process.env.PUBLIC_HOST || '0.0.0.0')
  const adminServer = admin.listen(Number(process.env.ADMIN_PORT || 3002), adminHost)
  start()
  const shutdown = createProcessShutdown(async () => {
    const requestsClosed = Promise.all([publicServer, adminServer].map(server =>
      new Promise<void>(resolve => server.close(() => resolve())))).then(() => {})
    await stop(requestsClosed)
  })
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

if (require.main === module) main().catch(error => {
  console.error('Arcade startup failed', error)
  process.exit(1)
})
