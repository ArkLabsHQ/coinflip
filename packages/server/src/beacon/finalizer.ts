import {
  ArkError, assertSubmittedArkTxid, Transaction, type IndexerProvider, type Wallet,
} from '@arkade-os/sdk'
import { base64 } from '@scure/base'
import {
  confirmedPoolReplacement, prepareKeeperCheckpoints, verifiedKeeperArkTx, verifiedKeeperCheckpoints, verifiedKeeperReply,
} from 'arkade-coinflip/dist/beacon-submit.js'
import { indexedPoolSpendProgress, PoolSpendConflict } from 'arkade-coinflip/dist/pool-transactions.js'
import type { FinalizationScope, KeeperIntent, SQLiteFinalizations } from './finalization-store.js'

type Provider = Pick<Wallet['arkProvider'], 'getInfo' | 'submitTx' | 'finalizeTx'>
type Index = Pick<IndexerProvider, 'getVtxos' | 'getVirtualTxs'>
const decode = (psbt: string) => Transaction.fromPSBT(base64.decode(psbt))

export interface KeeperTiming {
  oneShot?: true
  txid: string
  submitMs: number
  betweenMs: number
  finalizeMs: number
  totalMs: number
}

class RecoverySweep {
  readonly jobs = new Set<Promise<void>>()
  private after = 0
  private through = 0
  private scanning = false

  constructor(private readonly capacity: number) {}

  get full() { return this.jobs.size >= this.capacity }

  async scan(store: SQLiteFinalizations, visit: (intent: KeeperIntent) => Promise<void> | undefined, signal?: AbortSignal) {
    if (signal?.aborted || this.scanning || this.full) return
    this.scanning = true
    const pass: Promise<void>[] = []
    try {
      // A growing journal must not keep an earlier, temporarily unreadable
      // transaction behind the cursor forever.
      if (!this.through) this.through = await store.horizon()
      if (!this.through || signal?.aborted) return
      const rows = await store.page(this.after, 8, this.through)
      if (signal?.aborted) return
      for (const { sequence, intent } of rows) {
        if (this.full) break
        this.after = sequence
        const work = visit(intent)
        if (!work) continue
        const job = work.finally(() => this.jobs.delete(job))
        this.jobs.add(job)
        pass.push(job)
      }
      if (this.after >= this.through || !rows.length ||
          (rows.length < 8 && rows[rows.length - 1].sequence === this.after)) {
        this.after = this.through = 0
      }
    } finally { this.scanning = false }
    await Promise.all(pass)
  }
}

function queue(store: SQLiteFinalizations, capacity: number) {
  return { store, recovery: new RecoverySweep(capacity), cleanup: new RecoverySweep(2), accepted: new Set<string>(), writing: new Map<string, { observed: boolean }>() }
}

type Queue = ReturnType<typeof queue>

/** One journal per vault. Recovery has no authority to submit a spend,
 * select a round or sign. Only the live treasury keeper can supply an identity. */
export class KeeperFinalizer {
  readonly provider: Provider
  private readonly live = new Map<string, number>()
  private readonly busy = new Set<string>()
  private readonly queues: Record<FinalizationScope, Queue>
  private readonly inspecting = new Set<string>()
  private readonly acknowledged = new Set<string>()

  constructor(
    private readonly operator: Provider,
    private readonly index: Index,
    private readonly store: SQLiteFinalizations,
    private readonly warn: (error: Error) => void = () => {},
  ) {
    this.queues = {
      keeper: queue(store.scoped('keeper'), 4),
      wager: queue(store.scoped('wager'), 2),
      liquidity: queue(store.scoped('liquidity'), 2),
    }
    this.provider = this.providerFor('keeper')
  }

