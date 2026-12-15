import {
  asset, assertAllowedSighashTypes, DefaultVtxo, isVtxoSpent, scriptFromTapLeafScript,
  Transaction, UnknownPacket, verifyTapscriptSignatures, VtxoScript,
  type ArkTxInput, type arkade, type Wallet,
} from '@arkade-os/sdk'
import { tapLeafHash } from '@scure/btc-signer/payment.js'
import { base64, hex } from '@scure/base'
import { drandFundingWindow } from '@arkade-os/spellbook/drand-clock'
import { MAX_DIRECT_WAGER_INPUTS, quoteBeaconBatch, selectBeaconFunding, timeOfBeaconRound } from './beacon-market'
import { betCode, type Side } from './beacon-games'
import { decodeArcadeTicket, encodeTicket, MIN_STAKE } from './beacon-ticket'
import { variantCode, variantTicketId, type ArcadeVariant } from './beacon-variant'
import {
  createPoolGameVault, createPoolSourceInspector, poolGameSnapshot, poolInputPolicy, poolStatePackets,
  readPoolGamePosition, verifyPoolBootstrap, type PoolBootstrapStage, type PoolGameDescriptor, type PoolGamePosition,
} from './pool-game-vault'
import { assertVaultFundingAllowed, isElasticGame, POOL_RESERVE_SATS } from './pool-protocol'

export { MAX_DIRECT_WAGER_INPUTS } from './beacon-market'
export const DIRECT_ADMISSION = Object.freeze({ minLeadMs: 1100, maxLeadMs: 12_000, expiryBufferSeconds: 60 })

/** Wallet signatures only. The relay adds its vault signatures before sending. */
export interface DirectStage extends PoolBootstrapStage {
  direct: { round: number; ticketHex: string; headTxid: string; ownerPubkey: string; controlAssetId: string }
}

export function directWalletScript(ownerPubkey: Uint8Array, operatorPubkey: Uint8Array, exitDelay: bigint) {
  return new DefaultVtxo.Script({
    pubKey: ownerPubkey, serverPubKey: operatorPubkey,
    csvTimelock: { value: exitDelay, type: exitDelay < 512n ? 'blocks' : 'seconds' },
  })
}

export function directFundingWindow(nowMs: number, minTtl: number, fastRouteElapsedMs?: number) {
  // A hint cannot pick the round or relax the relay's cutoff. Use the earlier
  // draw only when the local route, wallet and indexed checks were also fast.
  const fast = fastRouteElapsedMs !== undefined && fastRouteElapsedMs >= 0 && fastRouteElapsedMs <= 1000
  return drandFundingWindow('evmnet', nowMs, {
    leadMs: fast ? 2250 : 3000, minLifetimeSeconds: minTtl + DIRECT_ADMISSION.expiryBufferSeconds,
  })
}

function assertDirectVault(descriptor: PoolGameDescriptor, network?: string) {
  assertVaultFundingAllowed(descriptor, network)
  if (!isElasticGame(descriptor) || descriptor.beacon.drand !== 'evmnet' ||
      !['mutinynet', 'regtest'].includes(descriptor.network) || network !== descriptor.network) {
    throw new Error('Wagers require an elastic evmnet game vault on this network')
  }
}

/** Construct the exact PSBTs both parties approve. The caller must independently verify indexed wallet inputs. */
export async function buildDirectWager(client: arkade.Arkade, descriptor: PoolGameDescriptor, position: PoolGamePosition,
  round: number, ticket: Uint8Array, inputs: ArkTxInput[]): Promise<{ arkTx: Transaction; checkpoints: Transaction[] }> {
  assertDirectVault(descriptor, client.network?.name)
  const vault = createPoolGameVault(client, descriptor)
  if (!vault.functions.direct) throw new Error('This vault does not support direct wagers')
  const { state } = createPoolSourceInspector(vault, descriptor)(Transaction.fromRaw(position.sourceTx), position.coin)
  if (state.phase !== 'idle' || position.state.phase !== 'idle' || state.navSats !== position.state.navSats ||
      state.supply !== position.state.supply || position.state.batch || position.coin.isSwept) {
    throw new Error('Atomic wager requires an idle vault')
  }
  const { stakeSats, expires, script } = decodeArcadeTicket(ticket)
  if (expires !== timeOfBeaconRound(round, 'evmnet') || hex.encode(script) === hex.encode(vault.pkScript)) {
    throw new Error('Atomic wager has invalid draw time or payout')
  }
  quoteBeaconBatch(descriptor, Number(state.navSats), [ticket])
  if (!inputs.length || inputs.length > MAX_DIRECT_WAGER_INPUTS) throw new Error('Invalid direct wager input count')
  const points = new Set([position.coin.txid + ':' + position.coin.vout])
  let total = 0n
  for (const input of inputs) {
    const point = input.txid + ':' + input.vout
    if (!/^[0-9a-f]{64}$/.test(input.txid) || !Number.isInteger(input.vout) || input.vout < 0 || input.vout > 0xffffffff ||
        !Number.isSafeInteger(input.value) || input.value < 1 || points.has(point) || input.operatorKeyTweaks?.length ||
        hex.encode(VtxoScript.decode(input.tapTree).pkScript) !== hex.encode(script)) {
      throw new Error('Atomic wager has invalid wallet funding')
    }
    points.add(point)
    total += BigInt(input.value)
  }
  const change = total - BigInt(stakeSats)
  if (change < 0n || (change !== 0n && change < POOL_RESERVE_SATS)) {
    throw new Error('Atomic wager cannot be funded with spendable change')
  }

  const id = asset.AssetId.fromString(descriptor.controlAssetId)
  const group = asset.AssetGroup.create(id, null, [asset.AssetInput.create(0, 1n)], [asset.AssetOutput.create(0, 1n)], [])
  const roundBytes = new Uint8Array(4)
  new DataView(roundBytes.buffer).setUint32(0, round, true)
  const tx = vault.functions.direct({ arkadeScript: [round] }).from({ ...position.coin, sourceTx: position.sourceTx }).fund(inputs)
    .withPacket(asset.Packet.create([group]))
    .withPacket(new UnknownPacket(36, ticket))
    .withPacket(new UnknownPacket(37, roundBytes))
    .withPacket(new UnknownPacket(44, ticket))
    .to(vault.pkScript, BigInt(position.coin.value) + BigInt(stakeSats))
    .change(script)
  for (const packet of poolStatePackets({ phase: 'funded', supply: state.supply })) tx.withPacket(packet)
  return tx.build()
}

