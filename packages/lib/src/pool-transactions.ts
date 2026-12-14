import { Transaction, isVtxoSpent, type IndexerProvider, type VirtualCoin } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { createTxidBatchReader, type TxidBatchReader } from '@arkade-os/spellbook/txid-reader'

export function createPoolTransactionReader(indexer: Pick<IndexerProvider, 'getVirtualTxs'>): TxidBatchReader<Transaction> {
  return createTxidBatchReader<Transaction>(async ids => {
    const { txs } = await indexer.getVirtualTxs(ids)
    return txs.map(encoded => Transaction.fromPSBT(base64.decode(encoded)))
  }, tx => tx.id, 24)
}

// Activity verifies many independent admissions at once. Group their inputs by
// output index so the txid reader can still reject duplicates and match exact
// outpoints. No spent state survives a completed request.
export function createPoolInputReader(indexer: Pick<IndexerProvider, 'getVtxos'>) {
  const readers = new Map<number, TxidBatchReader<VirtualCoin>>()
  return ({ txid, vout }: { txid: string; vout: number }) => {
    let read = readers.get(vout)
    if (!read) {
      read = createTxidBatchReader<VirtualCoin>(async ids => {
        const outpoints = ids.map(txid => ({ txid, vout }))
        const { vtxos } = await indexer.getVtxos({ outpoints, spendableOnly: false })
        return vtxos.filter(coin => coin.vout === vout)
      }, coin => coin.txid, 24)
      readers.set(vout, read)
    }
    return read(txid)
  }
}

const orderPageSize = 32
const recoveryWindowSize = 4
type OrderIndexer = Pick<IndexerProvider, 'getVirtualTxs'>
const recoveryPhases = new WeakMap<OrderIndexer, Map<string, number>>()

function nextRecoveryWindow(indexer: OrderIndexer, queue: string) {
  let phases = recoveryPhases.get(indexer)
  if (!phases) recoveryPhases.set(indexer, phases = new Map())
  const start = phases.get(queue) ?? 0
  // Bound memory if a long-lived indexer sees many temporary pools.
  phases.delete(queue)
  if (phases.size >= 256) phases.delete(phases.keys().next().value!)
  phases.set(queue, (start + recoveryWindowSize) % orderPageSize)
  return start
}

/**
 * Discovery only. A source that the index cannot return stays queued. Never infer
 * a refund, fill or absence of a spend from this reader's partial results.
 * Receipt, renewal and settlement verification use the strict reader above.
 */
export function createOrderSourceReader(indexer: OrderIndexer, queue: string): TxidBatchReader<Transaction> {
  // Stable positions are covered in eight scans. Every page within the scan
  // uses the same window, regardless of which requests complete first.
  const window = nextRecoveryWindow(indexer, queue)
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
    // A single refused source still costs at most 11 reads per full page.
    while (failed.length > 1) {
      const middle = Math.ceil(failed.length / 2)
      const halves = [failed.slice(0, middle), failed.slice(middle)]
      const [left, right] = await Promise.allSettled(halves.map(page))
      if (left.status === 'fulfilled') found.push(...left.value)
      if (right.status === 'fulfilled') found.push(...right.value)
      if (left.status === 'fulfilled' && right.status === 'fulfilled') break
      if (left.status === 'rejected' && right.status === 'rejected') {
        // Retry only unresolved IDs in this window. A refused singleton
        // has already been tested and needs no second request.
        const unresolved = new Set(halves.filter(half => half.length > 1).flat())
        // Wrap a short final page without wasting turns on nonexistent slots.
        const start = window % (Math.ceil(ids.length / recoveryWindowSize) * recoveryWindowSize)
        const retry = ids.slice(start, start + recoveryWindowSize).filter(id => unresolved.has(id))
        for (let i = 0; i < retry.length; i += 2) {
          const rows = await Promise.allSettled(retry.slice(i, i + 2).map(id => page([id])))
          for (const row of rows) if (row.status === 'fulfilled') found.push(...row.value)
        }
        break
      }
      failed = halves[left.status === 'rejected' ? 0 : 1]
    }
    return found
  }, tx => tx.id, orderPageSize, 2)
}

type SpendIndex = Pick<IndexerProvider, 'getVtxos' | 'getVirtualTxs'>
type Build = { arkTx: Transaction; checkpoints: Transaction[] }
type SpendReadOptions = { batchSuccessor?: boolean }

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
export async function indexedPoolSpend(indexer: SpendIndex, built: Build, options?: SpendReadOptions): Promise<Transaction | undefined> {
  if ((await indexedPoolSpendProgress(indexer, built, options))?.successor) return readPoolSource(built.arkTx.id, indexer)
}

export async function indexedPoolSpendInputs(indexer: SpendIndex, built: Build): Promise<VirtualCoin[] | undefined> {
  const progress = await indexedPoolSpendProgress(indexer, built)
  return progress?.successor ? progress.inputs : undefined
}

/** Matching spent inputs can precede finalization. Only a matching successor resolves the spend. */
export async function indexedPoolSpendProgress(indexer: SpendIndex, { arkTx, checkpoints }: Build, options?: SpendReadOptions) {
  if (!checkpoints.length || checkpoints.length !== arkTx.inputsLength) throw new Error('Incomplete pool spend')
  const outpoints = checkpoints.map((checkpoint, vin) => {
    const input = arkTx.getInput(vin), source = checkpoint.getInput(0)
    if (checkpoint.inputsLength !== 1 || !source.txid || source.index === undefined ||
        !input.txid || hex.encode(input.txid) !== checkpoint.id || input.index !== 0) throw new Error('Invalid pool checkpoint')
    return { txid: hex.encode(source.txid), vout: source.index }
  })
  const successor = { txid: arkTx.id, vout: 0 }
  const batchSuccessor = options?.batchSuccessor === true
  const coins = (await indexer.getVtxos({ outpoints: batchSuccessor ? [...outpoints, successor] : outpoints, spendableOnly: false })).vtxos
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
  const indexed = batchSuccessor ? coins : (await indexer.getVtxos({ outpoints: [successor], spendableOnly: false })).vtxos
  const outputs = indexed.filter(c => c.txid === successor.txid && c.vout === successor.vout)
  if (outputs.length === 0) return { inputs, successor: false }
  if (outputs.length !== 1 || BigInt(outputs[0].value) !== first.amount ||
      !first.script || outputs[0].script !== hex.encode(first.script)) return
  return { inputs, successor: true }
}
