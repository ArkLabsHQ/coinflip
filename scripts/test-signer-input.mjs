import assert from 'node:assert/strict'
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
