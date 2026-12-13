import { arkade, Extension, isVtxoSpent, UnknownPacket } from '@arkade-os/sdk'
import { verifyEvmnet } from '@arkade-os/spellbook/evmnet'
import evmnetArtifact from './artifact/evmnet_check.json'
import { verifyQuicknet } from '@arkade-os/spellbook/quicknet'
import { hex } from '@scure/base'
import artifact from './artifact/quicknet_check.json'
import { createPoolTransactionReader, indexedPoolSpendInputs } from './pool-transactions'

const program = arkade.programFromArtifact(artifact, { singleOperatorKey: true })
const round = 34757129
const signature = 'ac48459506b9f66fc959d1fe70d2d07cc9e692e6788bd48610fc47513239d7ed28e8c394129efd2ef35535773c068d3c'
const quicknet = { program, round, signature, verify: verifyQuicknet, name: 'Quicknet' }
const evmnet = {
  program: arkade.programFromArtifact(evmnetArtifact, { singleOperatorKey: true }),
  round: 22936000,
  signature: '0da66d02924dc2a9ae06fe60b5239afba88d0d839fab40c57f40d0f56336fa220d4619940f87043a239eb80bc266c12606cbc158fc34f2d46f685f393f595f32',
  verify: verifyEvmnet, name: 'evmnet',
}
type Chain = 'evmnet' | undefined
function selected(drand: Chain) {
  if (drand === undefined) return quicknet
  if (drand === 'evmnet') return evmnet
  throw new Error('Unsupported drand chain')
}
const amount = 1000
type Point = { txid: string; vout: number }

function destination(client: arkade.Arkade, recipientHex: string, drand: Chain) {
  const { program, round, signature, verify } = selected(drand)
  if (!/^5120[0-9a-f]{64}$/.test(recipientHex) || !verify(round, signature)) throw new Error('Invalid beacon check')
  const recipient = hex.decode(recipientHex)
  const contract = new arkade.ArkadeContract(client, program, {
    operatorKey: client.operatorKey, recipient: { version: 1n, program: recipient.slice(2) },
  })
  return { recipient, contract }
}

async function input(client: arkade.Arkade, point: Point) {
  const indexer = client.indexer
  if (!indexer) throw new Error('Indexer required')
  if (!/^[0-9a-f]{64}$/.test(point.txid) || !Number.isSafeInteger(point.vout) || point.vout < 0 || point.vout > 0xffffffff) {
    throw new Error('Invalid proof check outpoint')
  }
  const read = createPoolTransactionReader(indexer)
  const [{ vtxos }, [tx]] = await Promise.all([
    indexer.getVtxos({ outpoints: [point], spendableOnly: false }), read.requireAll([point.txid]),
  ])
  const output = tx.getOutput(point.vout), [coin] = vtxos
  if (vtxos.length !== 1 || coin.txid !== point.txid || coin.vout !== point.vout || coin.assets?.length ||
      coin.value !== amount || output.amount !== BigInt(amount) || !output.script || hex.encode(output.script) !== coin.script) {
    throw new Error('Expected the exact plain beacon check output')
  }
  return { read, indexer, coin: { ...coin, sourceTx: tx.toBytes() } }
}

function matchScript(script: string, contract: { pkScript: Uint8Array }) {
  if (script !== hex.encode(contract.pkScript)) throw new Error('Wrong beacon check script')
}

