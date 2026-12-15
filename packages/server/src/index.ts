import { EventSource } from 'eventsource'
import express from 'express'
import cors from 'cors'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { archivedPool, canProvisionElastic, claimElasticProvision, openGameJournals, openPeerJournals,
  openPrimaryDb, PrimaryDatabaseMissing, type PoolStorage, isLaneId, listLaneIds, openLaneDb, type SQLExecutor } from './db.js'
import { openWallet, operatorUrl } from './wallet.js'
import { createQuicknetRoutes, restoreCheckHold } from './admin/quicknet.js'
import { confirmedRetirement, createRetirementRoutes, PAIRED_ACTIVATION, restoreRetirementHold, retirementGate, withdrawalsOnly } from './admin/retire.js'
import { adminAccess } from './admin/access.js'
import { createAdminRoutes, dashboard } from './admin/routes.js'
import { SQLitePoolRepository } from './pool/repository.js'
import { PoolService } from './pool/service.js'
import { makePoolAdapter } from './pool/adapter.js'
import { SQLiteBeaconReceipts } from './beacon/repository.js'
import { OperatorProofGate } from './beacon/operator-proof.js'
import { BeaconService } from './beacon/service.js'
import { OfflineReceipts } from './beacon/offline-receipts.js'
import { createBeaconRoutes, createBeaconAdminRoutes, createReceiptRoute } from './beacon/routes.js'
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

async function openPool(db: SQLExecutor, close: () => void, id: string, proofs: OperatorProofGate, lifetime: AbortSignal,
  hostedArcade: boolean, walletDb: SQLExecutor = db) {
  const repo = new SQLitePoolRepository(db)
  const receipts = new SQLiteBeaconReceipts(db)
  const stopHistory = await restoreProofHistory(repo, receipts, id, proofs, lifetime)
  const journals: PoolStorage[] = []
  const stopHistories = [stopHistory]
  function closeJournals() {
    for (const stop of stopHistories) stop()
    for (const journal of journals) journal.close()
  }
  let wallet: Awaited<ReturnType<typeof openWallet>> | undefined
  try {
    wallet = await openWallet(walletDb, lifetime)
    lifetime.throwIfAborted()
    const adapter = makePoolAdapter(wallet)
    const pool = new PoolService(repo, adapter, proofs)
    await pool.restoreStartupHolds()
    await restoreCheckHold(wallet, db)
    const publicUrl = process.env.BEACON_EXECUTOR_URL?.trim()
    const adminUrl = process.env.BEACON_EXECUTOR_ADMIN_URL?.trim()
    if (!!publicUrl !== !!adminUrl) console.warn('Configure both Executor endpoints to delegate renewals.')
    const executor = publicUrl && adminUrl ? { publicUrl, adminUrl } : undefined
    const beacon = new BeaconService(wallet, repo, adapter, receipts, canStart => pool.maintain(canStart), executor, proofs, hostedArcade || id === 'elastic')
    const identity = wallet
    const openControl = async (storage: PoolStorage, name: string, gameIndex?: number) => {
      journals.push(storage)
      const peerRepo = new SQLitePoolRepository(storage.executor, repo, gameIndex)
      const history = new SQLiteBeaconReceipts(storage.executor)
      stopHistories.push(await restoreProofHistory(peerRepo, history, name, proofs, lifetime))
      const secondary = new PoolService(peerRepo, adapter, proofs)
      await secondary.restoreStartupHolds()
      return { pool: secondary, beacon: new BeaconService(identity, peerRepo, adapter, history,
        canStart => secondary.maintain(canStart), executor, proofs, true) }
    }
    const retiring = hostedArcade && id === 'paired'
    const peer = id === 'paired' ? await openControl(openPeerJournals(retiring ? 'replacement-peer' : 'peer'), 'paired:2') : undefined
    const games = []
    if (id === 'elastic') {
      for (const [index, name] of gameIds.entries()) games.push(await openControl(openGameJournals(index), name, index))
    }
    const controls = [{ pool, beacon }, ...(peer ? [peer] : []), ...games]
    const fence = async (freeze: boolean) => {
      const gate = freeze ? () => retirementGate(db) : async () => withdrawalsOnly
      await Promise.all([beacon.setRetirement(gate), peer?.beacon.setRetirement(gate)])
    }
    if (retiring) await fence(await restoreRetirementHold(wallet, db))
    return { wallet, pool, beacon, peer, fence, controls, games: games.length ? games.map(game => game.beacon) : undefined, adminWork: new AdminWork(),
      start() { for (const control of controls) control.beacon.start() },
      close() { closeJournals(); close() } }
  } catch (error) {
    closeJournals()
    await wallet?.dispose()
    throw error
  }
}

