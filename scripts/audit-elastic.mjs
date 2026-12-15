import assert from 'node:assert/strict'
import { hex } from '@scure/base'
import { fundedBeaconExposure } from 'arkade-coinflip/dist/beacon-market.js'
import { createPoolGameVault, readElasticPoolSnapshots } from 'arkade-coinflip/dist/pool-game-vault.js'
import { PoolHeadChanged } from 'arkade-coinflip/dist/pool-activity.js'
import { defaultStakeLimits, inspectPoolReadiness } from 'arkade-coinflip/dist/pool-readiness.js'
import { POOL_RESERVE_SATS, poolKeeperPriorityAt, poolRenewalSchedule, reportedPoolWatch } from 'arkade-coinflip/dist/pool-protocol.js'
import { ledgerForVault } from './mutinynet-pools.mjs'

export async function inspectElasticPool(client, vaults, report) {
  const [bank] = vaults
  if (report) {
    try { ledgerForVault(report, vaults) }
    catch { throw new PoolHeadChanged('Pool changed during the activity read') }
  }
  // Bank replay authenticates the activation, every split, draw, LP transfer and
  // all five heads. Obtain the expiry and renewal metadata for each script too.
  const [indexed, snapshots] = await Promise.all([
    inspectPoolReadiness(client, bank, report),
    readElasticPoolSnapshots(client, bank.descriptor, client.indexer),
  ])
  const scripts = vaults.map(({ descriptor }) => hex.encode(createPoolGameVault(client, descriptor).pkScript))
  return reconcileElasticPool(vaults, indexed, snapshots, scripts)
}

export function reconcileElasticPool(vaults, indexed, snapshots, scripts, now = Date.now()) {
  assert(vaults.length === 5 && snapshots.length === 5 && scripts.length === 5 && new Set(scripts).size === 5,
    'Expected five distinct vault scripts')
  const bank = snapshots[0]
  assert.equal(scripts[0], indexed.script)
  assert.equal(indexed.controlAssetId, vaults[0].descriptor.controlAssetId)
  assert.equal(indexed.shareAssetId, vaults[0].descriptor.shareAssetId)
  assert.equal(indexed.bootstrapTxid, vaults[0].descriptor.bootstrapTxid)
  const heads = [indexed.head, ...indexed.gameHeads]
  if (heads.length !== 5 || snapshots.some((snapshot, i) => !snapshot ||
      snapshot.outpoint.txid !== heads[i] || snapshot.outpoint.txid !== vaults[i].snapshot?.outpoint.txid ||
      snapshot.outpoint.vout !== vaults[i].snapshot?.outpoint.vout)) {
    throw new PoolHeadChanged('Treasury or game moved during index verification')
  }
  assert.equal(bank.phase, 'idle')
  assert.equal(bank.supply, indexed.supply)
  assert.equal(snapshots.slice(1).filter(slot => BigInt(slot.navSats) > 0n).length, bank.activeCount)
  const sum = field => snapshots.reduce((n, snapshot) => n + BigInt(snapshot[field]), 0n)
  const total = sum('valueSats'), equity = sum('navSats')
  assert.equal(String(equity), indexed.equitySats)
  assert.equal(String(total - equity - 5n * POOL_RESERVE_SATS), indexed.lockedStakeSats)
  const blockers = new Set(indexed.blockers)
  const details = snapshots.map((snapshot, i) => {
    const claim = vaults[i]
    assert.deepEqual(claim.snapshot, snapshot, 'Public vault differs from its indexed state')
    const { descriptor, status, admissionPause, settlementIssue, rejectedBatch } = claim
    const { outpoint, phase, navSats, admissionClosesAt } = snapshot
    const renewal = poolRenewalSchedule(snapshot)
    const reportedWatch = reportedPoolWatch(claim, snapshot, now)
    const reasons = []
    if (phase === 'funded') reasons.push('funded-batch')
    if (status !== 'ready' || admissionPause || settlementIssue || rejectedBatch) reasons.push('keeper-not-ready')
    if (!snapshot.readyForOperations || !admissionClosesAt || admissionClosesAt <= now) reasons.push('short-lifetime')
    if (reportedWatch?.status !== 'registered') reasons.push('renewal-unconfirmed')
    for (const reason of reasons) blockers.add(reason)
    return {
      role: i ? 'game-' + 'ABCD'[i - 1] : 'treasury', controlAssetId: descriptor.controlAssetId,
      script: scripts[i], outpoint, phase, equitySats: navSats, totalSats: snapshot.valueSats,
      renewal, reportedWatch, admissionClosesAt, reportedStatus: status, admissionPause, settlementIssue,
      keeperPriorityAt: renewal.kind === 'time' && reportedWatch?.status !== 'keeper-only' ? poolKeeperPriorityAt(renewal) : undefined,
      round: snapshot.batch?.round, exposure: phase === 'funded' ? fundedBeaconExposure(descriptor, snapshot) : undefined,
      limitsIfIdle: i ? defaultStakeLimits(Number(navSats), descriptor) : [], blockers: reasons,
    }
  })
  // Neither bank cash nor a combination of smaller vaults can back a wager.
  const limitsIfIdle = details[1].limitsIfIdle.map((limit, index) => ({
    ...limit, maxStakeSats: Math.max(...details.slice(1).map(game => game.limitsIfIdle[index].maxStakeSats)),
  }))
  return {
    ...indexed, vaults: details, activeCount: bank.activeCount, limitsIfIdle, totalSats: String(total),
    admissionClosesAt: Math.min(...details.map(v => v.admissionClosesAt ?? 0)) || null,
    blockers: [...blockers],
  }
}
