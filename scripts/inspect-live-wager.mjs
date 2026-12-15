import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { arkade, Extension, networks, RestIndexerProvider, RestOperatorProvider, Transaction } from '@arkade-os/sdk'
import { QUICKNET } from '@arkade-os/spellbook/quicknet-clock'
import { base64, hex } from '@scure/base'
import { buildBeaconSettlement, recoverBeaconReceipt, verifyFlipReceipt } from 'arkade-coinflip/beacon-vault'
import { fetchArcadeRound } from 'arkade-coinflip/beacon-receipt'
import { poolRenewalSchedule } from 'arkade-coinflip'
import { createPoolGameVault, verifyPoolBootstrap, readPoolGamePosition, poolGameSnapshot } from 'arkade-coinflip/dist/pool-game-vault.js'
import { readPublicJson } from './public-read.mjs'
import { describeSpend } from './signer-input.mjs'
import { ledgerForVault, mutinynet as policy, mutinynetApp as app, mutinynetBeaconPath, poolVaults } from './mutinynet-pools.mjs'

const operator = policy.operator
export const originalWager = '16c317b3ad1e2a27c5927a7353aa24338572c2eb1c834da0648861d7fd67ae1f'
const validId = id => typeof id === 'string' && id.length === 64 && /^[a-f0-9]{64}$/.test(id)

