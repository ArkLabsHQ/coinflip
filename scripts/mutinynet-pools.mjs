import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { pairedDescriptors } from 'arkade-coinflip/dist/pool-protocol.js'

export const mutinynet = JSON.parse(readFileSync(new URL('../src/services/mutinynet.json', import.meta.url), 'utf8'))
export const mutinynetApp = 'https://' + mutinynet.site

export function mutinynetBeaconPath(pool) {
  return (pool === mutinynet.defaultPool ? '' : '/lanes/' + pool) + '/api/beacon'
}

export function poolVaults(state) {
  if (state.descriptor.beacon?.pairedDirect !== 1) {
    assert(!state.peer, 'Unexpected peer for a single vault')
    return [state]
  }
  const [first, second] = pairedDescriptors(state.descriptor)
  assert.deepEqual(state.descriptor, first, 'Primary descriptor does not control the first vault')
  assert.deepEqual(state.peer?.descriptor, second, 'Peer descriptor differs from the pinned pair')
  return [state, state.peer]
}

/** Present the shared report relative to the selected vault, preserving every event. */
export function ledgerForVault(report, vaults, slot = 0) {
  if (!report) return
  assert.equal(report.head, vaults[0].snapshot?.outpoint.txid, 'Pool head changed')
  if (vaults.length === 1) {
    assert.equal(report.siblingHead, undefined, 'Single vault report has an unexpected peer')
    return report
  }
  assert.equal(report.siblingHead, vaults[1].snapshot?.outpoint.txid, 'Pool peer head changed')
  assert.equal(vaults[0].snapshot.supply, vaults[1].snapshot.supply, 'Pool share supply changed')
  assert.equal(report.supply, vaults[0].snapshot.supply, 'Pool report supply differs from the current vaults')
  assert.equal(report.equitySats, String(BigInt(vaults[0].snapshot.navSats) + BigInt(vaults[1].snapshot.navSats)),
    'Pool report equity differs from the current vaults')
  return slot === 0 ? report : { ...report, head: report.siblingHead, siblingHead: report.head }
}