  providerFor(scope: FinalizationScope, onPublished?: (timing: KeeperTiming) => void,
    identity?: Pick<Wallet['identity'], 'sign' | 'xOnlyPublicKey'>): Provider {
    if (identity && scope !== 'keeper') throw new Error('Only the treasury keeper can sign')
    const operator = this.operator
    // The lane runs one keeper publish at a time. This sample belongs to its provider,
    // separate from the admin check provider and the journal recovery workers.
    let submitted: { txid: string; startedAt: number; finishedAt: number } | undefined
    return {
      getInfo: () => operator.getInfo(),
      submitTx: async (arkTx, checkpoints) => {
        const original = decode(arkTx), txid = original.id
        if (this.live.has(txid) || this.busy.has(txid)) throw new Error('Keeper transaction in progress')
        this.live.set(txid, Date.now())
        try {
          const local = checkpoints.map(decode)
          const prepared = await prepareKeeperCheckpoints(original, local, identity)
          const intent = { txid, arkTx, checkpoints: prepared?.map(cp => base64.encode(cp.toPSBT())) ?? [...checkpoints] }
          // Manual refunds and entries saved before queue isolation keep
          // their original owner. prepare still compares every original byte.
          const store = this.queues[await this.store.owner(txid) ?? scope].store
          if (await store.prepare(intent) === 'signed') throw new Error('Keeper transaction already accepted')
          const startedAt = onPublished && performance.now()
          const reply = await operator.submitTx(arkTx, checkpoints).catch(async error => {
            // Other failures can be lost acceptance replies. Retain the original.
            if (error instanceof ArkError && error.name === 'INVALID_ARK_PSBT' && error.metadata?.tx === arkTx) {
              await store.remove(intent).catch(() => this.warning())
            }
            throw error
          })
          const finishedAt = onPublished && performance.now()
          assertSubmittedArkTxid(reply, original, 'keeper')
          if (prepared && !reply.finalArkTx) throw new Error('Missing keeper transaction signatures')
          if (reply.finalArkTx) {
            const finalArkTx = verifiedKeeperArkTx(original, decode(reply.finalArkTx))
            const result = verifiedKeeperReply(prepared ?? local, reply.signedCheckpointTxs)
            // Even if promotion fails, let the SDK finish the already accepted spend.
            await store.accept(intent, result.complete).catch(() => this.warning())
            const oneShot = prepared && result.echoed && local.every(cp => cp.getInput(0).tapScriptSig?.length)
            if (oneShot) {
              this.acknowledged.add(txid)
              if (startedAt !== undefined && finishedAt !== undefined) {
                const submitMs = Math.round(finishedAt - startedAt)
                try { onPublished?.({ txid, oneShot: true, submitMs, betweenMs: 0, finalizeMs: 0, totalMs: submitMs }) }
                catch { /* Diagnostics cannot change the confirmed result. */ }
              }
            } else if (startedAt !== undefined && finishedAt !== undefined) submitted = { txid, startedAt, finishedAt }
            return { ...reply, finalArkTx, signedCheckpointTxs: result.returned }
          }
          try { await store.accept(intent, verifiedKeeperCheckpoints(local, reply.signedCheckpointTxs)) }
          catch { this.warning() }
          if (startedAt !== undefined && finishedAt !== undefined) submitted = { txid, startedAt, finishedAt }
          return reply
        } finally { this.live.delete(txid) }
      },
      finalizeTx: async (txid, signed) => {
        this.live.set(txid, Date.now())
        const sample = submitted?.txid === txid ? submitted : undefined
        if (sample) submitted = undefined
        const finalizeStart = sample && performance.now()
        try {
          await operator.finalizeTx(txid, signed)
          const finishedAt = sample && performance.now()
          this.acknowledged.add(txid)
          if (sample && finalizeStart !== undefined && finishedAt !== undefined) {
            try {
              onPublished?.({
                txid,
                submitMs: Math.round(sample.finishedAt - sample.startedAt),
                betweenMs: Math.round(finalizeStart - sample.finishedAt),
                finalizeMs: Math.round(finishedAt - finalizeStart),
                totalMs: Math.round(finishedAt - sample.startedAt),
              })
            } catch { /* Diagnostics cannot change the confirmed result. */ }
          }
        } finally { this.live.delete(txid) }
      },
    }
  }

  private warning() { this.warn(new Error('Keeper finalization needs reconciliation')) }

  private async reconcile(queue: Queue, intent: KeeperIntent, inspectOnly: boolean, signal?: AbortSignal) {
    const { txid } = intent
    const arkTx = decode(intent.arkTx), checkpoints = intent.checkpoints.map(decode)
    if (arkTx.id !== txid) throw new Error('Keeper journal ID mismatch')
    const progress = await indexedPoolSpendProgress(this.index, { arkTx, checkpoints }).catch(async error => {
      if (!(error instanceof PoolSpendConflict) || !await confirmedPoolReplacement(this.index, error.coin, txid)) throw error
      return { successor: true }
    })
    if (!progress || signal?.aborted) return
    if (progress.successor) {
      await queue.store.remove(intent)
      this.acknowledged.delete(txid)
      const pending = queue.writing.get(txid)
      if (pending) pending.observed = true
      return
    }
    if (inspectOnly || this.acknowledged.has(txid)) return
    // The index answered. Further reads (operator info, checkpoints) can
    // stall independently, so inspection of unrelated rows is worthwhile.
    queue.accepted.add(txid)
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
    if (!intent.signed) await queue.store.accept(intent, verified)
    if (signal?.aborted) return
    const pending = { observed: false }
    queue.writing.set(txid, pending)
    try {
      await this.operator.finalizeTx(txid, verified)
      if (!pending.observed) this.acknowledged.add(txid)
    } finally { queue.writing.delete(txid) }
  }

  private visit(queue: Queue, intent: KeeperIntent, inspectOnly: boolean, signal?: AbortSignal) {
    const { txid } = intent
    const started = this.live.get(txid)
    if (started !== undefined && Date.now() - started < 8000) return
    if (inspectOnly) {
      if (this.inspecting.has(txid) || (this.busy.has(txid) && !queue.writing.has(txid))) return
      this.inspecting.add(txid)
      return this.reconcile(queue, intent, true, signal).catch(() => this.warning())
        .finally(() => this.inspecting.delete(txid))
    }
    if (this.busy.has(txid) || this.inspecting.has(txid)) return
    this.busy.add(txid)
    return this.reconcile(queue, intent, false, signal).catch(() => this.warning())
      .finally(() => { queue.accepted.delete(txid); this.busy.delete(txid) })
  }

  async recover(signal?: AbortSignal): Promise<void> {
    await Promise.all(Object.values(this.queues).map(async current => {
      // Preflight reads can also fill every slot. The independent pass can
      // retire other indexed rows, but never interrupt a preflight or send.
      // If every slot is waiting on the index itself, don't add more reads.
      const inspectOnly = current.recovery.full && current.accepted.size > 0
      const sweep = inspectOnly ? current.cleanup : current.recovery
      await sweep.scan(current.store, intent => this.visit(current, intent, inspectOnly, signal), signal)
    }))
  }

  async drain() {
    await Promise.allSettled(Object.values(this.queues).flatMap(q => [...q.recovery.jobs, ...q.cleanup.jobs]))
  }
}
