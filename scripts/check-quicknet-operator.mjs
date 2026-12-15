import assert from 'node:assert/strict'
import { arkade, networks, RestIndexerProvider, RestOperatorProvider } from '@arkade-os/sdk'
import { quicknetCheck } from 'arkade-coinflip/dist/quicknet-check.js'
import { createPoolGameVault, verifyPoolBootstrap } from 'arkade-coinflip/dist/pool-game-vault.js'
import { mutinynet as policy, mutinynetApp, mutinynetBeaconPath } from './mutinynet-pools.mjs'

const operator = policy.operator
const [mode = 'inspect', raw, ...extra] = process.argv.slice(2)
assert(['inspect', 'check', 'refund'].includes(mode) && !extra.length)
assert((mode === 'inspect' && raw === undefined) || /^[a-f0-9]{64}:(?:0|[1-9][0-9]{0,9})$/.test(raw),
  'Use inspect, check or refund with the exact funding transaction ID and output number separated by a colon')
const response = await fetch(mutinynetApp + mutinynetBeaconPath, {
  signal: AbortSignal.timeout(10000), redirect: 'error',
})
assert(response.ok, 'Pool unavailable')
const { descriptor } = await response.json()
assert.equal(descriptor.network, 'mutinynet')
assert.equal(descriptor.operatorUrl.replace(/\/$/, ''), operator)
assert.equal(descriptor.bootstrapTxid, policy.activations.elastic)
assert.equal(descriptor.beacon?.elasticDirect, 1)
assert.equal(descriptor.beacon.drand, 'evmnet')
const indexer = new RestIndexerProvider(operator)
const client = await arkade.Arkade.connect({ arkade: new RestOperatorProvider(operator), indexer, network: networks.mutinynet })
try {
  await verifyPoolBootstrap(createPoolGameVault(client, descriptor), descriptor, indexer)
  const check = quicknetCheck(client, descriptor.operatorPayoutPkScript, descriptor.beacon.drand)
  console.log(JSON.stringify({ network: 'mutinynet', address: check.address, amount: check.amount, round: check.round }))
  if (raw) {
    const [txid, n] = raw.split(':')
    const point = { txid, vout: Number(n) }
    if (mode !== 'inspect') console.log(JSON.stringify({ submitted: await check.submit(point, mode) }))
    const result = await check.inspect(point)
    console.log(JSON.stringify(result))
    if (result.status !== 'verified') process.exitCode = 2
  }
} finally {
  await client.dispose()
}
