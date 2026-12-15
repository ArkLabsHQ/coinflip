import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { arkade, networks, RestIndexerProvider, RestOperatorProvider } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { recoverBeaconReceipt, verifyFlipReceipt } from 'arkade-coinflip/beacon-vault'
import { fetchArcadeRound } from 'arkade-coinflip/beacon-receipt'
import { poolRenewalSchedule } from 'arkade-coinflip'
import { createPoolGameVault, verifyPoolBootstrap, readPoolGamePosition, poolGameSnapshot } from 'arkade-coinflip/dist/pool-game-vault.js'
import { readPublicJson } from './public-read.mjs'
import { ledgerForVault, mutinynet as policy, mutinynetApp as app, mutinynetBeaconPath, poolVaults } from './mutinynet-pools.mjs'

const operator = policy.operator
export const originalWager = '16c317b3ad1e2a27c5927a7353aa24338572c2eb1c834da0648861d7fd67ae1f'
const validId = id => typeof id === 'string' && id.length === 64 && /^[a-f0-9]{64}$/.test(id)

function assertPinnedVault(descriptor, lane, historical = false) {
  const allowed = historical ? policy.historical : [policy.activations[lane]]
  assert(descriptor?.network === 'mutinynet' &&
    validId(descriptor.bootstrapTxid) && allowed.includes(descriptor.bootstrapTxid) &&
    (lane === 'elastic') === (descriptor.beacon?.elasticDirect === 1) &&
    (lane !== 'elastic' || descriptor.beacon.drand === 'evmnet') &&
    typeof descriptor.operatorUrl === 'string' &&
    descriptor.operatorUrl.replace(/\/$/, '') === operator, `Expected the pinned MutinyNet ${lane} vault descriptor`)
}

export function readArchivedPrimary(path) {
  let descriptor
  try { descriptor = JSON.parse(readFileSync(path, 'utf8')) }
  catch { throw new Error('Cannot read the archived vault descriptor JSON') }
  assertPinnedVault(descriptor, 'primary', true)
  assert(descriptor.version === 1 && descriptor.beacon?.games === 2 &&
    Array.isArray(descriptor.checkpointPsbts) && descriptor.checkpointPsbts.length === 2,
  'Expected a vault descriptor with both bootstrap checkpoints')
  return descriptor
}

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
export async function inspectLiveWager(requested, { archivedPrimary, lane } = {}) {
  const publicData = path => readPublicJson(app + mutinynetBeaconPath + path)
  let state, vaults, archived = archivedPrimary !== undefined
  if (archived) {
    assert(!lane || lane === 'primary', 'Archived inspection requires the primary lane')
    assert.equal(requested, originalWager, 'Archived inspection requires the original MutinyNet order')
    assertPinnedVault(archivedPrimary, 'primary', true)
    state = { descriptor: archivedPrimary }
  } else {
    assert(lane === undefined || lane === 'elastic', 'Only Elastic is live on MutinyNet')
    state = await publicData('')
    assertPinnedVault(state?.descriptor, 'elastic')
    vaults = poolVaults(state)
  }
  const explicit = requested?.trim().toLowerCase()
  const candidates = explicit ? [explicit] : await sharedOrders(vaults, publicData)
  if (!candidates.length) return
  assert(candidates.every(validId), 'Expected a live wager transaction ID')
  const indexer = new RestIndexerProvider(operator)
  const client = await arkade.Arkade.connect({ arkade: new RestOperatorProvider(operator), indexer, network: networks.mutinynet })
  try {
    let orderTxid = candidates[0], slot, sourceLane = archived ? 'primary' : 'elastic'
    if (!archived) {
      const selected = await chooseGameVault(client, state.games, candidates)
      if (selected) {
        ({ state, slot, orderTxid } = selected)
      } else if (explicit) {
        // Old bare links are hints only. Verify each receipt against its original activation.
        const proposed = (await publicData('/receipts/' + explicit).catch(() => undefined))?.receiptVault
        if (!proposed || proposed.bootstrapTxid === state.descriptor.bootstrapTxid) return
        const priorLane = Object.entries(policy.activations).find(([, txid]) => txid === proposed.bootstrapTxid)?.[0]
        sourceLane = priorLane ?? 'primary'
        assertPinnedVault(proposed, sourceLane, priorLane === undefined)
        archived = true
        state = { descriptor: proposed }
      } else return
    }
    const { descriptor } = state
    const source = { ...(archived && { descriptorSource: 'archive' }), lane: sourceLane,
      ...(slot !== undefined && { vault: slot + 1 }), controlAssetId: descriptor.controlAssetId }
    const vault = createPoolGameVault(client, descriptor)
    await verifyPoolBootstrap(vault, descriptor, indexer)
    let evidence
    const receipt = await recoverBeaconReceipt(client, descriptor, orderTxid, undefined, observed => { evidence = observed })
    if (receipt === 'refunded') return { ...source, orderTxid, status: 'refunded', settledAt: null }
    if (receipt) assert(receipt.orderTxid === orderTxid && receipt.drand === descriptor.beacon.drand && verifyFlipReceipt(receipt), 'Invalid indexed settlement')
    // An order may still be unindexed, unadmitted or between renewal outputs.
    // Do not fabricate pending times or use the API response as proof.
    if (!receipt && !evidence) return
    assert(evidence && evidence.orderTxid === orderTxid && validId(evidence.admissionTxid), 'Missing admission evidence')
    assert.equal(evidence.settlementTxid, receipt?.txid ?? null)
    const { round, drawAt, headTxid } = evidence
    const sameHead = !receipt && headTxid === state.snapshot?.outpoint.txid
    const settlementIssue = sameHead && state.snapshot.batch?.round === round ? state.settlementIssue : undefined
    let renewal, verifiedHead
    if (sameHead || (archived && !receipt)) {
      const current = await readPoolGamePosition(vault, descriptor, indexer, { includeExpired: true })
      if (current?.coin.txid === headTxid && current.coin.vout === 0 && current.state.batch?.round === round) {
        renewal = poolRenewalSchedule(poolGameSnapshot(current))
        if (sameHead) assert.deepEqual(poolRenewalSchedule(state.snapshot), renewal, 'Pool reported a different renewal window')
        verifiedHead = current
      }
    }
    if (archived && !receipt) assert(verifiedHead, 'Archived wager no longer matches the funded vault head')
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
      ...evidence, ...source, ...(archived && verifiedHead && { indexedEquitySats: String(verifiedHead.state.navSats) }),
      renewal, ...(verifiedHead && { indexedHead: { vout: verifiedHead.coin.vout, navSats: String(verifiedHead.state.navSats),
        lockedStakeSats: String(BigInt(verifiedHead.coin.value) - verifiedHead.state.navSats - 330n) } }),
      status: receipt ? 'settled' : 'pending', proof, observedAt, settlementIssue,
      ...(receipt ? { roll: receipt.roll, payoutSats: receipt.payoutSats } :
        { pendingSinceDrawSec: observedAt >= drawAt ? observedAt - drawAt : null }),
    }
  } finally { await client.dispose() }
}
