import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareSignerWarnings } from './signer-warning.mjs'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { DefaultVtxo, SingleKey, Transaction } from '@arkade-os/sdk'
import { base64 } from '@scure/base'
import { compareSignerRequest, describeSpend } from './signer-input.mjs'

const source = '22'.repeat(32)
const expiry = 1797556616
const vault = new DefaultVtxo.Script({
  pubKey: await SingleKey.fromRandomBytes().xOnlyPublicKey(),
  serverPubKey: await SingleKey.fromRandomBytes().xOnlyPublicKey(),
  csvTimelock: { type: 'seconds', value: 512n },
})
function transaction(txid, amount = 2000n) {
  const tx = new Transaction()
  tx.addInput({ txid, index: 0, witnessUtxo: { script: vault.pkScript, amount }, tapLeafScript: [vault.forfeit()] })
  tx.addOutput({ amount: 1000n, script: vault.pkScript })
  return tx
}
function evidence(tx) {
  const digest = createHash('sha256').update(tx.toPSBT()).digest('hex')
  return { ...describeSpend(tx), rebuilt: digest, observed: digest, identical: true }
}
const checkpoint = transaction(source)
const ark = transaction(checkpoint.id, 1000n)
const audit = { network: 'mutinynet', originalTicket: {
  status: 'pending', proof: 'verified-from-relay', headTxid: source, settlementIssue: 'unsupported-proof',
  renewal: { expiresAt: expiry * 1000 },
  rejection: { candidateTxid: ark.id, operatorEvidence: 'matched', emulationContext: 'matched',
    failedCheck: { input: 0, script: 1, position: 425, opcode: 'OP_CHECKSIGFROMSTACK', keyPrefix: '13' },
    submission: { operatorEcho: 'identical', ark: evidence(ark), checkpoint: evidence(checkpoint) } },
} }
const request = { arkTx: base64.encode(ark.toPSBT()), checkpointTxs: [base64.encode(checkpoint.toPSBT())],
  vtxos: [{ txid: source, expiresAt: String(expiry) }] }

test('separates input map order, Ark context, ordered leaf scripts and depth bytes', () => {
  function sample({ reverse = false, previous = 8, tweak = 9, depth = 1, leaf = 81, truncated = false } = {}) {
    const field = (name, value) => [{ type: 0xde, key: new TextEncoder().encode(name) }, Uint8Array.from(value)]
    const fields = [field('prevarktx', [previous]), field('arkadetweak', [tweak]),
      field('taptree', truncated ? [1, 192, 3] : [depth, 192, 1, leaf, 1, 192, 1, 82])]
    const tx = Transaction.fromPSBT(ark.toPSBT(), { allowUnknown: true })
    tx.updateInput(0, { unknown: reverse ? fields.reverse() : fields })
    return tx
  }
  const baseline = structuredClone(audit)
  baseline.originalTicket.rejection.submission.ark = evidence(sample())
  const compare = options => compareSignerRequest(baseline, { ...request, arkTx: base64.encode(sample(options).toPSBT()) })
  const reordered = compare({ reverse: true })
  assert.equal(reordered.ark.sameArkFields, true)
  assert.equal(reordered.ark.sameTreeLeaves, true)
  assert.equal(reordered.ark.sameTreeDepths, true)
  for (const change of [{ previous: 7 }, { tweak: 6 }]) {
    const result = compare(change)
    assert.equal(result.ark.sameSpendPath, true)
    assert.equal(result.ark.sameArkFields, false)
    assert.equal(result.matchesAudit, false)
  }
  const reshaped = compare({ depth: 2 })
  assert.equal(reshaped.ark.sameTreeDepths, false)
  assert.equal(reshaped.ark.sameTreeLeaves, true)
  assert.equal(reshaped.matchesAudit, false)
  assert.equal(compare({ leaf: 83 }).ark.sameTreeLeaves, false)
  assert.equal(compare({ truncated: true }).ark.sameTreeLeaves, null)
  assert.equal(compareSignerRequest(audit, request).ark.sameTreeLeaves, null)
})

test('compares one complete signer message without emitting raw PSBTs', () => {
  const result = compareSignerRequest(audit, request)
  assert.equal(result.matchesAudit, true)
  assert(!JSON.stringify(result).includes(request.arkTx))
  assert(!JSON.stringify(result).includes(request.checkpointTxs[0]))
})

test('the same unsigned ID cannot hide a different witness amount', () => {
  const changed = transaction(source, 2001n)
  const result = compareSignerRequest(audit, { ...request, checkpointTxs: [base64.encode(changed.toPSBT())] })
  assert.equal(result.checkpoint.sameTxid, true)
  assert.equal(result.checkpoint.sameSpendPath, false)
  assert.equal(result.checkpoint.sameBytes, false)
  assert.equal(result.matchesAudit, false)
})

test('matches the indexed source and expiry, including omitted proto vout zero', () => {
  for (const change of [{ txid: ark.id }, { vout: 1 }, { expiresAt: expiry + 1 }, { expiresAt: null }]) {
    const message = { ...request, vtxos: [{ ...request.vtxos[0], ...change }] }
    assert.equal(compareSignerRequest(audit, message).matchesAudit, false)
  }
  const swapped = compareSignerRequest(audit, { ...request, checkpointTxs: [request.arkTx] })
  assert.equal(swapped.checkpoint.sameSource, false)
  assert.equal(swapped.matchesAudit, false)
})

