import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { arkade, RestIndexerProvider, RestOperatorProvider } from '@arkade-os/sdk'
import { PoolHeadChanged } from 'arkade-coinflip/dist/pool-activity.js'
import { inspectPoolReadiness, inspectRetiredPool, reportedProofRejection, summarizePoolReadiness } from 'arkade-coinflip/dist/pool-readiness.js'
import { assertRecentQuicknetCheck } from 'arkade-coinflip/dist/quicknet-check.js'
import { inspectLiveWager, originalWager, readArchivedPrimary } from './inspect-live-wager.mjs'
import { auditPoolSelection, auditProofHistory, poolAuditRegistry } from './pool-audit-history.mjs'
import { inspectElasticPool } from './audit-elastic.mjs'
import { ledgerForVault, mutinynet, mutinynetApp, mutinynetBeaconPath, poolVaults } from './mutinynet-pools.mjs'

const { values } = parseArgs({
  options: { regtest: { type: 'boolean' }, check: { type: 'string' }, archive: { type: 'string' }, drand: { type: 'string' } },
})
assert(!(values.regtest && values.archive !== undefined), '--archive requires the MutinyNet audit')
const archivedPrimary = values.archive === undefined ? undefined : readArchivedPrimary(values.archive)
const network = values.regtest ? 'regtest' : 'mutinynet'
const drand = values.drand ?? (values.regtest ? 'quicknet' : 'evmnet')
assert(['quicknet', 'evmnet'].includes(drand), '--drand must be quicknet or evmnet')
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

