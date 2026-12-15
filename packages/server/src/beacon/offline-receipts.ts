import { arkade, asset, RestOperatorProvider } from '@arkade-os/sdk'
import { pairedDescriptors } from 'arkade-coinflip/dist/pool-protocol.js'
import { beaconChainHash, verifyBeaconProofRecord } from './proof.js'
import { validateBeaconVaultPolicy, type PoolGameDescriptor } from 'arkade-coinflip'
import { verifyTableReceipt, type FlipReceipt } from 'arkade-coinflip/beacon-receipt'
import { createPoolGameVault, verifyPoolBootstrap } from 'arkade-coinflip/dist/pool-game-vault.js'
import { PoolIndexer } from 'arkade-coinflip/dist/pool-indexer.js'
import type { SQLExecutor } from '../db.js'
import { INDEX_RESPONSE_TIMEOUT_MS, PoolReads } from '../pool/reads.js'
import { readIndexedReceipt, type BeaconReceiptState } from './receipt.js'

type RecordRow = {
  descriptor: string
  receipt: string | null
  txid: string | null
  round: number | null
  slot: number | null
  proofRound: number | null
  version: number | null
  chainHash: string | null
  signature: string | null
}

function publicVault(raw: string): PoolGameDescriptor {
  const { version, name, network, operatorUrl, operatorPubkey, operatorPayoutPkScript, controlAssetId, shareAssetId,
    bootstrapTxid, checkpointPsbts, minHouseEdgeBps, maxStakeBps, operatorFeeBps, beacon } = JSON.parse(raw) as PoolGameDescriptor
  const url = new URL(operatorUrl)
  const control = asset.AssetId.fromString(controlAssetId)
  if (version !== 1 || typeof name !== 'string' || typeof network !== 'string' || typeof operatorUrl !== 'string' ||
      !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      typeof operatorPubkey !== 'string' || !/^[a-f0-9]{64}$/.test(operatorPubkey) ||
      typeof operatorPayoutPkScript !== 'string' || !/^5120[a-f0-9]{64}$/.test(operatorPayoutPkScript) ||
      typeof bootstrapTxid !== 'string' || !/^[a-f0-9]{64}$/.test(bootstrapTxid) ||
      typeof controlAssetId !== 'string' || typeof shareAssetId !== 'string' || control.groupIndex !== 0 ||
      control.toString() !== controlAssetId || asset.AssetId.create(Buffer.from(control.txid).toString('hex'), 1).toString() !== shareAssetId ||
      operatorFeeBps !== 0 || !Number.isInteger(maxStakeBps) || maxStakeBps < 1 || maxStakeBps > 2000 ||
      !Number.isInteger(minHouseEdgeBps) || minHouseEdgeBps < 0 || minHouseEdgeBps > 1000 ||
      !Array.isArray(checkpointPsbts) || checkpointPsbts.length !== 2 || checkpointPsbts.some(v => typeof v !== 'string')) {
    throw new Error('Invalid stored vault')
  }
  return { version, name, network, operatorUrl, operatorPubkey, operatorPayoutPkScript, controlAssetId, shareAssetId,
    bootstrapTxid, checkpointPsbts, minHouseEdgeBps, maxStakeBps, operatorFeeBps, beacon: validateBeaconVaultPolicy(beacon) }
}

function savedReceipt(row: RecordRow, orderTxid: string, descriptor: PoolGameDescriptor): FlipReceipt {
  const r = JSON.parse(row.receipt!) as FlipReceipt
  if (r.orderTxid !== orderTxid || r.txid !== row.txid || r.round !== row.round || r.slot !== row.slot ||
      !verifyTableReceipt(r, descriptor.minHouseEdgeBps, descriptor.beacon.drand)) throw new Error('Invalid stored receipt')
  const { txid, round, slot, signature, randomness, ticketHex, edgeBps, stakeSats, payoutSats, code, roll, side, result, drand } = r
  return { orderTxid, txid, round, slot, signature, randomness, ticketHex, edgeBps, stakeSats, payoutSats, code, roll, side, result, ...(drand && { drand }) }
}

export class OfflineReceipts {
  private readonly reads = new PoolReads(INDEX_RESPONSE_TIMEOUT_MS, 4)
  private readonly pending = new Map<string, Promise<BeaconReceiptState>>()

  constructor(private readonly operatorUrl: string) {}

