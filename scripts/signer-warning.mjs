import { verifiedRejection } from './signer-input.mjs'

// The supervisor writes RFC3339Nano in UTC. The keeper records millisecond
// endpoints. Include the entire final millisecond, with no silent clock padding.
function time(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) throw Error('Invalid timestamp')
  const ms = Date.parse(value)
  if (!Number.isSafeInteger(ms) || ms < 1 || new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw Error('Invalid timestamp')
  }
  return ms
}

export function compareSignerWarnings(audit, entries) {
  const { candidateTxid, failedCheck, logLookup } = verifiedRejection(audit)
  const { position } = failedCheck
  if (logLookup?.key !== 'ark_txid=' + candidateTxid || !Number.isSafeInteger(position) || position < 0 ||
      !Array.isArray(entries) || entries.length > 10000) throw Error('Invalid warning comparison')
  const start = time(logLookup.from), end = time(logLookup.to)
  if (end < start || new Date(start).toISOString() !== logLookup.from || new Date(end).toISOString() !== logLookup.to) {
    throw Error('Invalid attempt bounds')
  }

  // This is the outer message recorded by the v0.9.28 signer. The public
  // InvalidArgument response contains only the inner execution failure.
  const expected = 'emulate offchain tx ' + logLookup.key + ': input 0: failed to execute arkade script: ' +
    'script=1 opcode=OP_CHECKSIGFROMSTACK position=' + position + ': unsupported pubkey scheme'
  let matchingWarnings = 0, outsideWindow = 0, observedAt, reportedVersion
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw Error('Expected a log entry')
    const fields = entry.attributes
    if (entry.source !== 'app' || entry.level !== 'warn' || entry.message !== 'emulator rejected the request' ||
        fields?.logger !== 'arkd.signer' || fields['log.kind'] !== 'app' || fields.error !== expected) continue
    const at = time(entry.timestamp)
    if (at < start || at > end) { outsideWindow++; continue }
    matchingWarnings++
    observedAt = entry.timestamp
    const label = fields['service.version']
    reportedVersion = typeof label === 'string' && /^v?\d{1,4}\.\d{1,4}\.\d{1,4}(?:-rc\d{1,3})?$/.test(label) ? label : undefined
  }
  const unique = matchingWarnings === 1
  return {
    result: unique ? 'one-candidate' : matchingWarnings ? 'ambiguous' : 'no-match',
    matchingWarnings, outsideWindow, ...(unique && { observedAt, ...(reportedVersion && { reportedVersion }) }),
    servingPeerVerified: false,
  }
}
