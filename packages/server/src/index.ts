import { EventSource } from 'eventsource'
import express from 'express'
import cors from 'cors'
import path from 'node:path'
import { getSqlExecutor, initDb, closeDb, isLaneId, listLaneIds, openLaneDb, type SQLExecutor } from './db.js'
import { openWallet, operatorUrl } from './wallet.js'
import { adminAccess } from './admin/access.js'
import { createAdminRoutes } from './admin/routes.js'
import { SQLitePoolRepository } from './pool/repository.js'
import { PoolService } from './pool/service.js'
import { makePoolAdapter } from './pool/adapter.js'
import { SQLiteBeaconReceipts } from './beacon/repository.js'
import { BeaconService } from './beacon/service.js'
import { createBeaconRoutes, createBeaconAdminRoutes } from './beacon/routes.js'

export { SQLiteBeaconReceipts, BEACON_SCHEMA } from './beacon/repository.js'
export { BeaconService, type BeaconPublicState, type BeaconReceiptState } from './beacon/service.js'
export { createBeaconRoutes, createBeaconAdminRoutes } from './beacon/routes.js'
export { PoolService, PoolError } from './pool/service.js'
export { SQLitePoolRepository, POOL_SCHEMA } from './pool/repository.js'

const adminHost = process.env.ADMIN_HOST || '127.0.0.1'

async function openPool(db: SQLExecutor, close: () => void) {
  const wallet = await openWallet(db)
  try {
    const repo = new SQLitePoolRepository(db)
    const adapter = makePoolAdapter(wallet)
    const pool = new PoolService(repo, adapter)
    await pool.restoreStartupHolds()
    const publicUrl = process.env.BEACON_EXECUTOR_URL?.trim()
    const adminUrl = process.env.BEACON_EXECUTOR_ADMIN_URL?.trim()
    if (!!publicUrl !== !!adminUrl) console.warn('Configure both Executor endpoints to delegate renewals.')
    const beacon = new BeaconService(wallet, repo, adapter, new SQLiteBeaconReceipts(db),
      canStart => pool.maintain(canStart), publicUrl && adminUrl ? { publicUrl, adminUrl } : undefined)
    return { wallet, pool, beacon, close }
  } catch (error) {
    await wallet.dispose()
    throw error
  }
}

type Lane = Awaited<ReturnType<typeof openPool>>

export async function bootstrap() {
  const protect = adminAccess(adminHost, process.env.ADMIN_BASIC_AUTH_B64)
  Object.assign(globalThis, { EventSource })
  const requested = process.env.BEACON_LANES?.trim().split(',').map(id => id.trim()).filter(Boolean) ?? []
  if (!requested.every(isLaneId)) throw new Error('Invalid pool ID in BEACON_LANES')
  await initDb()
  const primary = await openPool(getSqlExecutor(), closeDb)
  const { wallet, beacon } = primary
  // Removing a name from the environment must never retire its keeper or renewal watches.
  const extras = [...new Set([...listLaneIds(), ...requested])].sort()
  const running = new Map<string, Lane>([['primary', primary]])
  const api = express()
  api.use(cors())
  api.get('/health', (_req, res) => { res.json({ status: 'ok' }) })
  const admin = express()
  admin.use(protect)
  admin.use(express.json({ limit: '16kb' }))
  for (const app of [api, admin]) {
    app.get('/api/lanes', (_req, res) => {
      res.set('Cache-Control', 'no-store').json({ lanes: ['primary', ...extras] })
    })
  }
  const network = {
    network: wallet.network.name,
    operatorUrl: process.env.ARK_SERVER_PUBLIC_URL || operatorUrl,
    esploraUrl: process.env.ESPLORA_PUBLIC_URL || process.env.ESPLORA_URL || null,
  }
  const mount = (lane: Lane, web: express.Router, ops: express.Router) => {
    web.get('/api/network', (_req, res) => { res.json(network) })
    web.use(createBeaconRoutes(lane.beacon))
    ops.use(createAdminRoutes(lane.wallet))
    ops.use(createBeaconAdminRoutes(lane.pool, lane.beacon))
  }
  let started = false, closing = false
  // Do not wait on another pool's wallet, indexer or state read to serve a healthy pool.
  const initialize = extras.map(async id => {
    const base = '/lanes/' + id
    const web = express.Router(), ops = express.Router()
    const ready: express.RequestHandler = (_req, res, next) => {
      if (running.has(id)) next()
      else res.status(503).json({ error: 'Pool is offline' })
    }
    api.use(base + '/api', ready)
    api.use(base, web)
    admin.use(base, ready, ops)
    let storage: ReturnType<typeof openLaneDb> | undefined
    try {
      storage = openLaneDb(id)
      const lane = await openPool(storage.executor, storage.close)
      if (closing) {
        await lane.wallet.dispose()
        lane.close()
        return
      }
      mount(lane, web, ops)
      running.set(id, lane)
      if (started) lane.beacon.start()
    } catch (error) {
      storage?.close()
      console.error('Pool initialization failed for', id, error)
    }
  })
  mount(primary, api, admin)
  api.use(['/api', '/lanes/:id/api'], (_req, res) => { res.sendStatus(404) })
  if (process.env.CLIENT_DIR) {
    const client = path.resolve(process.env.CLIENT_DIR)
    api.use(express.static(client))
    api.get('*', (_req, res) => res.sendFile(path.join(client, 'index.html')))
  }
  return {
    api, admin, beacon, wallet,
    start() {
      if (started || closing) return
      started = true
      for (const lane of running.values()) lane.beacon.start()
    },
    async stop() {
      closing = true
      for (const lane of running.values()) lane.beacon.stop()
      await Promise.all([...initialize, ...Array.from(running.values(), async lane => {
        try { await lane.wallet.dispose() } finally { lane.close() }
      })])
    },
  }
}

async function main() {
  const { api, admin, start, stop, wallet } = await bootstrap()
  const publicServer = api.listen(Number(process.env.PUBLIC_PORT || 3001), process.env.PUBLIC_HOST || '0.0.0.0')
  const adminServer = admin.listen(Number(process.env.ADMIN_PORT || 3002), adminHost)
  start()
  console.log('Arcade online on', wallet.network.name)
  const shutdown = async () => {
    await Promise.all([publicServer, adminServer].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    await stop()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

if (require.main === module) main().catch(error => {
  console.error('Arcade startup failed', error)
  closeDb()
  process.exit(1)
})