  async descriptor(db: Pick<SQLExecutor, 'get'>) {
    const row = await db.get<{ descriptor_json: string }>("SELECT descriptor_json FROM arcade_bootstrap WHERE id = 1 AND status = 'ready'")
    if (!row) throw new Error('Vault history unavailable')
    return publicVault(row.descriptor_json)
  }

  async saved(db: Pick<SQLExecutor, 'get'>, orderTxid: string): Promise<BeaconReceiptState | undefined> {
    const row = await db.get<RecordRow>(`SELECT b.descriptor_json AS descriptor, r.receipt_json AS receipt, r.txid, r.round, r.slot
      FROM beacon_receipts r JOIN arcade_bootstrap b ON b.id = 1 AND b.status = 'ready' WHERE r.order_txid = ?`, [orderTxid])
    if (!row) return
    const receiptVault = publicVault(row.descriptor)
    return { status: 'settled', receipt: savedReceipt(row, orderTxid, receiptVault), receiptVault }
  }

  async savedPair(primary: Pick<SQLExecutor, 'get'>, peer: Pick<SQLExecutor, 'get'>, orderTxid: string) {
    const main = await this.saved(primary, orderTxid)
    if (main) return main
    const row = await peer.get<RecordRow>('SELECT receipt_json AS receipt, txid, round, slot FROM beacon_receipts WHERE order_txid = ?', [orderTxid])
    if (!row) return
    const receiptVault = pairedDescriptors(await this.descriptor(primary))[1]
    return { status: 'settled', receipt: savedReceipt(row, orderTxid, receiptVault), receiptVault }
  }

  async lookup(db: Pick<SQLExecutor, 'get'>, orderTxid: string): Promise<BeaconReceiptState> {
    // One SQLite snapshot. No store access after the wallet takes over or the next retry closes it.
    const row = await db.get<RecordRow>(`SELECT b.descriptor_json AS descriptor, r.receipt_json AS receipt, r.txid, r.round, r.slot,
      p.round AS proofRound, p.version, p.chain_hash AS chainHash, p.signature
      FROM arcade_bootstrap b LEFT JOIN beacon_receipts r ON r.order_txid = ?
      LEFT JOIN beacon_proof p ON p.slot = 1
      WHERE b.id = 1 AND b.status = 'ready' AND b.descriptor_json IS NOT NULL`, [orderTxid])
    if (!row) throw new Error('Vault history unavailable')
    const receiptVault = publicVault(row.descriptor)
    if (row.receipt !== null) return { status: 'settled', receipt: savedReceipt(row, orderTxid, receiptVault), receiptVault }

    const key = receiptVault.bootstrapTxid + ':' + orderTxid
    const existing = this.pending.get(key)
    if (existing) return existing
    const read = this.reads.run(key, () => this.replay(receiptVault, orderTxid, row)).finally(() => this.pending.delete(key))
    this.pending.set(key, read)
    return read
  }

  private async replay(descriptor: PoolGameDescriptor, orderTxid: string, row: RecordRow): Promise<BeaconReceiptState> {
    const expected = process.env.ARK_SERVER_PUBLIC_URL || this.operatorUrl
    if (descriptor.operatorUrl.replace(/\/$/, '') !== expected.replace(/\/$/, '')) throw new Error('Wrong vault operator')
    const info = await new RestOperatorProvider(this.operatorUrl).getInfo()
    if (info.network !== descriptor.network) throw new Error('Wrong vault network')
    const indexer = new PoolIndexer(this.operatorUrl)
    const client = await arkade.Arkade.connect({ arkade: { getInfo: async () => info }, indexer })
    try {
      await verifyPoolBootstrap(createPoolGameVault(client, descriptor), descriptor, indexer)
      const result = await readIndexedReceipt(client, descriptor, orderTxid, (_, round) => {
        const { version, chainHash, proofRound, signature } = row
        const proof = verifyBeaconProofRecord(round, { version, chainHash, round: proofRound, signature }, descriptor.beacon.drand)
        if (proof) return { version: 1, chainHash: beaconChainHash(descriptor.beacon.drand), round, signature: proof.signature }
      })
      if (result.status === 'pending' && !result.timeline) throw new Error('No indexed admission')
      return result.status === 'settled' ? { ...result, receiptVault: descriptor } : result
    } finally { await client.dispose() }
  }
}
