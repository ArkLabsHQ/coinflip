import { asset, Extension, isVtxoSpent, Transaction, type arkade, type VirtualCoin } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { liquidityOrderContract } from './liquidity-input'
import { createPoolGameVault, poolGamePositionFromSource, type PoolGameDescriptor, type PoolGamePosition } from './pool-game-vault'
import { elasticDescriptors, isElasticGame } from './pool-protocol'
import { createPoolInputReader } from './pool-transactions'
import { checkGroup, sameBytes } from './shared-pool-history'

type ReadTransaction = (id: string) => Promise<Transaction | undefined>
type ReadInput = ReturnType<typeof createPoolInputReader>
type Vault = ReturnType<typeof createPoolGameVault>

export function carryIndex(descriptor: PoolGameDescriptor) {
  return descriptor.beacon.partialFill === 1 && isElasticGame(descriptor)
    ? asset.AssetId.fromString(descriptor.controlAssetId).groupIndex : undefined
}

export function carriedState(position: PoolGamePosition) {
  return carryCommitment(Transaction.fromRaw(position.sourceTx))
}

export function carryCommitment(tx: Transaction) {
  const ext = Extension.fromTx(tx)
  const marker = ext.getPacketByType(34)?.serialize()
  const state = ext.getPacketByType(47)?.serialize()
  if (sameBytes(marker, Uint8Array.of(1, 0, 0, 0))) {
    const active = ext.getPacketByType(33)?.serialize()
    if (active?.length !== 4 || state?.length !== 248) throw new Error('Invalid carried game packet')
    return hex.encode(active) + hex.encode(state)
  }
  if (state) throw new Error('Unexpected game carry packet')
}

// Each lane's singleton stays at its own vin and vout through a joint withdrawal.
function checkCarry(vaults: Vault[], descriptor: PoolGameDescriptor, tx: Transaction, i: number) {
  const ext = Extension.fromTx(tx), groups = ext.getAssetPacket()?.groups
  if (tx.inputsLength !== 6 || tx.outputsLength !== 8 || groups?.length !== 6) throw new Error('Invalid game carry layout')
  const entries = ext.getEmulatorPacket()?.entries
  const shares = groups.find(group => group.assetId?.toString() === descriptor.shareAssetId)
  const held = shares?.inputs[0]?.amount ?? 0n, change = shares?.outputs[0]?.amount ?? 0n
  if (held <= change || entries?.length !== 6 ||
      !sameBytes(entries.find(entry => entry.vin === 1)?.script, vaults[1].unlock.fill().fn.arkadeScript)) {
    throw new Error('Invalid game carry withdrawal')
  }
  checkGroup(shares, 1, held, 1, change)
  for (const [lane, d] of elasticDescriptors(descriptor).entries()) {
    const vin = lane ? lane + 1 : 0
    checkGroup(groups.find(group => group.assetId?.toString() === d.controlAssetId), vin, 1n, vin, 1n)
    const vault = vaults[vin]
    const leaf = vin ? vault.unlock.carry() : vault.unlock.liquidity()
    const matches = entries.filter(entry => entry.vin === vin)
    if (!sameBytes(tx.getOutput(vin).script, vault.pkScript) || matches.length !== 1 ||
        !sameBytes(matches[0].script, leaf.fn.arkadeScript)) throw new Error('Invalid game carry commitment')
  }
  const input = tx.getInput(i)
  if (!input.txid || input.index !== 0) throw new Error('Missing game carry checkpoint')
  return hex.encode(input.txid)
}

function indexedGame(vault: Vault, descriptor: PoolGameDescriptor, tx: Transaction, coin: VirtualCoin, vout: number) {
  if (coin.txid !== tx.id || coin.vout !== vout || coin.script !== hex.encode(vault.pkScript) ||
      coin.assets?.length !== 1 || coin.assets[0].assetId !== descriptor.controlAssetId ||
      coin.assets[0].amount !== 1n || tx.getOutput(vout).amount !== BigInt(coin.value)) {
    throw new Error('Indexed game control differs from its source')
  }
  return poolGamePositionFromSource(vault, descriptor, coin, tx, coin)
}

export async function traceCarriedGame(client: arkade.Arkade, descriptor: PoolGameDescriptor,
  position: PoolGamePosition, forward: boolean, renew: (head: PoolGamePosition) => Promise<PoolGamePosition>,
  read: ReadTransaction, load?: ReadInput) {
  let head = await renew(position)
  const i = carryIndex(descriptor)
  if (i === undefined) return { head }
  const readInput = load ?? createPoolInputReader(client.indexer!)
  const seen = new Set<string>()
  let vaults: Vault[] | undefined
  for (;;) {
    const current = head.coin as VirtualCoin
    if (seen.has(current.txid)) throw new Error('Cyclic game carry history')
    seen.add(current.txid)
    if (!forward && current.vout === 0) {
      if (carriedState(head)) throw new Error('Missing game carry origin')
      return { head }
    }
    const id = forward ? current.arkTxId : current.txid
    if (!id) return { head }
    const [tx, indexedCheckpoint] = await Promise.all([
      read(id), forward && current.spentBy ? read(current.spentBy) : undefined,
    ])
    if (!tx) return
    if (tx.id !== id) throw new Error('Game carry transaction mismatch')
    if (forward && tx.inputsLength === 1) return { head, settlement: tx, checkpoint: indexedCheckpoint }
    if (!vaults) {
      vaults = elasticDescriptors(descriptor).map(d => createPoolGameVault(client, d))
      vaults.splice(1, 0, liquidityOrderContract(client, descriptor))
    }
    const vault = vaults[i]
    const checkpointId = checkCarry(vaults, descriptor, tx, i)
    if (forward && current.spentBy && current.spentBy !== checkpointId) throw new Error('Game carry checkpoint mismatch')
    const checkpoint = forward ? indexedCheckpoint : await read(checkpointId)
    if (!checkpoint) return
    const source = checkpoint.getInput(0), target = checkpoint.getOutput(0), input = tx.getInput(i)
    if (checkpoint.id !== checkpointId || checkpoint.inputsLength !== 1 || !source.txid || source.index === undefined ||
        !source.witnessUtxo || !input.witnessUtxo || !sameBytes(input.witnessUtxo.script, target.script) ||
        input.witnessUtxo.amount !== target.amount) throw new Error('Invalid game carry checkpoint')
    const previous = { txid: hex.encode(source.txid), vout: source.index }
    const [coin, beforeTx] = await Promise.all([
      readInput(forward ? { txid: id, vout: i } : previous),
      forward ? undefined : read(previous.txid),
    ])
    if (!coin || (!forward && !beforeTx)) return
    const before = forward ? head : indexedGame(vault, descriptor, beforeTx!, coin, previous.vout)
    const after = indexedGame(vault, descriptor, tx, forward ? coin : current, i)
    const spent = before.coin as VirtualCoin
    if (!spent.arkTxId || !spent.spentBy) return
    if (previous.txid !== spent.txid || previous.vout !== spent.vout || !isVtxoSpent(spent) ||
        spent.arkTxId !== id || spent.spentBy !== checkpointId || source.witnessUtxo.amount !== BigInt(spent.value) ||
        hex.encode(source.witnessUtxo.script) !== spent.script || before.coin.value !== after.coin.value ||
        !carriedState(after) || before.state.phase !== after.state.phase || before.state.navSats !== after.state.navSats ||
        before.state.batch?.round !== after.state.batch?.round || before.state.batch?.ticketsHex !== after.state.batch?.ticketsHex) {
      throw new Error('Game carry changed the funded position')
    }
    head = await renew(forward ? after : before)
  }
}