test('requires a complete fresh reconstruction, never a partial input or stored attempt', () => {
  for (const change of [{ checkpointTxs: [] }, { vtxos: [] }, { vtxos: [...request.vtxos, ...request.vtxos] },
    { arkTx: 'malformed' }, { arkTx: 'x'.repeat(262145) }]) {
    assert.throws(() => compareSignerRequest(audit, { ...request, ...change }))
  }
  for (const field of ['rejection', 'proof', 'renewal']) {
    const incomplete = structuredClone(audit)
    delete incomplete.originalTicket[field]
    assert.throws(() => compareSignerRequest(incomplete, request))
  }
  const mismatch = structuredClone(audit)
  mismatch.originalTicket.rejection.submission.ark.identical = false
  assert.throws(() => compareSignerRequest(mismatch, request))
})

const windowed = structuredClone(audit)
const lookup = windowed.originalTicket.rejection.logLookup = {
  key: 'ark_txid=' + ark.id, from: '2026-12-13T12:15:07.569Z', to: '2026-12-13T12:15:12.355Z',
}
const warning = {
  id: 'private-id', source: 'app', timestamp: '2026-12-13T12:15:09.634500123Z',
  level: 'warn', message: 'emulator rejected the request',
  attributes: {
    'log.kind': 'app', logger: 'arkd.signer', 'service.version': 'v0.9.28', trace_id: 'private-trace',
    error: 'emulate offchain tx ' + lookup.key +
      ': input 0: failed to execute arkade script: script=1 opcode=OP_CHECKSIGFROMSTACK position=425: unsupported pubkey scheme',
  },
}
const field = change => ({ ...warning, attributes: { ...warning.attributes, ...change } })
const stamp = timestamp => ({ ...warning, timestamp })

test('matches one supervisor warning to the current attempt without reporting a serving peer', () => {
  const compared = compareSignerWarnings(windowed, [stamp('2026-12-13T12:15:07.568999999Z'), warning,
    stamp('2026-12-13T12:15:12.356Z')])
  assert.deepEqual(compared, {
    result: 'one-candidate', matchingWarnings: 1, outsideWindow: 2, servingPeerVerified: false,
    observedAt: warning.timestamp, reportedVersion: 'v0.9.28',
  })
  for (const ts of [lookup.from, lookup.to, '2026-12-13T12:15:12.355999999Z', '2026-12-13T12:15:08Z']) {
    assert.equal(compareSignerWarnings(windowed, [stamp(ts)]).result, 'one-candidate')
  }
  assert.equal(compareSignerWarnings(windowed, [field({ 'service.version': 'private version' })]).reportedVersion, undefined)
})

test('does not count the public inner error, another input, opcode, process or adjacent retry', () => {
  const text = warning.attributes.error
  for (const entry of [
    { ...warning, level: 'info' }, { ...warning, source: 'supervisor' }, { ...warning, message: 'not the rejection' },
    field({ logger: 'arkd' }), field({ 'log.kind': 'trace' }), field({ error: text.slice(text.indexOf('input 0')) }),
    field({ error: text.replace(ark.id, source) }), field({ error: text.replace('425', '222') }),
    field({ error: text.replace('input 0', 'input 1') }), field({ error: text.replace('script=1', 'script=0') }),
    field({ error: text.replace('OP_CHECKSIGFROMSTACK', 'OP_CHECKSIG') }),
    field({ error: text.replace('unsupported pubkey scheme', 'signature verification failed') }),
    field({ error: text + ' private-detail' }), stamp('2026-12-13T12:15:31.972Z'),
  ]) assert.equal(compareSignerWarnings(windowed, [entry]).result, 'no-match')
  assert.deepEqual(compareSignerWarnings(windowed, [warning, warning]), {
    result: 'ambiguous', matchingWarnings: 2, outsideWindow: 0, servingPeerVerified: false,
  })
})

test('rejects broken audit bindings and malformed warning exports', () => {
  for (const change of [
    { logLookup: undefined }, { logLookup: { ...lookup, key: 'ark_txid=' + source } },
    { logLookup: { ...lookup, from: lookup.to, to: lookup.from } }, { logLookup: { ...lookup, from: 'bad' } },
    { operatorEvidence: 'unverified' }, { submission: { ...audit.originalTicket.rejection.submission, checkpoint: {} } },
    { failedCheck: { ...audit.originalTicket.rejection.failedCheck, position: '425' } },
  ]) {
    const changed = structuredClone(windowed)
    Object.assign(changed.originalTicket.rejection, change)
    assert.throws(() => compareSignerWarnings(changed, [warning]))
  }
  for (const batch of [null, {}, [null], Array(10001).fill(warning), [stamp('2026-02-31T12:15:08Z')], [warning, stamp('invalid')]]) {
    assert.throws(() => compareSignerWarnings(windowed, batch))
  }
})

test('the offline warning CLI returns distinct statuses and never prints untrusted fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'signer-warning-'))
  const file = join(dir, 'audit.json')
  try {
    writeFileSync(file, JSON.stringify(windowed))
    for (const [input, status] of [[JSON.stringify([warning]), 0], [JSON.stringify([warning, warning]), 2],
      ['[]', 2], ['{"private-incomplete":', 1], ['private'.repeat(1200000), 1]]) {
      const result = spawnSync(process.execPath, [fileURLToPath(new URL('./compare-signer-warning.mjs', import.meta.url)), file],
        { input, encoding: 'utf8' })
      assert.equal(result.status, status)
      assert.doesNotMatch(result.stdout + result.stderr, /private|ark_txid|OP_CHECKSIGFROMSTACK|trace_id/)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
