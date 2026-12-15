import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { arkade, RestIndexerProvider, RestOperatorProvider } from '@arkade-os/sdk'
import { PoolHeadChanged } from 'arkade-coinflip/dist/pool-activity.js'
import { reportedProofRejection, summarizePoolReadiness } from 'arkade-coinflip/dist/pool-readiness.js'
import { assertRecentQuicknetCheck } from 'arkade-coinflip/dist/quicknet-check.js'
import { auditPoolSelection, auditProofHistory, poolAuditRegistry } from './pool-audit-history.mjs'
import { inspectElasticPool } from './audit-elastic.mjs'
import { mutinynet, mutinynetApp, mutinynetBeaconPath, poolVaults } from './mutinynet-pools.mjs'

const { values } = parseArgs({
  options: { regtest: { type: 'boolean' }, check: { type: 'string' } },
})
const network = values.regtest ? 'regtest' : 'mutinynet'
const drand = 'evmnet'
let app = mutinynetApp
let operator = mutinynet.operator
if (values.regtest) {
  const { checkProject, stack } = await import('./beacon-regtest.mjs')
  checkProject()
  const port = Number(process.env.COINFLIP_BEACON_PORT || 49113)
  assert(Number.isInteger(port) && port > 0 && port < 65536)
  app = 'http://127.0.0.1:' + port
  operator = stack.ark
}

// Apply the same no-write policy and timeouts to SDK and relay reads in this CLI.
const read = globalThis.fetch
globalThis.fetch = (url, init = {}) => {
  const method = init.method ?? (url instanceof Request ? url.method : 'GET')
  assert.equal(method, 'GET', 'Pool audit only allows GET')
  const signal = init.signal ?? (url instanceof Request && url.signal)
  return read(url, { ...init, redirect: 'error', cache: 'no-store',
    signal: AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]) })
}

async function json(path) {
  const response = await fetch(app + path)
  if (!response.ok) throw new Error('Public API unavailable')
  return response.json()
}

async function withIndexer(run) {
  const info = await new RestOperatorProvider(operator).getInfo()
  assert.equal(info.network, network)
  const client = await arkade.Arkade.connect({ arkade: { getInfo: async () => info }, indexer: new RestIndexerProvider(operator) })
  try { return await run(client) } finally { await client.dispose() }
}

async function inspect() {
  let observedRejection
  const result = details => ({ id: 'elastic', ...details,
    ...(observedRejection && { reportedProofRejection: observedRejection }) })
  for (let attempt = 0; attempt < 2; attempt++) {
    const [state, report] = await Promise.all([json(mutinynetBeaconPath).catch(() => undefined), json(mutinynetBeaconPath + '/activity').catch(() => undefined)])
    if (!state) return result({ failure: 'offline' })
    const { descriptor, snapshot } = state
    if (!descriptor) return result({ failure: state.status === 'unconfigured' ? 'unfunded' : 'no-snapshot' })
    let vaults
    try { vaults = poolVaults(state, network, operator) }
    catch { return result({ failure: 'invalid-vault-identity' }) }
    const rejection = vaults.map(reportedProofRejection).find(Boolean)
    if (rejection) observedRejection = { ...observedRejection, ...rejection }
    if (!snapshot) return result({ failure: 'missing-treasury-snapshot' })
    try {
      if (vaults.some(vault => !vault.snapshot)) return result({ failure: 'missing-game-snapshot' })
      return result({ indexed: await withIndexer(client => inspectElasticPool(client, vaults, report)) })
    } catch (error) {
      if (!(error instanceof PoolHeadChanged)) return result({ failure: 'unverified' })
    }
  }
  return result({ failure: 'head-changed' })
}

async function registry() {
  const response = await fetch(app + '/api/lanes?proofHistory=true&drand=' + drand)
  if (!response.ok) throw new Error('Public pool registry unavailable')
  return poolAuditRegistry(await response.json(), response.headers)
}

const initialRegistry = await registry()
const [pool, proofAt, publicPools] = await Promise.all([
  inspect().catch(() => ({ id: 'elastic', failure: 'unavailable' })),
  values.check === undefined ? undefined : withIndexer(client => assertRecentQuicknetCheck(client, values.check, drand)).catch(() => null),
  json('/api/lanes').then(body => body.lanes).catch(() => null),
])
const summary = summarizePoolReadiness(pool, Date.now(), values.regtest ? undefined : mutinynet.activations.elastic)
const { checkedIdle, coverage, blockers } = auditPoolSelection(summary, initialRegistry.lanes, publicPools)
const history = values.regtest ? undefined : auditProofHistory(initialRegistry, await registry().catch(() => undefined), proofAt)
blockers.push(...(history?.blockers ?? []))
if (summary.reportingProofRejection.length || history?.rejected) blockers.push('operator-proof-rejection')
if (proofAt === null || (proofAt !== undefined && Date.now() - proofAt > 900000)) blockers.push('invalid-or-stale-check')
else if (!values.regtest && proofAt === undefined) blockers.push('recent-check-required')
const report = { network, drand, operator, observedAt: new Date().toISOString(), restartReady: !blockers.length,
  blockers, proofHistory: history?.proofHistory, proofHistoryObservations: history?.proofHistoryObservations,
  proofFundedAt: proofAt, ...summary, publicPools, checkedIdle, coverage }
console.log(JSON.stringify(report, null, 2))
if (blockers.length) process.exitCode = 2
