import { Transaction, isVtxoSpent, type IndexerProvider, type VirtualCoin } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { createTxidBatchReader, type TxidBatchReader } from '@arkade-os/spellbook/txid-reader'

export function createPoolTransactionReader(indexer: Pick<IndexerProvider, 'getVirtualTxs'>): TxidBatchReader<Transaction> {
  return createTxidBatchReader<Transaction>(async ids => {
    const { txs } = await indexer.getVirtualTxs(ids)
    return txs.map(encoded => Transaction.fromPSBT(base64.decode(encoded)))
  }, tx => tx.id, 24)
}

/**
 * Discovery only. A source that the index cannot return stays queued. Never infer
 * a refund, fill or absence of a spend from this reader's partial results.
 * Receipt, renewal and settlement verification use the strict reader above.
 */
export function createOrderSourceReader(indexer: Pick<IndexerProvider, 'getVirtualTxs'>): TxidBatchReader<Transaction> {
  const page = async (ids: string[]): Promise<Transaction[]> => {
    const { txs } = await indexer.getVirtualTxs(ids)
    const expected = new Set(ids)
    const rows = new Map<string, Transaction | undefined>()
    for (const encoded of txs) {
      try {
        const tx = Transaction.fromPSBT(base64.decode(encoded)), id = tx.id
        if (expected.has(id)) rows.set(id, rows.has(id) ? undefined : tx)
      } catch { continue }
    }
    return [...rows.values()].filter((tx): tx is Transaction => !!tx)
  }
  return createTxidBatchReader<Transaction>(async ids => {
    try { return await page(ids) } catch { /* isolate a refused source below */ }
    const found: Transaction[] = []
    let failed = ids
    // Follow at most one failed half. A whole-page outage costs at most two
    // extra reads, and one bad source costs at most 11 reads for 32 orders.
    while (failed.length > 1) {
      const middle = Math.ceil(failed.length / 2)
      const halves = [failed.slice(0, middle), failed.slice(middle)]
      const [left, right] = await Promise.allSettled(halves.map(page))
      if (left.status === 'fulfilled') found.push(...left.value)
      if (right.status === 'fulfilled') found.push(...right.value)
      if (left.status === right.status) break
      failed = halves[left.status === 'rejected' ? 0 : 1]
    }
    return found
  }, tx => tx.id, 32, 2)
}

type SpendIndex = Pick<IndexerProvider, 'getVtxos' | 'getVirtualTxs'>
type Build = { arkTx: Transaction; checkpoints: Transaction[] }

export async function readPoolSource(txid: string, indexer: Pick<IndexerProvider, 'getVirtualTxs'>): Promise<Transaction> {
  const txs = (await indexer.getVirtualTxs([txid])).txs.map(encoded => Transaction.fromPSBT(base64.decode(encoded))).filter(tx => tx.id === txid)
  if (txs.length !== 1) throw new Error('Pool source transaction is unavailable or mismatched')
  return txs[0]
}

export class PoolSpendConflict extends Error {
  constructor(readonly coin: VirtualCoin) {
    super('Pool input was consumed by a different transaction; retain its recovery journal')
  }
}

/** No receipt on partial indexing. Check the original inputs, checkpoints and first output before trusting a txid. */
export async function indexedPoolSpend(indexer: SpendIndex, built: Build): Promise<Transaction | undefined> {
  if (await indexedPoolSpendInputs(indexer, built)) return readPoolSource(built.arkTx.id, indexer)
}

export async function indexedPoolSpendInputs(indexer: SpendIndex, { arkTx, checkpoints }: Build): Promise<VirtualCoin[] | undefined> {
  if (!checkpoints.length || checkpoints.length !== arkTx.inputsLength) throw new Error('Incomplete pool spend')
  const outpoints = checkpoints.map((checkpoint, vin) => {
    const input = arkTx.getInput(vin), source = checkpoint.getInput(0)
    if (checkpoint.inputsLength !== 1 || !source.txid || source.index === undefined ||
        !input.txid || hex.encode(input.txid) !== checkpoint.id || input.index !== 0) throw new Error('Invalid pool checkpoint')
    return { txid: hex.encode(source.txid), vout: source.index }
  })
  const coins = (await indexer.getVtxos({ outpoints, spendableOnly: false })).vtxos
  const inputs: VirtualCoin[] = []
  for (const [vin, point] of outpoints.entries()) {
    const matches = coins.filter(value => value.txid === point.txid && value.vout === point.vout)
    if (matches.length !== 1) continue
    const coin = matches[0], checkpoint = checkpoints[vin], previous = checkpoint.getInput(0).witnessUtxo
    if (!previous || coin.value !== Number(previous.amount) || coin.script !== hex.encode(previous.script)) throw new Error('Pool input differs from its indexed source')
    if (!isVtxoSpent(coin)) continue
    if (coin.spentBy !== checkpoint.id || coin.arkTxId !== arkTx.id) throw new PoolSpendConflict(coin)
    inputs.push(coin)
  }
  if (inputs.length !== outpoints.length) return
  const first = arkTx.getOutput(0)
  const indexed = (await indexer.getVtxos({ outpoints: [{ txid: arkTx.id, vout: 0 }], spendableOnly: false })).vtxos
  const outputs = indexed.filter(c => c.txid === arkTx.id && c.vout === 0)
  if (outputs.length !== 1 || BigInt(outputs[0].value) !== first.amount ||
      !first.script || outputs[0].script !== hex.encode(first.script)) return
  return inputs
}
