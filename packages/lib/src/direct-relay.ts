import { assertSubmittedArkTxid, isVtxoSpent, scriptFromTapLeafScript, Transaction, verifyTapscriptSignatures,
  type Wallet, type arkade } from '@arkade-os/sdk'
import { tapLeafHash } from '@scure/btc-signer/payment.js'
import { base64, hex } from '@scure/base'
import { drandAdmissionWindow } from '@arkade-os/spellbook/drand-clock'
import { buildDirectWager, DIRECT_ADMISSION, directWalletScript, MAX_DIRECT_WAGER_INPUTS, type DirectStage } from './direct-wager'
import { waitForRead } from './pool-reads'
import { createPoolGameVault, isElasticGame, poolGameSnapshot, poolInputPolicy, readPoolGamePosition, type PoolGameDescriptor } from './pool-game-vault'

const hash = /^[a-f0-9]{64}$/
const signature = /^[a-f0-9]{128}$/
function playerSignature(tx: Transaction, index: number, owner: string) {
  const sigs = tx.getInput(index).tapScriptSig
  if (sigs?.length !== 1 || hex.encode(sigs[0][0].pubKey) !== owner || sigs[0][1].length !== 64) {
    throw new Error('Missing direct wager signature')
  }
  return hex.encode(sigs[0][1])
}

// Only send the terms and the player's signatures. Never accept a transaction,
// prevout amount, tap tree or sighash supplied by a caller for the relay to sign.
export function directRequest(stage: DirectStage) {
  const tx = Transaction.fromPSBT(base64.decode(stage.arkTx))
  const owner = stage.direct.ownerPubkey
  if (tx.id !== stage.arkTxid || tx.inputsLength !== stage.inputOutpoints.length + 1 ||
      stage.checkpointTxs.length !== tx.inputsLength) throw new Error('Invalid saved direct wager')
  return { ...stage.direct, txid: tx.id, inputs: stage.inputOutpoints.map(({ txid, vout }, i) => ({
    txid, vout, signature: playerSignature(tx, i + 1, owner),
    checkpointSignature: playerSignature(Transaction.fromPSBT(base64.decode(stage.checkpointTxs[i + 1])), 0, owner),
  })) }
}

type Request = ReturnType<typeof directRequest>
function valid(value: unknown): value is Request {
  const v = value as Request
  return !!v && typeof v === 'object' && [v.txid, v.headTxid, v.ownerPubkey].every(id => typeof id === 'string' && hash.test(id)) &&
    typeof v.controlAssetId === 'string' && /^[a-f0-9]{68}$/.test(v.controlAssetId) &&
    typeof v.ticketHex === 'string' && /^[a-f0-9]{116}$/.test(v.ticketHex) && Number.isSafeInteger(v.round) && v.round > 0 &&
    v.round <= 0x7fffffff && Array.isArray(v.inputs) && v.inputs.length > 0 && v.inputs.length <= MAX_DIRECT_WAGER_INPUTS &&
    v.inputs.every(input => !!input && typeof input.txid === 'string' && hash.test(input.txid) &&
      Number.isInteger(input.vout) && input.vout >= 0 && input.vout <= 0xffffffff &&
      typeof input.signature === 'string' && signature.test(input.signature) &&
      typeof input.checkpointSignature === 'string' && signature.test(input.checkpointSignature))
}

function attach(tx: Transaction, vin: number, owner: string, value: string) {
  const leaves = tx.getInput(vin).tapLeafScript
  if (leaves?.length !== 1) throw new Error('Missing wallet leaf')
  const leafHash = tapLeafHash(scriptFromTapLeafScript(leaves[0]))
  tx.updateInput(vin, { tapScriptSig: [[{ pubKey: hex.decode(owner), leafHash }, hex.decode(value)]] })
  verifyTapscriptSignatures(tx, vin, [owner], undefined, [0], leafHash)
}