function assertPinnedVault(descriptor, lane, historical = false) {
  const allowed = historical ? policy.historical : [policy.activations[lane]]
  assert(descriptor?.network === 'mutinynet' &&
    validId(descriptor.bootstrapTxid) && allowed.includes(descriptor.bootstrapTxid) &&
    (lane === 'elastic') === (descriptor.beacon?.elasticDirect === 1) &&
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

async function transaction(indexer, id) {
  assert(validId(id))
  const { txs } = await indexer.getVirtualTxs([id])
  assert.equal(txs.length, 1)
  const tx = Transaction.fromPSBT(base64.decode(txs[0]))
  assert.equal(tx.id, id)
  return tx
}

async function chooseOrder(state, indexer, publicData) {
  if (state.snapshot?.phase !== 'funded') return state.recent?.[0]?.orderTxid
  const activity = await publicData('/activity')
  assert.equal(activity.head, state.snapshot.outpoint.txid, 'Vault changed while selecting a live wager. Retry.')
  const round = state.snapshot.batch.round
  const admitted = activity.events.find(e => e.kind === 'admission' && e.round === round)
  if (!admitted) return
  if (state.descriptor.beacon.directAdmission === 1) return admitted.txid
  const tx = await transaction(indexer, admitted.txid)
  const first = tx.getInput(1)
  assert.equal(first.index, 0)
  const checkpoint = await transaction(indexer, hex.encode(first.txid))
  assert.equal(checkpoint.inputsLength, 1)
  assert.equal(checkpoint.getInput(0).index, 0)
  return hex.encode(checkpoint.getInput(0).txid)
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

function compareRejection(client, descriptor, signature, { arkTx, checkpoints }, reported) {
  const candidateTxid = arkTx.id
  assert(validId(candidateTxid), 'Invalid reconstructed settlement ID')
  let operatorEvidence = 'unavailable'
  if (reported?.operatorEvidence === 'mismatch' ||
      (validId(reported?.candidateTxid) && reported.candidateTxid !== candidateTxid)) {
    operatorEvidence = 'mismatch'
  } else if (reported?.operatorEvidence === 'matched' && reported.candidateTxid === candidateTxid) {
    operatorEvidence = 'matched'
  }
  const emulationContext = operatorEvidence === 'matched' && ['matched', 'mismatch'].includes(reported?.emulationContext)
    ? reported.emulationContext : 'unavailable'
  const extension = Extension.fromTx(arkTx)
  const entries = extension.getEmulatorPacket()?.entries
  const proof = hex.decode(signature)
  const script = createPoolGameVault(client, descriptor).unlock.settle({ arkadeScript: [proof] }).fn.arkadeScript
  const program = hex.encode(script)
  assert(entries?.length === 1 && entries[0].vin === 0 && hex.encode(entries[0].script) === program)
  assert(program.includes('4c6113' + QUICKNET.publicKey) && proof.length === 48)
  assert.equal(hex.encode(entries[0].witness), '0130' + signature)
  assert.equal(hex.encode(extension.getPacketByType(45).serialize()), signature)
  const settlementProgram = {
    sha256: createHash('sha256').update(script).digest('hex'),
    bytes: script.length, proofBytes: proof.length, input: 0,
  }
  const failed = reported?.failedCheck
  const verify = '4c6113' + QUICKNET.publicKey + '7858d7d9a858797b7b7ccc'
  const start = program.indexOf(verify)
  const position = (start + verify.length) / 2 - 1
  const failedCheck = emulationContext === 'matched' && start >= 0 && start % 2 === 0 &&
    program.lastIndexOf(verify) === start && failed?.input === 0 && failed.script === 1 &&
    failed.opcode === 'OP_CHECKSIGFROMSTACK' && failed.position === position
    ? { input: 0, script: 1, position, opcode: 'OP_CHECKSIGFROMSTACK', keyPrefix: '13' } : undefined
  const { startMs, endMs } = reported?.attemptWindow ?? {}
  const logLookup = operatorEvidence === 'matched' && Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs) &&
    startMs > 0 && endMs >= startMs && endMs <= 8.64e15
    ? { key: 'ark_txid=' + candidateTxid, from: new Date(startMs).toISOString(), to: new Date(endMs).toISOString() }
    : undefined
  // Compare reconstructed PSBTs with the actual submitTx arguments. The
  // operator's reply covers only the Ark PSBT, never a signer-side checkpoint.
  const sent = reported?.submission
  let submission
  if (failedCheck && checkpoints.length === 1 && validId(sent?.arkPsbtSha256) &&
      validId(sent?.checkpointPsbtSha256) && ['identical', 'different'].includes(sent?.operatorEcho)) {
    const compare = (tx, observed) => {
      const rebuilt = createHash('sha256').update(tx.toPSBT()).digest('hex')
      const comparison = { rebuilt, observed, identical: rebuilt === observed }
      // A newer PSBT shape must not hide the existing byte comparison or rejection trace.
      try { Object.assign(comparison, describeSpend(tx)) } catch { /* No spend-path comparison available. */ }
      return comparison
    }
    submission = {
      ark: compare(arkTx, sent.arkPsbtSha256),
      checkpoint: compare(checkpoints[0], sent.checkpointPsbtSha256),
      operatorEcho: sent.operatorEcho,
    }
    if (logLookup && submission.ark.identical && submission.checkpoint.identical && sent.operatorEcho === 'identical' &&
        typeof sent.rayId === 'string' && sent.rayId.length === 16 && /^[0-9a-f]{16}$/.test(sent.rayId)) {
      logLookup.rayId = sent.rayId
    }
  }
  return { candidateTxid, operatorEvidence, emulationContext, settlementProgram, failedCheck, logLookup, submission }
}

// The last matched rejection can survive a restart or a different, more
// recent failure. Check it against the current indexed spend independently.
// This diagnostic is never the live issue or evidence of settlement.
function compareStoredHistory(history, head, compare) {
  if (!history || history.txid !== head.coin.txid || history.vout !== head.coin.vout ||
      history.round !== head.state.batch?.round) return
  const { count, firstStartMs, payloadChanges, echoDifferences } = history
  const latest = compare(history.latest)
  if (!latest.failedCheck || !latest.submission || !latest.logLookup ||
      !Number.isSafeInteger(count) || count < 1 ||
      !Number.isSafeInteger(firstStartMs) || firstStartMs < 1 || firstStartMs > Date.parse(latest.logLookup.from) ||
      !Number.isSafeInteger(payloadChanges) || payloadChanges < 0 || payloadChanges >= count ||
      !Number.isSafeInteger(echoDifferences) || echoDifferences < 0 || echoDifferences > count ||
      (latest.submission.operatorEcho === 'different' ? echoDifferences === 0 : echoDifferences === count)) return
  return { count, firstStartMs, payloadChanges, echoDifferences, latest }
}

async function traceSettlement(client, descriptor, head, signature, state, issue) {
  if (descriptor.beacon.drand !== undefined || (issue !== 'unsupported-proof' && !state.rejectionHistory)) return {}
  const { builder } = buildBeaconSettlement(client, descriptor, head, signature)
  const built = await builder.build()
  const compare = reported => compareRejection(client, descriptor, signature, built, reported)
  const rejection = issue === 'unsupported-proof' ? compare(state.rejectedSettlement) : undefined
  const rejectionHistory = compareStoredHistory(state.rejectionHistory, head, compare)
  return { ...(rejection && { rejection }), ...(rejectionHistory && { rejectionHistory }) }
}

/** Indexer times are Unix seconds. A proof fetched now cannot date its first publication. */
export async function inspectLiveWager(requested, { traceRejection = false, archivedPrimary, lane = 'primary' } = {}) {
  assert(typeof lane === 'string' && Object.hasOwn(policy.activations, lane) && validId(policy.activations[lane]),
    'Expected a pinned MutinyNet lane')
  if (archivedPrimary !== undefined) {
    assert.equal(lane, 'primary', 'Archived inspection requires the primary lane')
    assert.equal(requested, originalWager, 'Archived inspection requires the original MutinyNet order')
    assertPinnedVault(archivedPrimary, lane, true)
  }
  const publicData = path => readPublicJson(app + mutinynetBeaconPath(lane) + path)
  let state = await publicData('').catch(error => {
    if (archivedPrimary === undefined) throw error
  })
  let archived = archivedPrimary !== undefined && state?.descriptor?.bootstrapTxid !== archivedPrimary.bootstrapTxid
  if (archived) state = { descriptor: archivedPrimary }
  assertPinnedVault(state?.descriptor, lane, archived)
  if (lane === 'paired') assert(state.descriptor.beacon?.pairedDirect === 1, 'Expected paired Direct vaults')
  const vaults = poolVaults(state)
  const indexer = new RestIndexerProvider(operator)
  const explicit = requested?.trim().toLowerCase()
  const candidates = explicit ? [explicit] : vaults.length > 1 ? await sharedOrders(vaults, publicData) :
    [await chooseOrder(state, indexer, publicData)].filter(Boolean)
  if (!candidates.length) return
  assert(candidates.every(validId), 'Expected a live wager transaction ID')
  const client = await arkade.Arkade.connect({ arkade: new RestOperatorProvider(operator), indexer, network: networks.mutinynet })
  try {
    let orderTxid = candidates[0], slot
    if (vaults.length > 1) {
      const selected = await chooseGameVault(client, state.games ?? vaults, candidates)
      if (selected) {
        ({ state, slot, orderTxid } = selected)
      } else if (explicit) {
        // The bare receipt URL may resolve a historical Direct or Main
        // ticket after cutover. Use the API as a hint only, then verify the
        // pinned activation and transaction independently through Arkade.
        const proposed = (await publicData('/receipts/' + explicit).catch(() => undefined))?.receiptVault
        if (!proposed || proposed.bootstrapTxid === state.descriptor.bootstrapTxid) return
        const priorLane = Object.entries(policy.activations).find(([, txid]) => txid === proposed.bootstrapTxid)?.[0]
        assertPinnedVault(proposed, priorLane ?? 'primary', priorLane === undefined)
        archived = true
        state = { descriptor: proposed }
      } else return
    }
    const { descriptor } = state
    const source = { ...(archived && { descriptorSource: 'archive' }), ...(lane !== 'primary' && { lane }),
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
    let draw
    let proof = receipt ? 'verified-in-settlement' : 'scheduled'
    if (!receipt && Date.now() >= drawAt * 1000) {
      try {
        draw = await fetchArcadeRound(round, { retryNotFound: true }, descriptor.beacon.drand)
        proof = 'verified-from-relay'
      } catch {
        proof = 'unavailable'
      }
    }
    const observedAt = Math.floor(Date.now() / 1000)
    const trace = traceRejection && verifiedHead && draw
      ? await traceSettlement(client, descriptor, verifiedHead, draw.signature, state, settlementIssue).catch(() => ({}))
      : {}
    return {
      ...evidence, ...source, ...(archived && verifiedHead && { indexedEquitySats: String(verifiedHead.state.navSats) }),
      renewal, ...(verifiedHead && { indexedHead: { vout: verifiedHead.coin.vout, navSats: String(verifiedHead.state.navSats),
        lockedStakeSats: String(BigInt(verifiedHead.coin.value) - verifiedHead.state.navSats - 330n) } }),
      status: receipt ? 'settled' : 'pending', proof, observedAt, settlementIssue,
      ...trace,
      ...(receipt ? { roll: receipt.roll, payoutSats: receipt.payoutSats } :
        { pendingSinceDrawSec: observedAt >= drawAt ? observedAt - drawAt : null }),
    }
  } finally { await client.dispose() }
}
