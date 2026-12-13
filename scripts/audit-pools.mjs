import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { arkade, RestIndexerProvider, RestOperatorProvider } from '@arkade-os/sdk'
import { PoolHeadChanged } from 'arkade-coinflip/dist/pool-activity.js'
import { inspectPoolReadiness, inspectRetiredPool, reportedProofRejection, summarizePoolReadiness } from 'arkade-coinflip/dist/pool-readiness.js'
import { assertRecentQuicknetCheck } from 'arkade-coinflip/dist/quicknet-check.js'
import { inspectLiveWager, originalWager, readArchivedPrimary } from './inspect-live-wager.mjs'
import { auditProofHistory, poolAuditRegistry } from './pool-audit-history.mjs'

const mutinynet = JSON.parse(readFileSync(new URL('../src/services/mutinynet.json', import.meta.url), 'utf8'))
const { values } = parseArgs({
  options: { regtest: { type: 'boolean' }, check: { type: 'string' }, archive: { type: 'string' }, drand: { type: 'string' } },
})
assert(!(values.regtest && values.archive !== undefined), '--archive requires the MutinyNet audit')
const archivedPrimary = values.archive === undefined ? undefined : readArchivedPrimary(values.archive)
const network = values.regtest ? 'regtest' : 'mutinynet'
const drand = values.drand ?? (values.regtest ? 'quicknet' : 'evmnet')
assert(['quicknet', 'evmnet'].includes(drand), '--drand must be quicknet or evmnet')
let app = 'https://' + mutinynet.site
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

async function inspect(id, originalTicket) {
  const path = (id === 'primary' ? '' : '/lanes/' + id) + '/api/beacon'
  let observedRejection, poolDrand
  const result = details => ({ id, ...details, ...(poolDrand && { drand: poolDrand }),
    ...(observedRejection && { reportedProofRejection: observedRejection }) })
  for (let attempt = 0; attempt < 2; attempt++) {
    const [state, report] = await Promise.all([json(path).catch(() => undefined), json(path + '/activity').catch(() => undefined)])
    if (!state) return result({ failure: 'offline' })
    const { descriptor, snapshot } = state
    if (!descriptor) return result({ failure: state.status === 'unconfigured' ? 'unfunded' : 'no-snapshot' })
    if (descriptor.network !== network || typeof descriptor.operatorUrl !== 'string' ||
        descriptor.operatorUrl.replace(/\/$/, '') !== operator) return result({ failure: 'unexpected-operator' })
    if (!values.regtest && id === 'primary' && descriptor.bootstrapTxid !== mutinynet.activations.primary) {
      return result({ failure: 'primary-changed' })
    }
    if (descriptor.beacon?.drand !== undefined && descriptor.beacon.drand !== 'evmnet') return result({ failure: 'unexpected-drand' })
    const claimedDrand = descriptor.beacon?.drand ?? 'quicknet'
    if (poolDrand && claimedDrand !== poolDrand) return result({ failure: 'pool-drand-changed' })
    poolDrand = claimedDrand
    const rejection = values.regtest ? undefined : reportedProofRejection(state)
    if (rejection) observedRejection = { ...observedRejection, ...rejection }
    if (!snapshot) {
      if (state.status === 'unconfigured') return result({ failure: 'unfunded' })
      const ticket = id === 'primary' && !values.regtest ? await originalTicket : undefined
      if (id === 'primary' && !values.regtest && (ticket?.status !== 'settled' || ticket.proof !== 'verified-in-settlement')) {
        return result({ failure: 'no-snapshot' })
      }
      try {
        const retired = await withIndexer(client => inspectRetiredPool(client, descriptor, ticket))
        return result({ retired })
      } catch { return result({ failure: 'no-snapshot' }) }
    }
    try {
      const indexed = await withIndexer(client => inspectPoolReadiness(client, state, report))
      return result({ indexed })
    } catch (error) {
      if (!(error instanceof PoolHeadChanged)) return result({ failure: 'unverified' })
    }
  }
  return result({ failure: 'head-changed' })
}

