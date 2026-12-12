import assert from 'node:assert/strict'
import { arkade, networks, RestIndexerProvider, RestOperatorProvider, Transaction } from '@arkade-os/sdk'
import { fetchRound, timeOfRound } from '@arkade-os/spellbook/quicknet'
import { base64, hex } from '@scure/base'
import { beaconOrderContract, followBeaconRenewals, recoverBeaconReceipt, verifyFlipReceipt } from 'arkade-coinflip/beacon-vault'
import { createPoolGameVault, verifyPoolBootstrap } from 'arkade-coinflip/dist/pool-game-vault.js'

const app = 'https://coinflip.mutinynet.arkade.sh'
const operator = 'https://mutinynet.arkade.sh'
const validId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)

async function publicData(path) {
  const response = await fetch(app + '/api/beacon' + path, { redirect: 'error', signal: AbortSignal.timeout(10000) })
  assert(response.ok, 'MutinyNet vault data unavailable')
  return response.json()
}

async function transaction(indexer, id) {
  assert(validId(id))
  const { txs } = await indexer.getVirtualTxs([id])
  assert.equal(txs.length, 1)
  const tx = Transaction.fromPSBT(base64.decode(txs[0]))
  assert.equal(tx.id, id)
  return tx
}

async function chooseOrder(state, indexer) {
  if (state.snapshot?.phase !== 'funded') return state.recent?.[0]?.orderTxid
  const activity = await publicData('/activity')
  assert.equal(activity.head, state.snapshot.outpoint.txid, 'Vault changed while selecting a live wager. Retry.')
  const round = state.snapshot.batch.round
  const admitted = activity.events.find(e => e.kind === 'admission' && e.round === round)
  if (!admitted) return
  const tx = await transaction(indexer, admitted.txid)
  const first = tx.getInput(1)
  assert.equal(first.index, 0)
  const checkpoint = await transaction(indexer, hex.encode(first.txid))
  assert.equal(checkpoint.inputsLength, 1)
  assert.equal(checkpoint.getInput(0).index, 0)
  return hex.encode(checkpoint.getInput(0).txid)
}

function timestamp(coin) {
  const seconds = coin?.createdAt?.getTime() / 1000
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null
}

const elapsed = (a, b) => a !== null && b !== null && b >= a ? b - a : null

/** Indexer times are Unix seconds. A proof fetched now cannot date its first publication. */
export async function inspectLiveWager(requested) {
  const state = await publicData('')
  const { descriptor } = state
  assert.equal(descriptor?.network, 'mutinynet')
  assert.equal(descriptor.operatorUrl.replace(/\/$/, ''), operator)
  const indexer = new RestIndexerProvider(operator)
  const orderTxid = requested?.trim().toLowerCase() || await chooseOrder(state, indexer)
  if (!orderTxid) return
  assert(validId(orderTxid), 'Expected a live wager transaction ID')
  const client = await arkade.Arkade.connect({ arkade: new RestOperatorProvider(operator), indexer, network: networks.mutinynet })
  try {
    await verifyPoolBootstrap(createPoolGameVault(client, descriptor), descriptor, indexer)
    let pending
    const receipt = await recoverBeaconReceipt(client, descriptor, orderTxid, event => {
      if (event.admission) pending = event
    })
    if (receipt === 'refunded') return { orderTxid, status: 'refunded', settledAt: null }
    if (receipt) assert(receipt.orderTxid === orderTxid && verifyFlipReceipt(receipt), 'Invalid indexed settlement')
    const details = receipt ?? pending?.admission
    const script = beaconOrderContract(client, descriptor).pkScript
    const order = await followBeaconRenewals(client, { txid: orderTxid, vout: 0 }, script, [44])
    if (!details) return { orderTxid, status: 'pending', admittedAt: null, settledAt: null }
    assert(validId(order.arkTxId), 'Missing admission')
    const { round, slot, stakeSats, code } = details
    const ids = [orderTxid, order.arkTxId]
    if (receipt) ids.push(receipt.txid)
    const { vtxos } = await indexer.getVtxos({ outpoints: ids.map(txid => ({ txid, vout: 0 })), spendableOnly: false })
    const [orderedAt, admittedAt, settledAt = null] = ids.map(id => timestamp(vtxos.find(c => c.txid === id && c.vout === 0)))
    const drawAt = timeOfRound(round)
    let proof = receipt ? 'verified-in-settlement' : 'scheduled'
    if (!receipt && Date.now() >= drawAt * 1000) {
      try {
        await fetchRound(round, { retryNotFound: true })
        proof = 'verified-from-relay'
      } catch {
        proof = 'unavailable'
      }
    }
    const observedAt = Math.floor(Date.now() / 1000)
    return {
      orderTxid, status: receipt ? 'settled' : 'pending', round, slot, code, stakeSats, proof,
      admissionTxid: order.arkTxId, settlementTxid: receipt?.txid ?? null,
      settlementIssue: pending && pending.headTxid === state.snapshot?.outpoint.txid &&
        state.snapshot.batch?.round === round ? state.settlementIssue : undefined,
      orderedAt, admittedAt, drawAt, settledAt, observedAt,
      orderToAdmissionSec: elapsed(orderedAt, admittedAt), admissionToDrawSec: elapsed(admittedAt, drawAt),
      drawToSettlementSec: elapsed(drawAt, settledAt), orderToSettlementSec: elapsed(orderedAt, settledAt),
      ...(receipt ? {} : { pendingSinceDrawSec: elapsed(drawAt, observedAt) }),
    }
  } finally { await client.dispose() }
}
