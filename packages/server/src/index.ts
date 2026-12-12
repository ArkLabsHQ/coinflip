import { EventSource } from 'eventsource'
import express from 'express'
import cors from 'cors'
import path from 'node:path'
import { getSqlExecutor, initDb, closeDb } from './db.js'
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

export async function bootstrap() {
  const protect = adminAccess(adminHost, process.env.ADMIN_BASIC_AUTH_B64)
  Object.assign(globalThis, { EventSource })
  await initDb()
  const db = getSqlExecutor()
  const wallet = await openWallet(db)
  const repo = new SQLitePoolRepository(db)
  const adapter = makePoolAdapter(wallet)
  const pool = new PoolService(repo, adapter)
  await pool.restoreStartupHolds()
  const publicUrl = process.env.BEACON_EXECUTOR_URL?.trim()
  const adminUrl = process.env.BEACON_EXECUTOR_ADMIN_URL?.trim()
  if (!!publicUrl !== !!adminUrl) console.warn('Configure both Executor endpoints to delegate renewals.')
  const beacon = new BeaconService(wallet, repo, adapter, new SQLiteBeaconReceipts(db),
    canStart => pool.maintain(canStart), publicUrl && adminUrl ? { publicUrl, adminUrl } : undefined)

  const api = express()
  api.use(cors())
  api.get('/health', (_req, res) => { res.json({ status: 'ok' }) })
  api.get('/api/network', (_req, res) => {
    res.json({
      network: wallet.network.name,
      operatorUrl: process.env.ARK_SERVER_PUBLIC_URL || operatorUrl,
      esploraUrl: process.env.ESPLORA_PUBLIC_URL || process.env.ESPLORA_URL || null,
    })
  })
  api.use(createBeaconRoutes(beacon))
  api.use('/api', (_req, res) => { res.sendStatus(404) })
  if (process.env.CLIENT_DIR) {
    const client = path.resolve(process.env.CLIENT_DIR)
    api.use(express.static(client))
    api.get('*', (_req, res) => res.sendFile(path.join(client, 'index.html')))
  }

  const admin = express()
  admin.use(protect)
  admin.use(express.json({ limit: '16kb' }))
  admin.use(createAdminRoutes(wallet))
  admin.use(createBeaconAdminRoutes(pool, beacon))
  return { api, admin, beacon, wallet }
}

async function main() {
  const { api, admin, beacon, wallet } = await bootstrap()
  const publicServer = api.listen(Number(process.env.PUBLIC_PORT || 3001), process.env.PUBLIC_HOST || '0.0.0.0')
  const adminServer = admin.listen(Number(process.env.ADMIN_PORT || 3002), adminHost)
  beacon.start()
  console.log('Arcade online on', wallet.network.name)
  const stop = async () => {
    beacon.stop()
    await Promise.all([publicServer, adminServer].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
    await wallet.dispose()
    closeDb()
    process.exit(0)
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

if (require.main === module) main().catch(error => {
  console.error('Arcade startup failed', error)
  closeDb()
  process.exit(1)
})
