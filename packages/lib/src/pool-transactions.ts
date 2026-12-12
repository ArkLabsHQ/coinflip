import { Transaction, type IndexerProvider } from '@arkade-os/sdk'
import { base64 } from '@scure/base'
import { createTxidBatchReader, type TxidBatchReader } from '@arkade-os/spellbook/txid-reader'

export function createPoolTransactionReader(indexer: Pick<IndexerProvider, 'getVirtualTxs'>): TxidBatchReader<Transaction> {
  return createTxidBatchReader<Transaction>(async ids => {
    const { txs } = await indexer.getVirtualTxs(ids)
    return txs.map(encoded => Transaction.fromPSBT(base64.decode(encoded)))
  }, tx => tx.id, 24)
}
