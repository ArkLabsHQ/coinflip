import { arkade, Extension, isVtxoSpent, UnknownPacket } from '@arkade-os/sdk'
import { verifyQuicknet } from '@arkade-os/spellbook/quicknet'
import { hex } from '@scure/base'
import artifact from './artifact/quicknet_check.json'
import { createPoolTransactionReader } from './pool-game-vault'

const program = arkade.programFromArtifact(artifact, { singleOperatorKey: true })
const round = 34757129
const signature = 'ac48459506b9f66fc959d1fe70d2d07cc9e692e6788bd48610fc47513239d7ed28e8c394129efd2ef35535773c068d3c'
const amount = 1000
type Point = { txid: string; vout: number }

export function quicknetCheck(client: arkade.Arkade, recipientHex: string) {
  if (!/^5120[0-9a-f]{64}$/.test(recipientHex) || !verifyQuicknet(round, signature)) throw new Error('Invalid Quicknet check')
  const recipient = hex.decode(recipientHex)
  const contract = new arkade.ArkadeContract(client, program, {
    operatorKey: client.operatorKey, recipient: { version: 1n, program: recipient.slice(2) },
  })
  const indexer = client.indexer
  if (!indexer) throw new Error('Indexer required')
  const read = createPoolTransactionReader(indexer)
  async function input(point: Point) {
    if (!/^[0-9a-f]{64}$/.test(point.txid) || !Number.isSafeInteger(point.vout) || point.vout < 0 || point.vout > 0xffffffff) {
      throw new Error('Invalid proof check outpoint')
    }
    const [{ vtxos }, [tx]] = await Promise.all([
      indexer!.getVtxos({ outpoints: [point], spendableOnly: false }), read.requireAll([point.txid]),
    ])
    const output = tx.getOutput(point.vout), [coin] = vtxos
    if (vtxos.length !== 1 || coin.txid !== point.txid || coin.vout !== point.vout || coin.assets?.length ||
        coin.value !== amount || output.amount !== BigInt(amount) || !output.script ||
        coin.script !== hex.encode(contract.pkScript) || hex.encode(output.script) !== coin.script) {
      throw new Error('Expected the exact plain Quicknet check output')
    }
    return { ...coin, sourceTx: tx.toBytes() }
  }
  async function submit(point: Point, path: 'check' | 'refund') {
    const coin = await input(point)
    if (isVtxoSpent(coin) || coin.isUnrolled || coin.isSwept) throw new Error('Check output is no longer spendable')
    const proof = hex.decode(signature)
    const builder = path === 'check'
      ? contract.functions.check({ arkadeScript: [proof] }).withPacket(new UnknownPacket(45, proof))
      : contract.functions.refund()
    return (await builder.from(coin).to(recipient, BigInt(amount)).send()).txid
  }
  async function inspect(point: Point) {
    const coin = await input(point)
    if (!coin.arkTxId) return { status: isVtxoSpent(coin) || coin.isSwept || coin.isUnrolled ? 'unavailable' : 'funded' }
    const [tx] = await read.requireAll([coin.arkTxId])
    const spend = tx.getInput(0), output = tx.getOutput(0)
    if (tx.inputsLength !== 1 || !spend.txid || spend.index !== 0 || tx.outputsLength !== 3 ||
        output.amount !== BigInt(amount) || !output.script || hex.encode(output.script) !== recipientHex) {
      throw new Error('Unexpected Quicknet return transaction')
    }
    const [checkpoint] = await read.requireAll([hex.encode(spend.txid)])
    const source = checkpoint.getInput(0)
    if (checkpoint.inputsLength !== 1 || !source.txid || hex.encode(source.txid) !== point.txid || source.index !== point.vout ||
        source.witnessUtxo?.amount !== BigInt(amount) || hex.encode(source.witnessUtxo.script) !== coin.script) {
      throw new Error('Unexpected Quicknet return checkpoint')
    }
    const packet = Extension.fromTx(tx).getPacketByType(45)?.serialize()
    if (packet && hex.encode(packet) !== signature) throw new Error('Unexpected Quicknet signature')
    return { status: packet ? 'verified' : 'refunded', txid: tx.id }
  }
  return { address: contract.address, amount, round, submit, inspect }
}
