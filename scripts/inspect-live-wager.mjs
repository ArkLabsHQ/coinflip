import assert from 'node:assert/strict'
import { arkade, networks, RestIndexerProvider, RestOperatorProvider } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { recoverBeaconReceipt, verifyFlipReceipt } from 'arkade-coinflip/beacon-vault'
import { fetchArcadeRound } from 'arkade-coinflip/beacon-receipt'
import { poolRenewalSchedule } from 'arkade-coinflip'
import { createPoolGameVault, verifyPoolBootstrap, readPoolGamePosition, poolGameSnapshot } from 'arkade-coinflip/dist/pool-game-vault.js'
import { readPublicJson } from './public-read.mjs'
import { ledgerForVault, mutinynet as policy, mutinynetApp as app, mutinynetBeaconPath, poolVaults } from './mutinynet-pools.mjs'

const operator = policy.operator
const validId = id => typeof id === 'string' && id.length === 64 && /^[a-f0-9]{64}$/.test(id)

async function sharedOrders(vaults, publicData) {
  const rounds = new Set(vaults.filter(vault => vault.snapshot?.phase === 'funded').map(vault => vault.snapshot.batch?.round))
  const recent = vaults.flatMap(vault => vault.recent?.[0]?.orderTxid ?? [])
  if (!rounds.size || vaults.some(vault => !vault.snapshot)) return recent.filter(validId)
  const report = ledgerForVault(await publicData('/activity'), vaults)
  const admissions = report.events.filter(event => event.kind === 'admission' && rounds.has(event.round)).map(event => event.txid)
  return [...new Set([...admissions.slice(0, vaults.length), ...recent])].filter(validId)
}

async function chooseGameVault(client, vaults, orderTxids) {
  const byScript = new Map(vaults.map((state, slot) => {
    const vault = createPoolGameVault(client, state.descriptor)
    return [hex.encode(vault.pkScript), { state, slot }]
  }))
  const { vtxos } = await client.indexer.getVtxos({
    outpoints: orderTxids.map(txid => ({ txid, vout: 0 })), spendableOnly: false,
  })
  for (const orderTxid of orderTxids) {
    const coin = vtxos.find(value => value.txid === orderTxid && value.vout === 0)
    const match = byScript.get(coin?.script)
    if (match && coin.assets?.length === 1 && coin.assets[0].assetId === match.state.descriptor.controlAssetId &&
        coin.assets[0].amount === 1n) return { ...match, orderTxid }
  }
}

/** Indexer times are Unix seconds. A proof fetched now cannot date its first publication. */
export async function inspectLiveWager(requested) {
  const publicData = path => readPublicJson(app + mutinynetBeaconPath + path)
  const explicit = requested?.trim().toLowerCase()
  if (explicit) assert(validId(explicit), 'Expected a live wager transaction ID')
  const vaults = poolVaults(await publicData(''))
  const candidates = explicit ? [explicit] : await sharedOrders(vaults, publicData)
  if (!candidates.length) return
  const indexer = new RestIndexerProvider(operator)
  const client = await arkade.Arkade.connect({ arkade: new RestOperatorProvider(operator), indexer, network: networks.mutinynet })
  try {
    const selected = await chooseGameVault(client, vaults.slice(1), candidates)
    if (!selected) return
    const { state, slot, orderTxid } = selected
    const { descriptor } = state
    const source = { lane: 'elastic', vault: slot + 1, controlAssetId: descriptor.controlAssetId }
    const vault = createPoolGameVault(client, descriptor)
    await verifyPoolBootstrap(vault, descriptor, indexer)
    let evidence
    const receipt = await recoverBeaconReceipt(client, descriptor, orderTxid, undefined, observed => { evidence = observed })
    assert.notEqual(receipt, 'refunded', 'An atomic admission cannot be refunded')
    if (receipt) assert(receipt.orderTxid === orderTxid && receipt.drand === descriptor.beacon.drand && verifyFlipReceipt(receipt), 'Invalid indexed settlement')
    // An order may still be unindexed, unadmitted or between renewal outputs.
    // Do not fabricate pending times or use the API response as proof.
    if (!receipt && !evidence) return
    assert(evidence && evidence.orderTxid === orderTxid && evidence.admissionTxid === orderTxid &&
      evidence.drand === 'evmnet', 'Missing elastic admission evidence')
    assert.equal(evidence.settlementTxid, receipt?.txid ?? null)
    const { round, drawAt, headTxid } = evidence
    const sameHead = !receipt && headTxid === state.snapshot?.outpoint.txid
    const settlementIssue = sameHead && state.snapshot.batch?.round === round ? state.settlementIssue : undefined
    let renewal, verifiedHead
    if (sameHead) {
      const current = await readPoolGamePosition(vault, descriptor, indexer, { includeExpired: true })
      if (current?.coin.txid === headTxid && current.coin.vout === 0 && current.state.batch?.round === round) {
        renewal = poolRenewalSchedule(poolGameSnapshot(current))
        assert.deepEqual(poolRenewalSchedule(state.snapshot), renewal, 'Pool reported a different renewal window')
        verifiedHead = current
      }
    }
    let proof = receipt ? 'verified-in-settlement' : 'scheduled'
    if (!receipt && Date.now() >= drawAt * 1000) {
      try {
        await fetchArcadeRound(round, { retryNotFound: true }, descriptor.beacon.drand)
        proof = 'verified-from-relay'
      } catch {
        proof = 'unavailable'
      }
    }
    const observedAt = Math.floor(Date.now() / 1000)
    return {
      ...evidence, ...source,
      renewal, ...(verifiedHead && { indexedHead: { vout: verifiedHead.coin.vout, navSats: String(verifiedHead.state.navSats),
        lockedStakeSats: String(BigInt(verifiedHead.coin.value) - verifiedHead.state.navSats - 330n) } }),
      status: receipt ? 'settled' : 'pending', proof, observedAt, settlementIssue,
      ...(receipt ? { roll: receipt.roll, payoutSats: receipt.payoutSats } :
        { pendingSinceDrawSec: observedAt >= drawAt ? observedAt - drawAt : null }),
    }
  } finally { await client.dispose() }
}