function walletSignatures(original: Transaction, signed: Transaction, owner: string, inputs: number[]) {
  assertAllowedSighashTypes(signed)
  if (original.id !== signed.id || original.inputsLength !== signed.inputsLength || original.outputsLength !== signed.outputsLength) {
    throw new Error('Wallet altered the direct wager transaction')
  }
  const result = original.clone()
  for (const index of inputs) {
    const leaf = original.getInput(index).tapLeafScript?.[0]
    const signatures = signed.getInput(index).tapScriptSig
    if (!leaf || signatures?.length !== 1) throw new Error('Wallet did not sign the direct wager')
    result.updateInput(index, { tapScriptSig: signatures }, true)
    verifyTapscriptSignatures(result, index, [owner], undefined, undefined, tapLeafHash(scriptFromTapLeafScript(leaf)))
  }
  return result
}

export async function stageDirectWager(wallet: Wallet, client: arkade.Arkade, descriptor: PoolGameDescriptor, stake: number,
  side: Side | number | ArcadeVariant, save: (stage: DirectStage) => Promise<void>,
  available?: (point: { txid: string; vout: number }) => boolean, fastRouteStart?: number): Promise<DirectStage> {
  assertDirectVault(descriptor, wallet.network?.name)
  if (!Number.isSafeInteger(stake) || stake < MIN_STAKE) throw new Error('Invalid direct wager stake')
  const indexer = client.indexer
  if (!indexer) throw new Error('Atomic wagers require an indexer')
  const vault = createPoolGameVault(client, descriptor)
  if (!vault.functions.direct) throw new Error('This vault does not support direct wagers')
  const [, position, coins, info, owner] = await Promise.all([
    verifyPoolBootstrap(vault, descriptor, indexer),
    readPoolGamePosition(vault, descriptor, indexer),
    wallet.getSpendableVtxos({ withRecoverable: false, requireSynced: true, genericallySpendableOnly: true }),
    wallet.getArkadeInfo(),
    wallet.identity.xOnlyPublicKey(),
  ])
  if (!position || position.state.phase !== 'idle' || !poolGameSnapshot(position).readyForOperations) {
    throw new Error('Atomic wager requires a ready idle vault')
  }
  const { round, expires, minExpiryMs } = directFundingWindow(Date.now(), poolInputPolicy(client).minTTL,
    fastRouteStart === undefined ? undefined : performance.now() - fastRouteStart)
  const source = directWalletScript(owner, client.operatorKey, info.unilateralExitDelay)
  const ownerPubkey = hex.encode(owner)
  const ownerScript = hex.encode(source.pkScript)
  const funding = selectBeaconFunding(coins.filter(coin => coin.script === ownerScript && (!available || available(coin)) &&
    !coin.assets?.length && !isVtxoSpent(coin) && !coin.isSwept && !coin.isUnrolled &&
    coin.expiresAt && coin.expiresAt.getTime() > minExpiryMs &&
    coin.expiresAtHeight === undefined), stake, true)
  if (!funding.length) throw new Error('Choose a stake your fresh wallet funds can cover with spendable change')
  const inputOutpoints = funding.map(({ txid, vout }) => ({ txid, vout }))
  const reservation = wallet.reserveVtxos(inputOutpoints)
  try {
    const variant = typeof side === 'object' ? side : undefined
    const code = typeof side === 'object' ? variantCode(side) : betCode(side)
    const random = crypto.getRandomValues(new Uint8Array(16))
    const ticket = encodeTicket(source.pkScript, stake, code, expires, variant ? variantTicketId(random, variant) : random)
    const inputs = funding.map(({ txid, vout, value }) =>
      ({ txid, vout, value, tapTree: source.encode(), tapLeafScript: source.forfeit() }))
    const built = await buildDirectWager(client, descriptor, position, round, ticket, inputs)
    const walletInputs = funding.map((_, i) => i + 1)
    const [arkTx, ...checkpoints] = await Promise.all([
      wallet.identity.sign(built.arkTx.clone(), walletInputs)
        .then(signed => walletSignatures(built.arkTx, signed, ownerPubkey, walletInputs)),
      built.checkpoints[0],
      ...built.checkpoints.slice(1).map(checkpoint => wallet.identity.sign(checkpoint.clone(), [0])
        .then(signed => walletSignatures(checkpoint, signed, ownerPubkey, [0]))),
    ])
    if (Date.now() >= expires * 1000 - DIRECT_ADMISSION.minLeadMs) throw new Error('The direct wager draw is too close. Try again.')
    const stage: DirectStage = {
      arkTxid: arkTx.id, arkTx: base64.encode(arkTx.toPSBT()), checkpointTxs: checkpoints.map(tx => base64.encode(tx.toPSBT())),
      inputOutpoints, submitted: false,
      direct: { round, ticketHex: hex.encode(ticket), headTxid: position.coin.txid, ownerPubkey,
        controlAssetId: descriptor.controlAssetId },
    }
    await save(stage)
    return stage
  } finally { reservation.release() }
}
