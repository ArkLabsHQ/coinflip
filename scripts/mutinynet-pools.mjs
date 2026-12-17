import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { elasticDescriptors, validateBeaconVaultPolicy } from 'arkade-coinflip/dist/pool-protocol.js'

export const mutinynet = JSON.parse(readFileSync(new URL('../src/services/mutinynet.json', import.meta.url), 'utf8'))
assert.equal(mutinynet.defaultPool, 'elastic', 'MutinyNet requires the Elastic pool')
assert.deepEqual(Object.keys(mutinynet.activations), ['elastic'])
assert.deepEqual(Object.keys(mutinynet.shareAssets), ['elastic'])
assert.match(mutinynet.activations.elastic, /^[a-f0-9]{64}$/)
assert.match(mutinynet.shareAssets.elastic, /^[a-f0-9]{64}0100$/)
export const mutinynetApp = 'https://' + mutinynet.site
export const mutinynetBeaconPath = '/api/beacon'

export function poolVaults(state, network = 'mutinynet', operator = mutinynet.operator) {
  const descriptor = state.descriptor
  assert.equal(descriptor.network, network, 'Unexpected pool network')
  assert.equal(descriptor.operatorUrl?.replace(/\/$/, ''), operator, 'Unexpected pool operator')
  if (network === 'mutinynet') {
    assert.equal(descriptor.bootstrapTxid, mutinynet.activations.elastic, 'Unexpected Elastic activation')
    assert.equal(descriptor.shareAssetId, mutinynet.shareAssets.elastic, 'Unexpected Elastic share token')
    assert.equal(descriptor.beacon.partialFill, mutinynet.partialFill, 'Unexpected Elastic contract series')
  }
  assert.equal(validateBeaconVaultPolicy(descriptor.beacon).elasticDirect, 1, 'Expected an Elastic pool')
  const [bank, ...games] = elasticDescriptors(state.descriptor)
  assert(Array.isArray(state.games) && state.games.length === games.length, 'Expected exactly four Elastic games')
  assert.deepEqual(state.descriptor, bank, 'Expected treasury first')
  for (const [i, game] of games.entries()) {
    assert.deepEqual(state.games[i]?.descriptor, game, 'Game descriptor differs from the pinned treasury')
  }
  return [state, ...state.games]
}

export function ledgerForVault(report, [treasury, ...vaults]) {
  const bank = treasury.snapshot
  const games = vaults.map(game => game.snapshot)
  assert.equal(report.head, bank.outpoint.txid, 'Pool head changed')
  assert.deepEqual(report.gameHeads, games.map(game => game.outpoint.txid), 'Pool game heads changed')
  assert.equal(report.supply, bank.supply, 'Pool report supply differs from the treasury')
  assert.equal(bank.activeCount, games.filter(game => BigInt(game.navSats) > 0n).length, 'Pool active count changed')
  const equity = games.reduce((sum, game) => sum + BigInt(game.navSats), BigInt(bank.navSats))
  assert.equal(report.equitySats, String(equity), 'Pool report equity differs from the treasury and games')
  return report
}
