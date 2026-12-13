import {
  ArkError, assertSubmittedArkTxid, Transaction, type IndexerProvider, type Wallet,
} from '@arkade-os/sdk'
import { base64 } from '@scure/base'
import { confirmedPoolReplacement, verifiedKeeperCheckpoints } from 'arkade-coinflip/dist/beacon-submit.js'
import { indexedPoolSpendProgress, PoolSpendConflict } from 'arkade-coinflip/dist/pool-transactions.js'
import type { KeeperIntent, SQLiteFinalizations } from './finalization-store.js'

type Provider = Pick<Wallet['arkProvider'], 'getInfo' | 'submitTx' | 'finalizeTx'>
type Index = Pick<IndexerProvider, 'getVtxos' | 'getVirtualTxs'>
type Store = Pick<SQLiteFinalizations, 'prepare' | 'accept' | 'remove' | 'page'>
const decode = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt))

/** One journal per vault. Only wrap the identity-free covenant clients.
 * Recovery has no authority to submit a spend, select a round or sign. */
export class KeeperFinalizer {
  readonly provider: Provider
  private readonly live = new Map<string, number>()
  private readonly busy = new Set<string>()
  private readonly jobs = new Set<Promise<void>>()
  private readonly acknowledged = new Set<string>()
  private after = 0
  private scanning = false

  constructor(
    private readonly operator: Provider,
    private readonly index: Index,
    private readonly store: Store,
    private readonly warn: (error: Error) => void = () => {},
  ) {
    this.provider = {
      getInfo: () => operator.getInfo(),
      submitTx: async (arkTx, checkpoints) => {
        const original = decode(arkTx), txid = original.id
        if (this.live.has(txid) || this.busy.has(txid)) throw new Error('Keeper transaction in progress')
        this.live.set(txid, Date.now())
        const intent = { txid, arkTx, checkpoints: [...checkpoints] }
        try {
          if (await store.prepare(intent) === 'signed') throw new Error('Keeper transaction already accepted')
          const reply = await operator.submitTx(arkTx, checkpoints).catch(async error => {
            // Other failures can be lost acceptance replies. Retain the original.
            if (error instanceof ArkError && error.name === 'INVALID_ARK_PSBT' && error.metadata?.tx === arkTx) {
              await store.remove(intent).catch(() => this.warning())
            }
            throw error
          })
          assertSubmittedArkTxid(reply, original, 'keeper')
          // Save the response before control returns to the SDK. Even if this
          // promotion fails, let the SDK finish the already accepted spend.
          try {
            verifiedKeeperCheckpoints(checkpoints.map(decode), reply.signedCheckpointTxs)
            await store.accept(intent, reply.signedCheckpointTxs)
          } catch { this.warning() }
          return reply
        } finally { this.live.delete(txid) }
      },
      finalizeTx: async (txid, signed) => {
        this.live.set(txid, Date.now())
        try {
          await operator.finalizeTx(txid, signed)
          this.acknowledged.add(txid)
        } finally { this.live.delete(txid) }
      },
    }
  }

  private warning() { this.warn(new Error('Keeper finalization needs reconciliation')) }

  private async reconcile(intent: KeeperIntent, signal?: AbortSignal) {
    const { txid } = intent
    const arkTx = decode(intent.arkTx), checkpoints = intent.checkpoints.map(decode)
    if (arkTx.id !== txid) throw new Error('Keeper journal ID mismatch')
    const progress = await indexedPoolSpendProgress(this.index, { arkTx, checkpoints }).catch(async error => {
      if (!(error instanceof PoolSpendConflict) || !await confirmedPoolReplacement(this.index, error.coin, txid)) throw error
      return { successor: true }
    })
    if (!progress || signal?.aborted) return
    if (progress.successor) {
      await this.store.remove(intent)
      this.acknowledged.delete(txid)
      return
    }
    if (this.acknowledged.has(txid)) return
    // An accepted projection also occurs when only the output index lags.
    // Retry only on versions checked for transaction-scoped idempotence.
    const { version, network } = await this.operator.getInfo()
    if (version !== 'v0.9.27' && version !== 'v0.9.28' &&
        !(network === 'regtest' && version === 'v0.9.27-quicknet')) {
      this.warn(new Error('Cannot retry finalization on an unverified operator version'))
      return
    }
    const signed = intent.signed ?? (await this.index.getVirtualTxs(checkpoints.map(cp => cp.id))).txs
    const verified = verifiedKeeperCheckpoints(checkpoints, signed)
    if (!intent.signed) await this.store.accept(intent, verified)
    if (signal?.aborted) return
    await this.operator.finalizeTx(txid, verified)
    this.acknowledged.add(txid)
  }

  // The timer does not await a preceding pass. A slow row owns one slot,
  // never the entire scan, keeper, or refund budgets.
  async recover(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || this.scanning || this.jobs.size >= 4) return
    this.scanning = true
    const pass: Promise<void>[] = []
    try {
      const rows = await this.store.page(this.after, 8)
      if (signal?.aborted) return
      for (const { sequence, intent } of rows) {
        this.after = sequence
        // A hung live HTTP request must not suppress reconciliation forever.
        // This grace period only defers a read. It never authorizes a write.
        const started = this.live.get(intent.txid)
        if (this.busy.has(intent.txid) || (started !== undefined && Date.now() - started < 8000)) continue
        this.busy.add(intent.txid)
        const job = this.reconcile(intent, signal).catch(() => this.warning()).finally(() => {
          this.busy.delete(intent.txid)
          this.jobs.delete(job)
        })
        this.jobs.add(job)
        pass.push(job)
        if (this.jobs.size >= 4) break
      }
      if (rows.length < 8 && (!rows.length || rows[rows.length - 1].sequence === this.after)) this.after = 0
    } finally { this.scanning = false }
    await Promise.all(pass)
  }

  async drain() { await Promise.allSettled(this.jobs) }
}