async function registry() {
  const response = await fetch(app + '/api/lanes?proofHistory=true&drand=' + drand)
  if (!response.ok) throw new Error('Public pool registry unavailable')
  return poolAuditRegistry(await response.json(), response.headers, drand)
}

const initialRegistry = await registry()
const { lanes } = initialRegistry
assert(lanes, 'Invalid public pool registry')
const originalTicket = values.regtest ? undefined :
  inspectLiveWager(originalWager, { traceRejection: true, archivedPrimary }).catch(() => undefined)
const [rows, ticket, proofAt] = await Promise.all([
  Promise.all(lanes.map(id => inspect(id, originalTicket).catch(() => ({ id, failure: 'unavailable' })))),
  originalTicket,
  values.check === undefined ? undefined : withIndexer(client => assertRecentQuicknetCheck(client, values.check, drand === 'evmnet' ? drand : undefined)).catch(() => null),
])
const summary = summarizePoolReadiness(rows, Date.now(), values.regtest ? undefined : mutinynet.activations)
const selected = new Set(rows.filter(row => row.drand === drand).map(row => row.id))
const checkedIdle = summary.checkedIdle.filter(id => selected.has(id))
const coverage = summary.coverage.map(game => ({ ...game, pools: game.pools.filter(id => selected.has(id)) }))
const blockers = []
const history = values.regtest ? undefined : auditProofHistory(initialRegistry, await registry().catch(() => undefined), proofAt)
blockers.push(...(history?.blockers ?? []))
const { indexed: primary, retired } = summary.pools.find(row => row.id === 'primary')
if (!values.regtest && drand === 'quicknet') {
  if (ticket?.status === 'pending') blockers.push('original-settlement-pending')
  if (ticket?.descriptorSource === 'archive' && !blockers.includes('operator-history-unconfirmed')) {
    blockers.push('operator-history-unconfirmed')
  }
  if ((!primary && !retired) || !ticket || ticket.descriptorSource === 'archive' ||
      ticket.orderTxid !== originalWager || ticket.round !== 34757129 || ticket.stakeSats !== 500 ||
      (ticket.status === 'pending' && (ticket.proof !== 'verified-from-relay' || ticket.headTxid !== primary?.head || ticket.round !== primary?.round)) ||
      (ticket.status === 'settled' && ticket.proof !== 'verified-in-settlement') ||
      !['settled', 'pending'].includes(ticket.status)) blockers.push('original-ticket-unconfirmed')
  if (!retired && (!primary || primary.blockers.includes('renewal-unconfirmed'))) blockers.push('original-watch-unconfirmed')
  if (retired?.blockers.length || primary?.blockers.some(reason => ['shared-vault', 'terms-differ', 'activity-unavailable', 'activity-mismatch'].includes(reason))) {
    blockers.push('original-pool-unconfirmed')
  }
  if (!retired && primary?.admissionPause !== 'recovery-only') blockers.push('recovery-hold-unconfirmed')
}
if (summary.reportingProofRejection.some(id => selected.has(id)) || history?.rejected) blockers.push('operator-proof-rejection')
if (checkedIdle.length < 2) blockers.push('fewer-than-two-independent-checked-vaults')
if (coverage.some(item => !item.pools.length)) blockers.push('missing-game-coverage')
if (proofAt === null || (proofAt !== undefined && Date.now() - proofAt > 900000)) blockers.push('invalid-or-stale-check')
else if (!values.regtest && proofAt === undefined) blockers.push('recent-check-required')
const report = { network, drand, operator, observedAt: new Date().toISOString(), restartReady: !blockers.length,
  blockers, proofHistory: history?.proofHistory, proofHistoryObservations: history?.proofHistoryObservations,
  proofFundedAt: proofAt, originalTicket: ticket, ...summary, checkedIdle, coverage }
console.log(JSON.stringify(report, null, 2))
if (blockers.length) process.exitCode = 2
