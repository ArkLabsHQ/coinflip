import assert from 'node:assert/strict'
import { arkade, asset, networks, RestIndexerProvider, RestOperatorProvider, Transaction } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { matchesPoolActivity, readPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import { checkProject, stack } from './beacon-regtest.mjs'

const port = Number(process.env.COINFLIP_BEACON_PORT || 49113)
assert(Number.isInteger(port) && port > 1023 && port < 65536)
checkProject()
const url = 'http://127.0.0.1:' + port + '/api/beacon'
async function get(path) {
  const response = await fetch(url + path, { redirect: 'error', signal: AbortSignal.timeout(60000) })
  assert(response.ok)
  return response.json()
}
const { descriptor, snapshot, games } = await get('')
assert.equal(descriptor.network, 'regtest')
assert.equal(descriptor.operatorUrl, stack.ark)
assert.equal(descriptor.beacon.elasticDirect, 1)
assert.equal(games.length, 4)
const heads = [snapshot, ...games.map(game => game.snapshot)]
const report = await get('/activity')
assert.deepEqual(report.gameHeads, heads.slice(1).map(game => game.outpoint.txid))
assert.equal(report.equitySats, String(heads.reduce((sum, head) => sum + BigInt(head.navSats), 0n)))
assert.equal(report.supply, snapshot.supply)
assert.equal(report.head, snapshot.outpoint.txid, 'Expected a stable regtest vault')
const admission = report.events.find(event => event.kind === 'admission')
assert(admission, 'Complete a wager in the local regtest vault first')

const indexer = new RestIndexerProvider(stack.ark)
const client = await arkade.Arkade.connect({ arkade: new RestOperatorProvider(stack.ark), indexer, network: networks.regtest })
try {
  const fetchGroup = client.indexer.getVirtualTxs.bind(client.indexer)
  const decode = psbt => Transaction.fromPSBT(base64.decode(psbt))
  const tx = decode((await fetchGroup([admission.txid])).txs[0])
  assert.equal(tx.id, admission.txid)
  const checkpoint = hex.encode(tx.getInput(0).txid)
  const unexpected = (await fetchGroup([checkpoint])).txs.find(row => decode(row).id === checkpoint)
  assert(unexpected, 'Expected the admission checkpoint in the local index')
  const genesis = hex.encode(asset.AssetId.fromString(descriptor.controlAssetId).txid)
  const activation = descriptor.bootstrapTxid
  const bootstrap = [genesis, activation]
  let fault, active = 0, peak = 0
  const groups = [], tips = []
  const fetchCoins = client.indexer.getVtxos.bind(client.indexer)
  client.indexer.getVtxos = async (options, ...args) => {
    tips.push(options.outpoints)
    const result = await fetchCoins(options, ...args)
    return fault === 'head' ? { ...result, vtxos: result.vtxos.slice(1) } : result
  }
  client.indexer.getVirtualTxs = async (ids, ...args) => {
    assert(ids.length > 0 && ids.length <= 24)
    assert.equal(new Set(ids).size, ids.length)
    groups.push(ids.slice())
    peak = Math.max(peak, ++active)
    try {
      const result = await fetchGroup(ids, ...args)
      const rows = result.txs.toReversed()
      const missing = fault === 'genesis' ? genesis : fault === 'checkpoint' ? checkpoint : undefined
      if (missing && ids.includes(missing)) {
        return { ...result, txs: rows.filter(row => decode(row).id !== missing) }
      }
      if (ids.includes(activation)) {
        if (fault === 'duplicate') {
          const row = rows.find(row => decode(row).id === activation)
          assert(row, 'Expected the activation transaction in the local index')
          rows.push(row)
        }
        if (fault === 'unrequested') rows.push(unexpected)
      }
      return { ...result, txs: rows }
    } finally { active-- }
  }
  const replay = (overrides = {}) => readPoolActivity(client, descriptor, { ...snapshot, ...overrides }, { requireCurrent: true })
  function checkCold(calls) {
    assert.deepEqual(calls[0]?.toSorted(), bootstrap.toSorted())
    for (const id of bootstrap) assert.equal(calls.filter(ids => ids.includes(id)).length, 1)
  }
  for (const [mode, error] of [
    ['genesis', /missing transaction/i],
    ['duplicate', /duplicate transaction/i],
    ['unrequested', /unrequested transaction/i],
  ]) {
    fault = mode
    await assert.rejects(replay(), error)
    assert.equal(active, 0)
    assert.equal(groups.length, 1)
    checkCold(groups.splice(0))
  }

  function checkReplay() {
    assert.equal(active, 0)
    checkCold(groups)
    for (const id of [admission.txid, checkpoint]) {
      assert.equal(groups.filter(ids => ids.includes(id)).length, 1)
    }
    groups.length = 0
  }
  fault = 'checkpoint'
  await assert.rejects(replay(), /missing transaction/i)
  checkReplay()
  fault = undefined
  const recovered = await replay()
  assert(matchesPoolActivity(recovered, report))
  checkReplay()
  tips.length = 0
  assert.deepEqual(await replay(), recovered)
  assert.deepEqual(tips, [heads.map(head => head.outpoint)])
  fault = 'head'
  await assert.rejects(replay(), /Missing or inconsistent elastic vault head/)
  fault = undefined
  await assert.rejects(replay({ expiresAt: snapshot.expiresAt + 1000 }), /snapshot differs/)
  await assert.rejects(replay({ navSats: String(BigInt(snapshot.navSats) + 1n) }), /snapshot differs/)
  assert.deepEqual(await replay(), recovered)
  assert.deepEqual(groups, [], 'An unchanged pool fetched its transaction history again')
  assert(peak <= 4)
  console.log('Verified Elastic history, incomplete index recovery and five-head revalidation', { head: report.head, peak })
} finally { await client.dispose() }
