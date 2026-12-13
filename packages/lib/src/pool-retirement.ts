import {
  arkade, Extension, getArkPsbtFields, P2A, PrevArkTxField, Transaction, type VirtualCoin,
} from '@arkade-os/sdk'
import { RawWitness } from '@scure/btc-signer'
import { hex } from '@scure/base'
import type { TxidBatchReader } from '@arkade-os/spellbook/txid-reader'
import { createPoolFreshInput, poolFreshSourceFields, verifyPoolFreshSpend } from './fresh-pool-input'
import { POOL_RESERVE_SATS, poolRedemptionPacket, type PoolGameDescriptor, type PoolGameState } from './pool-game-vault'
import { indexedPoolSpendInputs } from './pool-transactions'

function matches(a?: Uint8Array, b?: Uint8Array) {
  return !!a && !!b && hex.encode(a) === hex.encode(b)
}

/** A missing control output is insufficient. Verify the exact spend of the last idle output and the entire share supply. */
export async function verifyPoolRetirement(vault: arkade.ArkadeContract, descriptor: PoolGameDescriptor,
  last: VirtualCoin, state: PoolGameState, read: TxidBatchReader<Transaction>) {
  const { client } = vault
  if (!client.indexer || !last.arkTxId || state.phase !== 'idle' || !last.spentBy) throw new Error('Missing final idle vault spend')
  const [arkTx] = await read.requireAll([last.arkTxId])
  if (arkTx.inputsLength !== 2 || arkTx.outputsLength !== 4) throw new Error('Invalid final withdrawal shape')
  const extension = Extension.fromTx(arkTx)
  const expected = poolRedemptionPacket(descriptor, state.supply, 0n, true)
  const entries = extension.getEmulatorPacket()?.entries
  if (extension.getPackets().length !== 2 || entries?.length !== 2 || entries[0].vin !== 0 || entries[1].vin !== 1 ||
      !matches(extension.getAssetPacket()?.serialize(), expected.serialize())) throw new Error('Incomplete vault or share burn')

  const checkpoints = await read.requireAll([0, 1].map(vin => hex.encode(arkTx.getInput(vin).txid!)))
  const inputs = await indexedPoolSpendInputs(client.indexer, { arkTx, checkpoints })
  if (!inputs) throw new Error('Final withdrawal is not fully indexed')
  const [control, member] = inputs
  if (control.txid !== last.txid || control.vout !== 0 || control.spentBy !== last.spentBy || control.value !== last.value ||
      control.script !== last.script || control.assets?.length !== 1 || control.assets[0].assetId !== descriptor.controlAssetId ||
      control.assets[0].amount !== 1n || member.assets?.length !== 1 || member.assets[0].assetId !== descriptor.shareAssetId ||
      member.assets[0].amount !== state.supply) throw new Error('Final withdrawal inputs differ from the vault')

  const [source] = await read.requireAll([member.txid])
  const gate = createPoolFreshInput(client, descriptor)
  const staged = poolFreshSourceFields(gate, descriptor, { ...member, sourceTx: source.toBytes() })
  const auth = verifyPoolFreshSpend({ arkTx, checkpoints })
  const payout = arkTx.getOutput(0), reserve = arkTx.getOutput(1)
  if (!matches(staged.owner, auth.owner) || !matches(payout.script, staged.script) || member.value < 330 ||
      payout.amount !== state.navSats + BigInt(member.value) || reserve.amount !== POOL_RESERVE_SATS ||
      !matches(reserve.script, hex.decode(descriptor.operatorPayoutPkScript)) || arkTx.getOutput(2).amount !== 0n ||
      !Extension.isExtension(arkTx.getOutput(2).script!) || arkTx.getOutput(3).amount !== 0n ||
      !matches(arkTx.getOutput(3).script, P2A.script)) throw new Error('Final withdrawal changed the authorized payout')

  const args = RawWitness.decode(entries[0].witness ?? new Uint8Array())
  const minimum = args.length === 2 ? arkade.BigNum.decode(args[0]) : 0n
  if (minimum < 1n || minimum > state.navSats || !matches(args[1], arkade.BigNum.encode(state.supply))) {
    throw new Error('Invalid final withdrawal amount')
  }
  const programs = [
    vault.unlock.redeem({ arkadeScript: [state.supply, minimum] }).fn,
    gate.unlock.authorize({ arkadeScript: [auth.owner, auth.ownerSig!, auth.validUntil, auth.minTTL] }).fn,
  ]
  for (const [vin, fn] of programs.entries()) {
    const input = arkTx.getInput(vin), checkpoint = checkpoints[vin], output = checkpoint.getOutput(0)
    const previous = getArkPsbtFields(arkTx, vin, PrevArkTxField)
    if (previous.length !== 1 || Transaction.fromRaw(previous[0]).id !== inputs[vin].txid ||
        !matches(entries[vin].script, fn.arkadeScript) || input.tapLeafScript?.length !== 1 ||
        !matches(input.tapLeafScript[0][1], fn.tapLeafScript[1]) || checkpoint.outputsLength !== 2 ||
        !matches(output.script, input.witnessUtxo?.script) || output.amount !== input.witnessUtxo?.amount ||
        output.amount !== BigInt(inputs[vin].value) || checkpoint.getOutput(1).amount !== 0n ||
        !matches(checkpoint.getOutput(1).script, P2A.script)) throw new Error('Final withdrawal program or checkpoint mismatch')
  }
}
