import assert from 'node:assert/strict'
import { arkade, networks, RestIndexerProvider, RestOperatorProvider, Transaction } from '@arkade-os/sdk'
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
const { descriptor, snapshot } = await get('')
assert.equal(descriptor.network, 'regtest')
assert.equal(descriptor.operatorUrl, stack.ark)
const report = await get('/activity')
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
  let omit = true, active = 0, peak = 0, sourceReads = 0, checkpointReads = 0
  client.indexer.getVirtualTxs = async (ids, ...args) => {
    assert(ids.length > 0 && ids.length <= 24)
    assert.equal(new Set(ids).size, ids.length)
    if (ids.includes(admission.txid)) sourceReads++
    if (ids.includes(checkpoint)) checkpointReads++
    peak = Math.max(peak, ++active)
    try {
      const result = await fetchGroup(ids, ...args)
      const rows = result.txs.toReversed()
      if (omit && ids.includes(checkpoint)) {
        return { ...result, txs: rows.filter(row => decode(row).id !== checkpoint) }
      }
      return { ...result, txs: rows }
    } finally { active-- }
  }
  const replay = () => readPoolActivity(client, descriptor, snapshot, { requireCurrent: true })
  await assert.rejects(replay(), /Missing pool history transaction/)
  assert.equal(active, 0)
  assert.equal(sourceReads, 1)
  assert.equal(checkpointReads, 1)

  // A failed replay must leave no verified prefix. Unordered rows still have to match by ID.
  omit = false
  const recovered = await replay()
  assert(matchesPoolActivity(recovered, report))
  assert.equal(sourceReads, 2)
  assert.equal(checkpointReads, 2)
  assert.deepEqual(await replay(), recovered)
  assert.equal(sourceReads, 2)
  assert.equal(checkpointReads, 2)
  assert(peak <= 4)
  if (report.events.length > 24) assert.equal(peak >= 2, true)
  console.log('Verified ordered pool history, missing checkpoint recovery and prefix reuse', { head: report.head, peak })
} finally { await client.dispose() }