async function inspect(id) {
  const path = values.regtest ? (id === 'primary' ? '' : '/lanes/' + id) + '/api/beacon' : mutinynetBeaconPath(id)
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
    if (!values.regtest && (!Object.hasOwn(mutinynet.activations, id) || descriptor.bootstrapTxid !== mutinynet.activations[id] ||
        (id === 'elastic') !== (descriptor.beacon?.elasticDirect === 1))) {
      return result({ failure: 'unapproved-activation' })
    }
    if (!values.regtest && id === 'paired' && descriptor.beacon?.pairedDirect !== 1) {
      return result({ failure: 'unapproved-pair' })
    }
    if (descriptor.beacon?.drand !== undefined && descriptor.beacon.drand !== 'evmnet') return result({ failure: 'unexpected-drand' })
    const claimedDrand = descriptor.beacon?.drand ?? 'quicknet'
    if (poolDrand && claimedDrand !== poolDrand) return result({ failure: 'pool-drand-changed' })
    poolDrand = claimedDrand
    let vaults
    try { vaults = poolVaults(state) } catch { return result({ failure: 'invalid-vault-identity' }) }
    const rejection = values.regtest ? undefined : vaults.map(reportedProofRejection).find(Boolean)
    if (rejection) observedRejection = { ...observedRejection, ...rejection }
    if (!snapshot) {
      if (vaults.some(vault => vault.snapshot)) return result({ failure: 'missing-treasury-snapshot' })
      if (state.status === 'unconfigured') return result({ failure: 'unfunded' })
      try {
        const retired = await withIndexer(client => inspectRetiredPool(client, descriptor))
        return result({ retired })
      } catch { return result({ failure: 'no-snapshot' }) }
    }
    try {
      if (vaults.length === 1) return result({ indexed: await withIndexer(client => inspectPoolReadiness(client, state, report)) })
      if (vaults.length === 5) {
        if (vaults.some(vault => !vault.snapshot)) return result({ failure: 'missing-game-snapshot' })
        return result({ indexed: await withIndexer(client => inspectElasticPool(client, vaults, report)) })
      }
      if (!vaults[1].snapshot) return result({ failure: 'missing-peer-snapshot' })
      let ledger
      try { ledger = vaults.map((_, slot) => ledgerForVault(report, vaults, slot)) }
      catch { throw new PoolHeadChanged('Pair moved while reading its ledger') }
      const details = await withIndexer(client => Promise.all(
        vaults.map((vault, slot) => inspectPoolReadiness(client, vault, ledger[slot])),
      ))
      const [first, second] = details
      if (first.head !== second.siblingHead || first.siblingHead !== second.head ||
          first.equitySats !== second.equitySats || first.supply !== second.supply) {
        throw new PoolHeadChanged('Pair moved during index verification')
      }
      assert.notEqual(first.script, second.script, 'Pair must bind different vault scripts')
      const limitsIfIdle = first.limitsIfIdle.map((limit, index) => ({
        ...limit, maxStakeSats: Math.max(limit.maxStakeSats, second.limitsIfIdle[index].maxStakeSats),
      }))
      const vaultDetails = details.map((detail, slot) => {
        const { outpoint, phase, controlAssetId, script, renewal, reportedWatch, admissionClosesAt,
          blockers, limitsIfIdle, round, exposure } = detail
        return { outpoint, phase, controlAssetId, script, equitySats: vaults[slot].snapshot.navSats,
          renewal, reportedWatch, admissionClosesAt, blockers, limitsIfIdle, round, exposure }
      })
      const indexed = { ...first, vaults: vaultDetails, limitsIfIdle, totalSats: String(BigInt(first.totalSats) + BigInt(second.totalSats)),
        admissionClosesAt: Math.min(first.admissionClosesAt ?? 0, second.admissionClosesAt ?? 0) || null,
        blockers: [...new Set(details.flatMap(detail => detail.blockers))] }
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
assert(lanes && (!values.regtest || lanes.includes('primary')), 'Invalid public pool registry')
const active = values.regtest ? lanes : [mutinynet.defaultPool]
if (!values.regtest && mutinynet.defaultPool === 'paired' && mutinynet.activations.elastic) active.push('elastic')
const [rows, ticket, proofAt, publicPools] = await Promise.all([
  Promise.all(active.map(id => inspect(id).catch(() => ({ id, failure: 'unavailable' })))),
  !values.regtest && (archivedPrimary || drand === 'quicknet')
    ? inspectLiveWager(originalWager, { traceRejection: true, archivedPrimary }).catch(() => undefined) : undefined,
  values.check === undefined ? undefined : withIndexer(client => assertRecentQuicknetCheck(client, values.check, drand === 'evmnet' ? drand : undefined)).catch(() => null),
  values.regtest ? undefined : json('/api/lanes').then(body => body.lanes).catch(() => null),
])
const summary = summarizePoolReadiness(rows, Date.now(), values.regtest ? undefined : mutinynet.activations)
const selected = new Set(rows.filter(row => row.drand === drand).map(row => row.id))
const deployment = values.regtest ? undefined : { defaultPool: mutinynet.defaultPool, expectedPools: active, registeredPools: lanes, publicPools }
const { checkedIdle, coverage, blockers } = auditPoolSelection(summary, selected, deployment)
const history = values.regtest ? undefined : auditProofHistory(initialRegistry, await registry().catch(() => undefined), proofAt)
blockers.push(...(history?.blockers ?? []))
if (summary.reportingProofRejection.some(id => selected.has(id)) || history?.rejected) blockers.push('operator-proof-rejection')
if (proofAt === null || (proofAt !== undefined && Date.now() - proofAt > 900000)) blockers.push('invalid-or-stale-check')
else if (!values.regtest && proofAt === undefined) blockers.push('recent-check-required')
const report = { network, drand, operator, observedAt: new Date().toISOString(), restartReady: !blockers.length,
  blockers, proofHistory: history?.proofHistory, proofHistoryObservations: history?.proofHistoryObservations,
  proofFundedAt: proofAt, originalTicket: ticket, ...summary, publicPools, checkedIdle, coverage }
console.log(JSON.stringify(report, null, 2))
if (blockers.length) process.exitCode = 2
