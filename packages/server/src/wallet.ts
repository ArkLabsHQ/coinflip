import { SingleKey, Wallet, RestOperatorProvider, RestIndexerProvider, EsploraProvider } from '@arkade-os/sdk'
import { SQLiteContractRepository, SQLiteWalletRepository, type SQLExecutor } from '@arkade-os/sdk/repositories/sqlite'

export const operatorUrl = process.env.ARK_SERVER_URL || 'https://mutinynet.arkade.sh'

export async function openWallet(db: SQLExecutor) {
  const load = () => db.get<{ private_key_hex: string }>('SELECT private_key_hex FROM house_wallet WHERE id = 1')
  let row = await load()
  if (!row) {
    const key = SingleKey.fromRandomBytes()
    await db.run('INSERT OR IGNORE INTO house_wallet (id, private_key_hex, public_key_hex) VALUES (1, ?, ?)',
      [key.toHex(), Buffer.from(await key.compressedPublicKey()).toString('hex')])
    row = await load()
  }
  if (!row) throw new Error('Vault wallet initialization failed')
  return Wallet.create({
    identity: SingleKey.fromHex(row.private_key_hex),
    concurrentSpending: true,
    ...(process.env.ESPLORA_URL ? {
      operatorProvider: new RestOperatorProvider(operatorUrl),
      indexerProvider: new RestIndexerProvider(operatorUrl),
      onchainProvider: new EsploraProvider(process.env.ESPLORA_URL),
    } : { service: { operatorUrl } }),
    storage: {
      walletRepository: new SQLiteWalletRepository(db),
      contractRepository: new SQLiteContractRepository(db),
    },
  })
}