async function inspectReturn(client: arkade.Arkade, point: Point, drand: Chain, expected?: string) {
  const { signature } = selected(drand)
  const { read, indexer, coin } = await input(client, point)
  if (expected) matchScript(coin.script, destination(client, expected, drand).contract)
  if (!coin.arkTxId) return { status: isVtxoSpent(coin) || coin.isSwept || coin.isUnrolled ? 'unavailable' : 'funded' }
  const [tx] = await read.requireAll([coin.arkTxId])
  const spend = tx.getInput(0), output = tx.getOutput(0)
  if (tx.inputsLength !== 1 || !spend.txid || spend.index !== 0 || tx.outputsLength !== 3 ||
      output.amount !== BigInt(amount) || !output.script || tx.getOutput(1).amount !== 0n || tx.getOutput(2).amount !== 0n) {
    throw new Error('Unexpected beacon return transaction')
  }
  const recipient = hex.encode(output.script)
  if (expected && recipient !== expected) throw new Error('Unexpected beacon return address')
  if (!expected) matchScript(coin.script, destination(client, recipient, drand).contract)
  const [checkpoint] = await read.requireAll([hex.encode(spend.txid)])
  const source = checkpoint.getInput(0)
  if (checkpoint.inputsLength !== 1 || !source.txid || hex.encode(source.txid) !== point.txid || source.index !== point.vout ||
      source.witnessUtxo?.amount !== BigInt(amount) || hex.encode(source.witnessUtxo.script) !== coin.script) {
    throw new Error('Unexpected beacon return checkpoint')
  }
  // An accepted two-step transaction can already expose its packet and spent
  // input. Only the indexed return proves that the operator finalized it.
  if (!await indexedPoolSpendInputs(indexer, { arkTx: tx, checkpoints: [checkpoint] })) {
    return { status: 'pending', txid: tx.id }
  }
  const extension = Extension.fromTx(tx)
  const packet = extension.getPacketByType(45)?.serialize()
  if (packet) {
    if (hex.encode(packet) !== signature) throw new Error('Unexpected beacon signature')
    const entries = extension.getEmulatorPacket()?.entries
    const script = destination(client, recipient, drand).contract.unlock.check({ arkadeScript: [packet] }).fn.arkadeScript
    if (!script || entries?.length !== 1 || entries[0].vin !== 0 || hex.encode(entries[0].script) !== hex.encode(script) ||
        !entries[0].witness || hex.encode(entries[0].witness) !== '01' + (signature.length / 2).toString(16) + signature) {
      throw new Error('Wrong beacon verification program or witness')
    }
  }
  return { status: packet ? 'verified' : 'refunded', txid: tx.id, fundedAt: coin.createdAt.getTime() }
}

export interface AdmissionRecovery {
  drand?: 'evmnet'
  outpoint: string
  rejectedAt: number
  fundedAt: number
  resumedAt: number
}

async function checkedFunding(client: arkade.Arkade, outpoint: string | undefined, drand: Chain) {
  const match = typeof outpoint === 'string' && /^([a-f0-9]{64}):(0|[1-9][0-9]{0,9})$/.exec(outpoint)
  if (!match || match[0] !== outpoint) throw new Error('Enter the beacon check funding outpoint')
  const result = await inspectReturn(client, { txid: match[1], vout: Number(match[2]) }, drand)
  if (result.status !== 'verified' || result.fundedAt === undefined) throw new Error(`An indexed ${selected(drand).name} proof spend is required`)
  return result.fundedAt
}

export async function verifyAdmissionRecovery(client: arkade.Arkade, recovery: AdmissionRecovery) {
  const { outpoint, rejectedAt, fundedAt, resumedAt } = recovery
  if (![rejectedAt, fundedAt, resumedAt].every(Number.isSafeInteger) || rejectedAt <= 0 ||
      fundedAt <= rejectedAt || resumedAt < fundedAt || resumedAt - fundedAt > 15 * 60_000 ||
      resumedAt > Date.now() + 30_000) return false
  return await checkedFunding(client, outpoint, recovery.drand) === fundedAt
}

export async function assertRecentQuicknetCheck(client: arkade.Arkade, outpoint?: string, drand?: 'evmnet') {
  const fundedAt = await checkedFunding(client, outpoint, drand)
  const age = Date.now() - fundedAt
  if (!Number.isSafeInteger(age) || age < 0 || age > 15 * 60_000) throw new Error('Beacon check funding must be from the last 15 minutes')
  return fundedAt
}

export function quicknetCheck(client: arkade.Arkade, recipientHex: string, drand?: 'evmnet') {
  const { round, signature } = selected(drand)
  const { recipient, contract } = destination(client, recipientHex, drand)
  async function submit(point: Point, path: 'check' | 'refund') {
    const { coin } = await input(client, point)
    matchScript(coin.script, contract)
    if (isVtxoSpent(coin) || coin.isUnrolled || coin.isSwept) throw new Error('Check output is no longer spendable')
    const proof = hex.decode(signature)
    const builder = path === 'check'
      ? contract.functions.check({ arkadeScript: [proof] }).withPacket(new UnknownPacket(45, proof))
      : contract.functions.refund()
    return (await builder.from(coin).to(recipient, BigInt(amount)).send()).txid
  }
  return { address: contract.address, amount, round, submit, inspect: (point: Point) => inspectReturn(client, point, drand, recipientHex) }
}
