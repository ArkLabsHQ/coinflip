import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { elasticDescriptors, pairedDescriptors } from 'arkade-coinflip/dist/pool-protocol.js'

export const mutinynet = JSON.parse(readFileSync(new URL('../src/services/mutinynet.json', import.meta.url), 'utf8'))
export const mutinynetApp = 'https://' + mutinynet.site

export function mutinynetBeaconPath(pool) {
  return (pool === mutinynet.defaultPool ? '' : '/lanes/' + pool) + '/api/beacon'
}

export function poolVaults(state) {
  if (state.descriptor.beacon?.elasticDirect === 1) {
    const [bank, ...games] = elasticDescriptors(state.descriptor)
    assert(!state.peer && Array.isArray(state.games) && state.games.length === games.length, 'Expected exactly four Direct games')
    assert.deepEqual(state.descriptor, bank, 'Expected treasury first')
    for (const [i, game] of games.entries()) {
      assert.deepEqual(state.games[i]?.descriptor, game, 'Game descriptor differs from the pinned treasury')
    }
    return [state, ...state.games]
  }
  assert(!state.games, 'Unexpected game vaults')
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
  if (vaults.length === 5) {
    const [bank, ...games] = vaults.map(vault => vault.snapshot)
    assert.equal(report.siblingHead, undefined, 'Elastic report has an unexpected peer')
    assert.deepEqual(report.gameHeads, games.map(game => game.outpoint.txid), 'Pool game heads changed')
    assert.equal(report.supply, bank.supply, 'Pool report supply differs from the treasury')
    assert.equal(bank.activeCount, games.filter(game => BigInt(game.navSats) > 0n).length, 'Pool active count changed')
    const equity = games.reduce((sum, game) => sum + BigInt(game.navSats), BigInt(bank.navSats))
    assert.equal(report.equitySats, String(equity), 'Pool report equity differs from the treasury and games')
    // The bank owns the LP supply. A game's packet 32 can predate an LP transfer.
    return report
  }
  assert.equal(report.gameHeads, undefined, 'Unexpected game heads')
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