type Lane = Awaited<ReturnType<typeof openPool>>

export async function bootstrap() {
  const protect = adminAccess(adminHost, process.env.ADMIN_BASIC_AUTH_B64)
  Object.assign(globalThis, { EventSource })
  const hostedArcade = operatorUrl.replace(/\/$/, '') === 'https://mutinynet.arkade.sh'
  const requested = hostedArcade ? [] : process.env.BEACON_LANES?.trim().split(',').map(id => id.trim()).filter(Boolean) ?? []
  if (!requested.every(isLaneId)) throw new Error('Invalid pool ID in BEACON_LANES')
  let discovered: string[] = []
  let discoveryFailed = false
  try { discovered = listLaneIds() }
  catch (error) {
    discoveryFailed = true
    console.error('Cannot list independent pools', error)
  }
  const lanes = new Set([...discovered.filter(id => id !== 'elastic'), ...requested])
  const ids = hostedArcade ? ['elastic'] : ['primary', ...[...lanes].sort()]
  const lifetime = new AbortController()
  const history = new OfflineReceipts(operatorUrl)
  const paired = [archivedPool(lifetime.signal, 'paired', 'replacement'), archivedPool(lifetime.signal, 'paired', 'replacement-peer')] as const
  let pairedExit = false
  if (hostedArcade && discovered.includes('paired')) {
    try {
      const descriptor = await history.descriptor(paired[0])
      if (descriptor.bootstrapTxid !== PAIRED_ACTIVATION || descriptor.beacon.pairedDirect !== 1 || descriptor.beacon.elasticDirect) {
        throw new Error('Unexpected withdrawal pool')
      }
      pairedExit = true
    } catch (error) { console.error('Cannot open Direct withdrawals. Check the original pool journals.', error) }
  }
  let provision = false
  if (hostedArcade && !discoveryFailed && !discovered.includes('elastic') && process.env.REQUIRE_EXISTING_WALLET !== '1') {
    try { provision = canProvisionElastic() }
    catch (error) { console.error('Cannot inspect Elastic provisioning marker', error) }
  }
  const visibleIds = () => provision ? ids.filter(id => id !== 'elastic') : ids
  const proofs = new OperatorProofGate(visibleIds().flatMap(id =>
    id === 'paired' ? [id, 'paired:2'] : id === 'elastic' ? [id, ...gameIds] : [id]), discoveryFailed)
  const running = new Map<string, Lane>()
  const opening = new Map<string, PoolStorage>()
  const pending = new Set<Promise<void>>()
  const retries = new Map<string, NodeJS.Timeout>()
  let started = false
  let shutdown: Promise<void> | undefined
  // Bind both registry reads of a restart audit to this running service.
  // This public identifier says nothing about the downstream signer.
  const instance = randomUUID()
  const api = express()
  api.use(cors())
  // The listener can serve the site and saved receipts while every wallet is still starting.
  api.get(['/live', '/health'], (_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (buildFingerprint) res.set('X-CoinFlip-Build', buildFingerprint)
    if (lifetime.signal.aborted) return res.status(503).json({ status: 'unavailable' })
    next()
  })
  api.get('/live', (_req, res) => { res.status(204).end() })
  api.get('/health', (_req, res) => {
    if (!running.size || (hostedArcade && !running.has('elastic'))) return res.status(503).json({ status: 'unavailable' })
    const offline = visibleIds().filter(id => !running.has(id))
    res.json({ status: 'ok', ...(offline.length && { offline }), ...(discoveryFailed && { discoveryFailed }) })
  })
  const admin = express()
  admin.use(protect)
  admin.use(express.json({ limit: '16kb' }))
  for (const app of [api, admin]) {
    app.get('/api/lanes', (req, res) => {
      res.set('X-CoinFlip-Instance', instance)
      if (buildFingerprint) res.set('X-CoinFlip-Build', buildFingerprint)
      res.set('Cache-Control', 'no-store')
      const lanes = app === admin ? (pairedExit ? [...ids, 'paired'] : ids) : visibleIds()
      if (req.query.proofHistory !== 'true') { res.json({ lanes }); return }
      const drand = req.query.drand
      if (drand !== undefined && drand !== 'quicknet' && drand !== 'evmnet') {
        res.status(400).json({ error: 'Unsupported drand chain' }); return
      }
      const proofHistory = drand === undefined ? proofs.status()
        : { ...proofs.chainStatus(drand === 'evmnet' ? drand : undefined), drand }
      res.json({ lanes, proofHistory })
    })
  }
  const offline = (res: express.Response) => res.status(503).set('Cache-Control', 'no-store').json({ error: 'Pool is offline' })
  if (hostedArcade) {
    admin.get('/', (_req, res) => res.redirect(302, '/lanes/elastic/'))
    const archives = { primary: archivedPool(lifetime.signal, 'primary'), north: archivedPool(lifetime.signal, 'north'),
      direct: archivedPool(lifetime.signal, 'direct') }
    for (const id of [...Object.keys(archives), 'paired']) {
      api.get('/lanes/' + id, (req, res) => res.redirect(302, '/' + new URL(req.originalUrl, 'http://localhost').search))
      api.get('/lanes/' + id + '/how-it-works', (_req, res) => res.redirect(302, '/how-it-works'))
    }
    for (const [id, archive] of Object.entries(archives)) {
      const endpoint = '/lanes/' + id + '/api/beacon'
      api.get(endpoint, async (_req, res) => {
        try {
          const descriptor = await history.descriptor(archive)
          res.set('Cache-Control', 'no-store').json({ status: 'paused', admissionPause: 'recovery-only', descriptor,
            snapshot: null, recent: [] })
        } catch { offline(res) }
      })
      api.get(endpoint + '/receipts/:orderTxid', createReceiptRoute(txid => history.lookup(archive, txid)))
    }
    // Older builds issued bare-root receipt links for each of these pools.
    const original = [archivedPool(lifetime.signal, 'paired'), archivedPool(lifetime.signal, 'paired', 'peer')] as const
    api.get<{ orderTxid: string }>(['/api/beacon/receipts/:orderTxid', '/lanes/paired/api/beacon/receipts/:orderTxid'], async (req, res, next) => {
      const txid = req.params.orderTxid.toLowerCase()
      if (!/^[a-f0-9]{64}$/.test(txid)) return next()
      const saved = await history.savedPair(...paired, txid).catch(() => undefined)
        ?? await history.savedPair(...original, txid).catch(() => undefined)
        ?? (await Promise.all(Object.values(archives).map(db => history.saved(db, txid).catch(() => undefined)))).find(Boolean)
      if (!saved) return next()
      res.set('Cache-Control', 'no-store').json(saved)
    })
  }
  const network = (lane: Lane) => ({
    network: lane.wallet.network.name,
    operatorUrl: process.env.ARK_SERVER_PUBLIC_URL || operatorUrl,
    esploraUrl: process.env.ESPLORA_PUBLIC_URL || process.env.ESPLORA_URL || null,
  })
  // Existing wallets read the deployment-wide network even on a separate pool URL.
  api.get('/api/network', (_req, res) => {
    const lane = hostedArcade ? running.get('elastic') : running.get('primary') ?? running.values().next().value
    if (lane && !lifetime.signal.aborted) res.json(network(lane))
    else offline(res)
  })

  const newPools: Array<() => void> = []
  const dispose = async (lane: Lane) => {
    try { await lane.wallet.dispose() } finally { lane.close() }
  }
  for (const id of pairedExit ? [...ids, 'paired'] : ids) {
    const primary = id === 'primary'
    const retiring = hostedArcade && id === 'paired'
    const base = primary ? '' : '/lanes/' + id
    const publicPaths = hostedArcade && id === 'elastic' ? [base, ''] : [base]
    const web = express.Router(), ops = express.Router()
    let startupError: PrimaryDatabaseMissing | undefined
    const ready: express.RequestHandler = (_req, res, next) => {
      if (!lifetime.signal.aborted && running.has(id)) next()
      else offline(res)
    }
    const lookup = createReceiptRoute(async orderTxid => {
      const storage = opening.get(id)
      if (!storage || retiring) throw new Error('Pool is offline')
      return history.lookup(storage.executor, orderTxid)
    })
    api.get<{ orderTxid: string }>(publicPaths.map(prefix => prefix + '/api/beacon/receipts/:orderTxid'), (req, res, next) => {
      if (lifetime.signal.aborted) return offline(res)
      if (running.has(id)) return next()
      return lookup(req, res, next)
    })
    api.use(publicPaths.map(prefix => prefix + '/api'), ready)
    api.use(publicPaths.map(prefix => prefix || '/'), web)
    admin.get(base + '/', dashboard)
    if (id === 'elastic' && provision) {
      admin.get(base + '/api/admin/beacon', (_req, res, next) => {
        if (provision) res.json({ status: 'unprovisioned', canCreate: !lifetime.signal.aborted })
        else next()
      })
      admin.post(base + '/api/admin/provision', async (req, res) => {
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
        allowNew = true
        await begin()
        if (running.has(id)) res.status(201).json({ provisioned: true })
        else res.status(202).json({ provisioning: true })
      })
    }
    admin.use(base + '/api', (req, res, next) => {
      if (startupError && !lifetime.signal.aborted) {
        res.status(503).set('Cache-Control', 'no-store').json({ error: startupError.message, code: startupError.code })
      } else ready(req, res, next)
    })
    admin.use(base || '/', ops)
    let allowNew = !hostedArcade && !discoveryFailed && !discovered.includes(id)
    let delay = 5000
    const begin = () => {
      const job = initialize()
      pending.add(job)
      void job.finally(() => pending.delete(job))
      return job
    }
    const initialize = async () => {
      try {
        opening.get(id)?.close()
        opening.delete(id)
        const storage = primary ? await openPrimaryDb(!allowNew || discovered.length > 0) : openLaneDb(id, allowNew)
        startupError = undefined
        opening.set(id, storage)
        allowNew = false
        let journal: PoolStorage | undefined
        const close = () => { journal?.close(); storage.close() }
        let lane: Lane
        try {
          if (retiring) {
            journal = openPeerJournals('replacement')
            if (await confirmedRetirement(journal.executor)) {
              close()
              opening.delete(id)
              pairedExit = false
              return
            }
          }
          lane = await openPool(journal?.executor ?? storage.executor, close, id,
            retiring ? new OperatorProofGate() : proofs, lifetime.signal, hostedArcade, storage.executor)
        } catch (error) {
          journal?.close()
          throw error
        }
        opening.delete(id)
        if (lifetime.signal.aborted) {
          await dispose(lane)
          return
        }
        if (!primary) web.get('/api/network', (_req, res) => { res.json(network(lane)) })
        web.use(createBeaconRoutes(lane.beacon, lane.peer?.beacon, lane.games, retiring))
        if (journal) {
          ops.use(createRetirementRoutes(lane.wallet, journal.executor, lane.beacon, lane.adminWork, lane.fence))
        } else {
          ops.use(createAdminRoutes(lane.wallet, lane.adminWork))
          ops.use(createQuicknetRoutes(lane.wallet, storage.executor, lane.adminWork, lane.beacon))
          ops.use(createBeaconAdminRoutes(lane.pool, lane.beacon, lane.adminWork, hostedArcade, lane.peer?.beacon, lane.games))
        }
        running.set(id, lane)
        if (started) lane.start()
        console.log('Pool online', id, lane.wallet.network.name)
        if (primary) for (const launch of newPools) launch()
      } catch (error) {
        if (lifetime.signal.aborted) return
        startupError = error instanceof PrimaryDatabaseMissing ? error : undefined
        console.error('Pool initialization failed for', id, error)
        retries.set(id, setTimeout(() => {
          retries.delete(id)
          if (!lifetime.signal.aborted) begin()
        }, delay).unref())
        delay = Math.min(delay * 2, 60_000)
      }
    }
    // Known pools recover independently. Only provision new wallets on a working volume.
    if (id === 'elastic' && provision) continue
    if (primary || hostedArcade || !allowNew) begin()
    else newPools.push(begin)
  }
  api.use(['/api', '/lanes/:id/api'], (_req, res) => { res.sendStatus(404) })
  if (process.env.CLIENT_DIR) {
    const client = path.resolve(process.env.CLIENT_DIR)
    api.use(express.static(client))
    api.get('*', (_req, res) => res.sendFile(path.join(client, 'index.html')))
  }
  return {
    api, admin,
    start() {
      if (started || lifetime.signal.aborted) return
      started = true
      for (const lane of running.values()) lane.start()
    },
    stop(requestsClosed?: Promise<void>) {
      if (shutdown) return shutdown
      lifetime.abort()
      for (const timer of retries.values()) clearTimeout(timer)
      const lanes = Array.from(running.values(), async lane => {
        for (const control of lane.controls) control.pool.stopRenewals()
        await Promise.all([...lane.controls.map(control => control.beacon.shutdown()), lane.adminWork.drain(), requestsClosed])
        await dispose(lane)
      })
      return shutdown = Promise.allSettled([...pending, ...lanes, requestsClosed]).then(results => {
        for (const storage of opening.values()) storage.close()
        opening.clear()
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
