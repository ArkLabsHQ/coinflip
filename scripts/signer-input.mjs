import { createHash } from 'node:crypto'
import { Transaction } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'

const hash = data => createHash('sha256').update(data).digest('hex')
const digest = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value)

// A txid omits the witness UTXO and spend path. Compare those separately when
// arkd reserializes the PSBT. This digest is diagnostic only, never a signature.
export function describeSpend(tx) {
  if (tx.inputsLength !== 1) throw Error('Expected one input')
  const { txid, index, witnessUtxo, tapLeafScript } = tx.getInput(0)
  if (index !== 0 || !txid || !witnessUtxo?.script.length || tapLeafScript?.length !== 1) {
    throw Error('Missing settlement spend data')
  }
  const [[control, script]] = tapLeafScript
  const path = [witnessUtxo.amount.toString(), hex.encode(witnessUtxo.script), hex.encode(script),
    control.version, hex.encode(control.internalKey), ...control.merklePath.map(node => hex.encode(node))]
  return { ...arkFields(tx.getInput(0)), txid: tx.id, spends: hex.encode(txid), spendPathSha256: hash(JSON.stringify(path)) }
}

// The settlement's Ark extension fields use type 0xde. Compare key/value
// pairs independently of PSBT map ordering, keeping tree shape separate.
function arkFields(input) {
  const values = [], trees = []
  for (const [{ type, key }, value] of input.unknown ?? []) {
    if (type !== 0xde) continue
    const name = hex.encode(key)
    if (name === '74617074726565') trees.push(value)
    else values.push(name + ':' + hash(value))
  }
  const fields = { arkFieldsSha256: hash(JSON.stringify(values.sort())) }
  if (trees.length !== 1 || !trees[0].length) return fields
  const tree = trees[0], leaves = [], depths = []
  // Only short scripts have a one-byte CompactSize length. Leave an
  // unfamiliar encoding unclassified instead of guessing at its contents.
  for (let at = 0; at < tree.length;) {
    const size = tree[at + 2]
    if (size === undefined || size >= 253 || at + 3 + size > tree.length || tree[at] > 128) return fields
    depths.push(tree[at])
    leaves.push(hash(tree.subarray(at + 1, at + 3 + size)))
    at += 3 + size
  }
  return { ...fields, treeLeavesSha256: hash(JSON.stringify(leaves)), treeDepthsSha256: hash(JSON.stringify(depths)) }
}

function requireReconstruction(expected) {
  if (expected?.identical !== true || expected.rebuilt !== expected.observed || !digest(expected.observed) ||
      !digest(expected.spendPathSha256) || !digest(expected.txid) || !digest(expected.spends)) {
    throw Error('Incomplete audit')
  }
}

function inspect(raw, expected) {
  if (typeof raw !== 'string' || raw.length > 262144) throw Error('Invalid PSBT')
  const bytes = base64.decode(raw)
  const spend = describeSpend(Transaction.fromPSBT(bytes))
  const sha256 = hash(bytes)
  const same = field => digest(expected[field]) && digest(spend[field]) ? expected[field] === spend[field] : null
  return {
    sameArkFields: same('arkFieldsSha256'), sameTreeLeaves: same('treeLeavesSha256'), sameTreeDepths: same('treeDepthsSha256'),
    sha256, sameBytes: sha256 === expected.observed, sameTxid: spend.txid === expected.txid,
    sameSource: spend.spends === expected.spends, sameSpendPath: spend.spendPathSha256 === expected.spendPathSha256,
  }
}

export function verifiedRejection(audit) {
  const ticket = audit.originalTicket
  const { rejection, renewal, headTxid } = ticket
  const { submission, candidateTxid } = rejection
  if (audit.network !== 'mutinynet' || ticket.status !== 'pending' || ticket.proof !== 'verified-from-relay' ||
      ticket.settlementIssue !== 'unsupported-proof' || rejection.operatorEvidence !== 'matched' ||
      rejection.emulationContext !== 'matched' || submission.operatorEcho !== 'identical' ||
      rejection.failedCheck?.input !== 0 || rejection.failedCheck.script !== 1 ||
      rejection.failedCheck.opcode !== 'OP_CHECKSIGFROMSTACK' || rejection.failedCheck.keyPrefix !== '13' ||
      submission.ark.txid !== candidateTxid || submission.ark.spends !== submission.checkpoint.txid ||
      submission.checkpoint.spends !== headTxid || !Number.isSafeInteger(renewal.expiresAt) ||
      renewal.expiresAt <= 0 || renewal.expiresAt % 1000) throw Error('Missing verified pending settlement')
  requireReconstruction(submission.ark)
  requireReconstruction(submission.checkpoint)
  return rejection
}

// Input is one protobuf-JSON SignOffchainTxRequest from an operator-controlled
// capture. Do not mix the public arkd error (Ark PSBT only) with local inputs.
export function compareSignerRequest(audit, request) {
  const { submission } = verifiedRejection(audit)
  const { headTxid, renewal } = audit.originalTicket
  if (!Array.isArray(request.checkpointTxs) || request.checkpointTxs.length !== 1 ||
      !Array.isArray(request.vtxos) || request.vtxos.length !== 1) throw Error('Invalid signer request')
  const [vtxo] = request.vtxos
  const ark = inspect(request.arkTx, submission.ark)
  const checkpoint = inspect(request.checkpointTxs[0], submission.checkpoint)
  // Proto JSON omits a uint32 when its value is zero and represents int64 as a string.
  const sameOutpoint = vtxo.txid === headTxid && (vtxo.vout === undefined || vtxo.vout === 0)
  const seconds = renewal.expiresAt / 1000
  const sameExpiry = vtxo.expiresAt === seconds || vtxo.expiresAt === String(seconds)
  const exact = part => part.sameBytes && part.sameTxid && part.sameSource && part.sameSpendPath
  return { ark, checkpoint, sameOutpoint, sameExpiry,
    matchesAudit: exact(ark) && exact(checkpoint) && sameOutpoint && sameExpiry }
}
