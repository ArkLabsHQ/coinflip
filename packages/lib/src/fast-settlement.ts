import {
  assertAllowedSighashTypes, assertSubmittedArkTxid, decodeTapscript, matchServerCheckpoints,
  scriptFromTapLeafScript, toXOnly, Transaction, verifyTapscriptSignatures, type arkade, type Wallet,
} from '@arkade-os/sdk'
import { tapLeafHash } from '@scure/btc-signer/payment.js'
import { base64, hex } from '@scure/base'

// Import signatures only. Bind both signatures to the locally compiled fast
// leaf, prevout, amounts and outputs. A PSBT supplied by arkd is never signed.
function check(local: Transaction, signed: Transaction, owner: string, complete: boolean) {
  const leaves = local.getInput(0).tapLeafScript
  const signatures = signed.getInput(0).tapScriptSig
  if (local.id !== signed.id || local.inputsLength !== 1 || leaves?.length !== 1 ||
      signatures?.length !== (complete ? 2 : 1)) throw new Error('Invalid fast settlement signatures')
  const leaf = scriptFromTapLeafScript(leaves[0])
  const keys = decodeTapscript(leaf).params.pubkeys.map((p: Uint8Array) => hex.encode(toXOnly(p, 'settlement key')))
  if (keys.length !== 2 || !keys.includes(owner) || keys[0] === keys[1]) throw new Error('Unexpected fast settlement keys')
  assertAllowedSighashTypes(signed)
  const probe = local.clone()
  probe.updateInput(0, { tapScriptSig: signatures }, true)
  verifyTapscriptSignatures(probe, 0, complete ? keys : [owner], undefined, [0], tapLeafHash(leaf))
  return probe
}

/** The intake signs the proof-constrained spend and checkpoint before SubmitTx.
 * The ordinary settle leaf remains independently spendable by every keeper. */
export async function prepareFastSettlement(builder: arkade.ArkadeTransactionBuilder, wallet: Wallet,
  intake: string, signal?: AbortSignal, published?: (txid: string, elapsedMs: number) => void) {
  const { arkTx, checkpoints } = await builder.build()
  if (checkpoints.length !== 1 || hex.encode(await wallet.identity.xOnlyPublicKey()) !== intake) {
    throw new Error('Invalid fast settlement signer or input count')
  }
  const [signed, checkpoint] = await Promise.all([arkTx, checkpoints[0]].map(async tx =>
    check(tx, await wallet.identity.sign(tx.clone(), [0]), intake, false)))
  signal?.throwIfAborted()
  // Keep the side effect separate. Only a failure *before* this point may
  // immediately use the public path. A lost SubmitTx reply needs reconciliation.
  return async () => {
    signal?.throwIfAborted()
    const start = performance.now()
    const reply = await wallet.arkProvider.submitTx(base64.encode(signed.toPSBT()), [base64.encode(checkpoint.toPSBT())])
    const elapsed = Math.round(performance.now() - start)
    assertSubmittedArkTxid(reply, arkTx, 'fast settlement')
    const [match] = matchServerCheckpoints(reply.signedCheckpointTxs, checkpoints, 'fast settlement')
    check(checkpoints[0], match.server, intake, true)
    if (!reply.finalArkTx) throw new Error('Missing signed settlement')
    const confirmed = check(arkTx, Transaction.fromPSBT(base64.decode(reply.finalArkTx)), intake, true)
    try { published?.(arkTx.id, elapsed) } catch { /* Metrics cannot change a confirmed result. */ }
    return { txid: arkTx.id, signedArkTx: base64.encode(confirmed.toPSBT()) }
  }
}