// Bound to the direct leaf of this lane only. No pending slot is allocated to
// a player. A stale head loses the race without creating a funded order.
export type DirectPhase = 'inputs' | 'verify' | 'sign' | 'arkd'
export async function relayDirectWager(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor,
  body: unknown, beforeSubmit?: () => void, finishPhase?: (phase: DirectPhase) => void): Promise<string> {
  if (!isElasticGame(descriptor) || !valid(body) || body.controlAssetId !== descriptor.controlAssetId) throw new Error('Invalid direct wager')
  const { round } = body
  function checkTime() {
    const window = drandAdmissionWindow('evmnet', round, Date.now(), DIRECT_ADMISSION)
    if (!window.open) throw new Error('Draw window closed')
    return window
  }
  const { expires, closesAtMs } = checkTime()
  const vault = createPoolGameVault(client, descriptor)
  const outpoints = body.inputs.map(({ txid, vout }) => ({ txid, vout }))
  // Bound preflight work by the draw deadline. A late index response cannot
  // reach either signing or submit after an explicit not-submitted reply.
  const [position, { vtxos }, info, intake] = await waitForRead(Promise.all([
    readPoolGamePosition(vault, descriptor, wallet.indexerProvider),
    wallet.indexerProvider.getVtxos({ outpoints, spendableOnly: true }),
    wallet.getArkadeInfo(), wallet.identity.xOnlyPublicKey(),
  ]), Math.min(6000, closesAtMs - Date.now()))
  finishPhase?.('inputs')
  if (!position || position.coin.txid !== body.headTxid ||
      !poolGameSnapshot(position).readyForOperations || position.state.phase !== 'idle' ||
      hex.encode(intake) !== descriptor.operatorPubkey || body.ownerPubkey === descriptor.operatorPubkey ||
      info.network !== descriptor.network) throw new Error('Game vault changed')
  const script = directWalletScript(hex.decode(body.ownerPubkey), client.operatorKey, info.unilateralExitDelay)
  const minimum = (expires + poolInputPolicy(client).minTTL + DIRECT_ADMISSION.expiryBufferSeconds) * 1000
  const inputs = outpoints.map(point => {
    const coins = vtxos.filter(c => c.txid === point.txid && c.vout === point.vout)
    const coin = coins[0]
    if (coins.length !== 1 || coin.script !== hex.encode(script.pkScript) || coin.assets?.length ||
        isVtxoSpent(coin) || coin.isUnrolled || coin.isSwept || !coin.expiresAt || coin.expiresAt.getTime() <= minimum ||
        coin.expiresAtHeight !== undefined) throw new Error('Wager funding unavailable')
    return { ...point, value: coin.value, tapTree: script.encode(), tapLeafScript: script.forfeit() }
  })
  const { arkTx, checkpoints } = await buildDirectWager(client, descriptor, position, body.round, hex.decode(body.ticketHex), inputs)
  if (arkTx.id !== body.txid) throw new Error('Wager transaction differs')
  body.inputs.forEach((input, i) => {
    attach(arkTx, i + 1, body.ownerPubkey, input.signature)
    attach(checkpoints[i + 1], 0, body.ownerPubkey, input.checkpointSignature)
  })
  finishPhase?.('verify')
  const [signed, checkpoint] = await Promise.all([wallet.identity.sign(arkTx.clone(), [0]),
    wallet.identity.sign(checkpoints[0].clone(), [0])])
  if (signed.id !== arkTx.id || checkpoint.id !== checkpoints[0].id) throw new Error('Intake signature changed transaction')
  for (const tx of [signed, checkpoint]) verifyTapscriptSignatures(tx, 0, [descriptor.operatorPubkey], undefined, [0])
  checkpoints[0] = checkpoint
  checkTime()
  // Keep the intake signatures inside this process. A player cannot strip the
  // checkpoint signatures and submit a two-step spend. arkd commits in one shot.
  const wire = base64.encode(signed.toPSBT()), proofs = checkpoints.map(tx => base64.encode(tx.toPSBT()))
  beforeSubmit?.()
  finishPhase?.('sign')
  const reply = await wallet.arkProvider.submitTx(wire, proofs)
  finishPhase?.('arkd')
  assertSubmittedArkTxid(reply, arkTx, 'direct wager')
  return arkTx.id
}
