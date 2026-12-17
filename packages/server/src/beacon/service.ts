import { traceKeeperSubmit } from './submit-trace.js'
import { operatorUrl } from '../wallet.js'
import { relayDirectWager, type DirectPhase } from 'arkade-coinflip/dist/direct-relay.js'
import { createPoolGameVault } from 'arkade-coinflip/dist/pool-game-vault.js'
import { KeeperFinalizer, type KeeperTiming } from './finalizer.js'
import { readIndexedReceipt, type BeaconReceiptState } from './receipt.js'
import { arkade, type Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { beaconChainHash, verifyBeaconProofRecord, type BeaconProofRecord, type Drand } from './proof.js'
import { assertRecentQuicknetCheck, type AdmissionRecovery } from 'arkade-coinflip/dist/quicknet-check.js'
import { readPoolActivity, readRetiredPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import { isRecoveryOnlyVault, poolKeeperPriorityAt, poolRenewalSchedule, WATCH_REFRESH_MS, type PoolRenewalWatch, type PoolGameDescriptor, type PoolGameSnapshot } from 'arkade-coinflip'
import { canReplayRejectedBatch, isElasticBank, isElasticGame } from 'arkade-coinflip/dist/pool-protocol.js'
import { ElasticControl } from './elastic-control.js'
import { founderRedemption, RetirementError, type RetirementAction } from './retire.js'
import type { OperatorProofGate } from './operator-proof.js'
import { BeaconOrderRetries, beaconOrderContract, executeBeaconStep, refundNextBeaconOrder, recoverCheckedAdmission, recoverIndexedBeaconBatch, recoverRetiredBeaconBatch, settlementDelayed, type BeaconSettlementAttempt, type FlipReceipt } from 'arkade-coinflip/dist/beacon-vault.js'
import { liquidityOrderContract } from 'arkade-coinflip/dist/liquidity-input.js'
import { observeKeeperSubmissions, type RefundQueue } from 'arkade-coinflip/dist/beacon-recovery.js'
import { registerBeaconRenewals, type BeaconExecutorConfig } from 'arkade-coinflip/dist/beacon-executor.js'
import { TABLE_RESPONSE_TIMEOUT_MS, INDEX_RESPONSE_TIMEOUT_MS, PoolReads } from '../pool/reads.js'
import type { PoolAdapter } from '../pool/adapter.js'
import type { SQLitePoolRepository } from '../pool/repository.js'
import type { PoolRenewalGate } from '../pool/renewal.js'
import type { RejectionHistory } from './rejection-history.js'
import type { RejectedBatch, SQLiteBeaconReceipts } from './repository.js'
import { executorRenewalAttempt } from './renewal.js'

export interface BeaconPublicState {
  descriptor: PoolGameDescriptor | null
  snapshot: PoolGameSnapshot | null
  recent: FlipReceipt[]
  status: 'unconfigured' | 'ready' | 'busy' | 'delayed' | 'unavailable' | 'paused'
  admissionPause?: 'unsupported-proof' | 'recovery-only' | 'keeper-delayed'
  drawProof?: BeaconProofRecord
  keeperTimings?: KeeperTiming[]
  renewalWatch?: PoolRenewalWatch
  settlementIssue?: BeaconSettlementAttempt['issue']
  settlementIssueAt?: number
  rejectedBatch?: RejectedBatch
  admissionRejectedAt?: number
  admissionRecovery?: AdmissionRecovery
  rejectedSettlement?: BeaconSettlementAttempt['rejectedSettlement']
  rejectionHistory?: RejectionHistory
  error?: string
}

export type { BeaconReceiptState } from './receipt.js'

export class BeaconService {
  private readonly finalizer?: KeeperFinalizer
  private keeperTimings: KeeperTiming[] = []
  private readonly clients: Partial<Record<'keeper' | RefundQueue | 'guest', Promise<arkade.Arkade>>> = {}
  // A lost getInfo reply still owns its slot. Reserve a retry independently for each worker.
  private readonly connecting = {
    keeper: new PoolReads(8000, 2), guest: new PoolReads(8000, 2),
    wager: new PoolReads(8000, 2), liquidity: new PoolReads(8000, 2),
  }
  private readonly keeperReads = new PoolReads(8000, 12, 8)
  private readonly refundReads = { wager: new PoolReads(8000, 8, 6), liquidity: new PoolReads(8000, 8, 6) }
  private readonly snapshots = new PoolReads(TABLE_RESPONSE_TIMEOUT_MS, 2)
  private readonly batchRecovery = new PoolReads(INDEX_RESPONSE_TIMEOUT_MS, 2)
  private observedDirect?: { control: string; txid: string; round: number }
  private readonly histories = new PoolReads(INDEX_RESPONSE_TIMEOUT_MS, 4)
  private readonly retiredHistories = new PoolReads(INDEX_RESPONSE_TIMEOUT_MS, 2)
  private readonly tickets = new PoolReads(INDEX_RESPONSE_TIMEOUT_MS, 24)
  private timer?: ReturnType<typeof setTimeout>
  private pendingTick?: Promise<boolean>
  private shutdownTask?: Promise<void>
  private closed = false
  private readonly journalWrites = new Set<Promise<void>>()
  private stopped = true
  private priorError?: string
  private nextMaintenance = 0
  private maintenance?: Promise<void>
  private maintenanceReplay?: Promise<void>
  private readonly retries = new BeaconOrderRetries({ waitForRefundMs: 1000, onLateError: error => this.logError(error) })
  private readonly scanningRefunds = new Set<RefundQueue>()
  private supervisor?: AbortController
  private wakeKeeper?: () => void
  private orderWatch?: { id: string; lifetime: AbortController; retryAt?: number }
  private readonly startedAt = Date.now()
  private lastProgressAt = 0
  private drawAtMs?: number
  private verifiedDraw?: { txid: string; record: BeaconProofRecord }
  private admissionHold?: { id: string; held: boolean; dirty: boolean; retryWrite?: boolean; since: number; rejectedAt?: number; recovery?: AdmissionRecovery; failed?: RejectedBatch; retryAt?: number; inspectedHead?: string; drand?: Drand }
  private lastAttempt?: BeaconSettlementAttempt & { observedAt: number }
  private ledger?: { head: string; result: ReturnType<typeof readPoolActivity> }
  private retiredLedger?: { descriptor: string; retryAt: number; result: ReturnType<typeof readRetiredPoolActivity> }
  private registering = false
  private nextRegistration = 0
  private registrationDelay = 5000
  private lastRegisteredAt: number | null = null
  private registeredPolicy?: string
  private registeredCount = 0
  private renewalWatchIds: string[] = []
  private view?: { expires: number; result: Promise<BeaconPublicState> }
  private readonly recovering = new Map<string, Promise<BeaconReceiptState>>()

  constructor(
    private readonly wallet: Wallet,
    private readonly pool: Pick<SQLitePoolRepository, 'bootstrap' | 'activeRenewal'> &
      Partial<Pick<SQLitePoolRepository, 'readScalePolicy' | 'saveScalePolicy'>>,
    private readonly reader: Pick<PoolAdapter, 'read'>,
    private readonly receipts: Pick<SQLiteBeaconReceipts, 'receipt' | 'recent' | 'save'> & Partial<Pick<SQLiteBeaconReceipts, 'keeperFinalizations' | 'proofStore' | 'recordSettlementAttempt' | 'settlementAttempts' | 'rejectionHistory' | 'setAdmissionHeld' | 'rejectedBatch' | 'admissionHold' | 'clearReplayedAdmission' | 'clearReplayedBatch' | 'redemptions' | 'hasPendingFinalizations'>>,
    private readonly maintain: (canStart?: PoolRenewalGate) => Promise<void>,
    private readonly executor?: BeaconExecutorConfig & { fetch?: typeof globalThis.fetch },
    private readonly proofGate?: OperatorProofGate,
  ) {
    if (receipts.keeperFinalizations) this.finalizer = new KeeperFinalizer(
      wallet.arkProvider, wallet.indexerProvider, receipts.keeperFinalizations, error => this.logError(error))
  }

  async descriptor(): Promise<PoolGameDescriptor | undefined> {
    const bootstrap = await this.pool.bootstrap()
    if (bootstrap?.status !== 'ready' || !bootstrap.descriptor_json) return
    const descriptor = JSON.parse(bootstrap.descriptor_json) as PoolGameDescriptor
    return descriptor.beacon?.games === 2 ? descriptor : undefined
  }

  private connect(scope: 'keeper' | RefundQueue | 'guest' = 'keeper'): Promise<arkade.Arkade> {
    // Public history and receipt fan-out cannot exhaust the keeper's recovery reads.
    const provider = this.wallet.indexerProvider
    const reads = scope === 'keeper' || scope === 'guest' ? this.keeperReads : this.refundReads[scope]
    const indexer: NonNullable<arkade.Arkade['indexer']> = scope === 'guest' ? provider : {
      getVtxos: opts => reads.run('coins', () => provider.getVtxos(opts)),
      getVirtualTxs: (ids, opts) => reads.run('transactions', () => provider.getVirtualTxs(ids, opts)),
    }
    const identity = scope === 'keeper' && this.scale && this.lane === undefined ? this.wallet.identity : undefined
    const operator = scope === 'guest' ? this.wallet.arkProvider : this.finalizer?.providerFor(scope, scope === 'keeper' ? timing => {
      if (!this.closed) this.keeperTimings = [timing, ...this.keeperTimings.filter(sample => sample.txid !== timing.txid)].slice(0, 4)
    } : undefined, identity) ?? this.wallet.arkProvider
    this.clients[scope] ??= this.connecting[scope].run(scope, () => arkade.Arkade.connect({
      ...(identity && { identity }),
      arkade: scope === 'keeper' ? observeKeeperSubmissions(operator,
        (send, capture) => traceKeeperSubmit(operatorUrl, send, capture)) : operator,
      indexer, network: this.wallet.network,
    })).catch(error => {
      delete this.clients[scope]
      throw error
    })
    return this.clients[scope]
  }

  state(refresh = false): Promise<BeaconPublicState> {
    if (!refresh && this.view && Date.now() < this.view.expires) return this.view.result
    const view = { expires: Infinity, result: this.snapshots.run('snapshot', () => this.readState()).then(state => {
      view.expires = Date.now() + 300
      return state
    }, error => {
      if (this.view === view) this.view = undefined
      throw error
    }) }
    this.view = view
    return view.result
  }

  // Share only the signature checked by the keeper for this funded output. Never expose a raw storage row.
  private drawProof(txid: string, round: number, drand?: Drand) {
    const draw = this.verifiedDraw
    return draw && draw.txid === txid && draw.record.round === round && draw.record.chainHash === beaconChainHash(drand) ? draw.record : undefined
  }

  private async admissionPause(descriptor: PoolGameDescriptor): Promise<BeaconPublicState['admissionPause']> {
    const id = descriptor.controlAssetId
    if (this.admissionHold?.id !== id) {
      try {
        const saved = await this.receipts.admissionHold?.(id)
        if (saved?.recovery && saved.recovery.drand !== descriptor.beacon.drand) throw new Error('Stored admission proof belongs to a different drand chain')
        if (this.admissionHold?.id !== id) this.admissionHold = {
          id, drand: descriptor.beacon.drand, held: saved?.held ?? false, failed: saved?.failed, recovery: saved?.recovery,
          rejectedAt: saved?.rejectedAt, dirty: false,
          since: saved?.rejectedAt === undefined ? Date.now() : this.startedAt,
        }
      } catch (error) {
        this.logError(error)
        return 'recovery-only'
      }
    }
    if ((this.scale && descriptor.beacon.elasticDirect !== 1) ||
        isRecoveryOnlyVault(descriptor, this.wallet.network?.name)) return 'recovery-only'
    if (this.admissionHold.held) return descriptor.beacon.admissionProof === 1 ? 'unsupported-proof' : 'recovery-only'
    if (!this.stopped && Date.now() - this.lastProgressAt >= 8000) return 'keeper-delayed'
  }

  private rejectProof(descriptor: PoolGameDescriptor, batch?: RejectedBatch) {
    const { controlAssetId: id, beacon: { drand } } = descriptor
    const since = this.proofGate?.reject(id, !!batch, drand) ?? Date.now()
    const prior = this.admissionHold
    const failed = batch && prior?.id === id && prior.failed?.round === batch.round ? prior.failed : batch
    this.view = undefined
    this.admissionHold = { id, held: true, failed, rejectedAt: batch ? undefined : since, dirty: true, since, drand }
    this.persistHold(this.admissionHold)
  }

  private trackWrite(job: Promise<void>) {
    this.journalWrites.add(job)
    const done = () => this.journalWrites.delete(job)
    void job.then(done, done)
  }

  private persistHold(hold: NonNullable<BeaconService['admissionHold']>) {
    const cause = hold.failed ? { ...hold.failed, observedAt: hold.since } : { rejectedAt: hold.rejectedAt ?? hold.since }
    hold.retryWrite = false
    const write = this.receipts.setAdmissionHeld?.(hold.id, true, cause).then(() => { hold.dirty = false }, error => {
      hold.retryWrite = true
      this.logError(error)
    })
    if (write) this.trackWrite(write)
  }

  get checkProvider() { return this.finalizer?.provider ?? this.wallet.arkProvider }

  get checkCutoff() { return this.checkCutoffFor(undefined) }

  checkCutoffFor(drand?: Drand) {
    const hold = this.admissionHold?.drand === drand ? this.admissionHold : undefined
    return Math.max(this.proofGate?.cutoff(drand) ?? 0, hold?.held ? hold.since : 0, hold?.rejectedAt ?? 0)
  }

  async resumeAdmissions(outpoint: string): Promise<boolean> {
    const { descriptor, admissionPause } = await this.state(true)
    const hold = this.admissionHold
    if (descriptor?.beacon.admissionProof !== 1 || admissionPause !== 'unsupported-proof' ||
        !hold?.held || hold.dirty || hold.failed || hold.id !== descriptor.controlAssetId || !this.receipts.setAdmissionHeld) return false
    const drand = descriptor.beacon.drand
    const fundedAt = await assertRecentQuicknetCheck(await this.connect(), outpoint, drand)
    const current = await this.state(true)
    if (current.status !== 'paused' || !current.snapshot?.readyForOperations ||
        current.descriptor?.controlAssetId !== hold.id || current.descriptor.beacon.drand !== drand || await this.pool.activeRenewal() ||
        this.admissionHold !== hold || !Number.isSafeInteger(fundedAt) || fundedAt <= Math.max(hold.since, hold.rejectedAt ?? 0) ||
        (this.proofGate && !this.proofGate.accepts(fundedAt, drand))) return false

    // Keep funding paused during the write. A concurrent rejection must record its own hold.
    hold.dirty = true
    try {
      const recovery = { outpoint, rejectedAt: hold.rejectedAt ?? hold.since, fundedAt, resumedAt: Date.now(), ...(drand && { drand }) }
      if (fundedAt > recovery.resumedAt || recovery.resumedAt - fundedAt > 15 * 60_000) return false
      await this.receipts.setAdmissionHeld(hold.id, false, undefined, recovery)
      if (this.admissionHold !== hold) return false
      if (this.proofGate && !this.proofGate.accepts(fundedAt, drand)) {
        this.rejectProof(descriptor)
        return false
      }
      hold.held = false
      hold.recovery = recovery
      this.view = undefined
      return true
    } finally { hold.dirty = false }
  }

  private admissionEvidence(descriptor: PoolGameDescriptor) {
    const hold = this.admissionHold
    if (!hold || hold.id !== descriptor.controlAssetId) return {}
    if (hold.failed) return { rejectedBatch: hold.failed }
    if (descriptor.beacon.admissionProof !== 1) return {}
    return hold.held ? { admissionRejectedAt: hold.rejectedAt ?? hold.since } : { admissionRecovery: hold.recovery }
  }

  private async readState(): Promise<BeaconPublicState> {
    const descriptor = await this.descriptor()
    if (!descriptor) return { status: 'unconfigured', descriptor: null, snapshot: null, recent: [] }
    const recent = await this.receipts.recent()
    try {
      let snapshot = await this.reader.read(descriptor)
      if (!snapshot) {
        // The spend can reach the index before the replacement control output.
        await new Promise<void>(resolve => setTimeout(resolve, 250))
        snapshot = await this.reader.read(descriptor)
      }
      if (snapshot) {
        const admissionPause = await this.admissionPause(descriptor)
        // A new observation, including an unclassified error, supersedes any saved issue.
        const saved = this.lastAttempt ? undefined : await this.settlementAttempts(snapshot)
        // A stored refusal never replaces the live attempt, changes a hold
        // or follows a renewal onto a different settlement transaction.
        const history = snapshot.phase === 'funded' && snapshot.batch
          ? await this.receipts.rejectionHistory?.({ ...snapshot.outpoint, round: snapshot.batch.round }).catch(() => undefined)
          : undefined
        const attempt = this.lastAttempt
        const latest = attempt ?? saved
        const outcome = latest && snapshot.phase === 'funded' && snapshot.batch?.round === latest.round &&
          snapshot.outpoint.txid === latest.txid && snapshot.outpoint.vout === latest.vout ? latest.outcome : undefined
        const settlementIssue = outcome === 'unsupported-proof' || outcome === 'proof-unavailable' ? outcome : undefined
        const status = snapshot.phase === 'idle' ? admissionPause ? 'paused' : 'ready'
          : settlementIssue === 'unsupported-proof' || (snapshot.batch && settlementDelayed(snapshot.batch.round, undefined, descriptor.beacon.drand)) ? 'delayed' : 'busy'
        const drawProof = snapshot.phase === 'funded' && snapshot.batch && snapshot.outpoint.vout === 0
          ? this.drawProof(snapshot.outpoint.txid, snapshot.batch.round, descriptor.beacon.drand) : undefined
        return { status, descriptor, snapshot, recent, drawProof, settlementIssue, admissionPause,
          keeperTimings: this.keeperTimings.length ? this.keeperTimings : undefined,
          ...this.admissionEvidence(descriptor),
          rejectedSettlement: outcome ? attempt?.rejectedSettlement : undefined,
          ...(history && { rejectionHistory: history }),
          renewalWatch: this.renewalWatch(descriptor, snapshot),
          settlementIssueAt: settlementIssue ? attempt?.observedAt ?? saved?.lastAt : undefined }
      }
    } catch (error) {
      this.logError(error)
    }
    const admissionPause = await this.admissionPause(descriptor)
    return { status: 'unavailable', descriptor, snapshot: null, recent, admissionPause, ...this.admissionEvidence(descriptor),
      keeperTimings: this.keeperTimings.length ? this.keeperTimings : undefined,
      error: 'The current vault state is unavailable' }
  }

  async activity() {
    const { descriptor, snapshot } = await this.state()
    if (!descriptor || !snapshot) throw new Error('Pool snapshot unavailable')
    const head = snapshot.outpoint.txid
    // Either head may advance while the other is unchanged.
    if (descriptor.beacon.elasticDirect === 1) {
      return this.histories.run(head, async () => readPoolActivity(await this.connect('guest'), descriptor, snapshot, { requireCurrent: true }))
    }
    if (this.ledger?.head === head) return this.ledger.result
    const result = this.histories.run(head, async () => readPoolActivity(await this.connect('guest'), descriptor, snapshot))
    this.ledger = { head, result }
    try { return await result } catch (error) {
      if (this.ledger?.result === result) this.ledger = undefined
      throw error
    }
  }

  async retirement() {
    const { descriptor, snapshot } = await this.state()
    if (!descriptor || snapshot) return
    const key = JSON.stringify(descriptor)
    if (this.retiredLedger?.descriptor !== key || Date.now() >= this.retiredLedger.retryAt) {
      const entry = {
        descriptor: key,
        retryAt: Infinity,
        result: this.retiredHistories.run(key, async () =>
          readRetiredPoolActivity(await this.connect('guest'), descriptor),
        ).catch(error => {
          entry.retryAt = Date.now() + 30_000
          throw error
        }),
      }
      this.retiredLedger = entry
    }
    const entry = this.retiredLedger
    const report = await entry.result
    const current = await this.state()
    if (current.snapshot) return
    if (this.retiredLedger !== entry || JSON.stringify(await this.descriptor()) !== key) throw new Error('Pool descriptor changed')
    return report
  }

  async receipt(orderTxid: string): Promise<BeaconReceiptState> {
    const cached = await this.receipts.receipt(orderTxid)
    if (cached) return { status: 'settled', receipt: cached }
    const existing = this.recovering.get(orderTxid)
    if (existing) return existing
    const pending = this.refreshReceipt(orderTxid).finally(() => { this.recovering.delete(orderTxid) })
    this.recovering.set(orderTxid, pending)
    return pending
  }

  private async refreshReceipt(orderTxid: string): Promise<BeaconReceiptState> {
    let result: BeaconReceiptState
    try {
      result = await this.tickets.run(orderTxid, () => this.recoverReceipt(orderTxid))
    } catch (error) {
      const committed = !this.closed && await this.receipts.receipt(orderTxid)
      if (committed) return { status: 'settled', receipt: committed }
      throw error
    }
    if (this.closed) return result
    if (result.status === 'settled') await this.receipts.save([result.receipt])
    // The keeper can commit a payout while the index read is in flight.
    const committed = await this.receipts.receipt(orderTxid)
    return committed ? { status: 'settled', receipt: committed } : result
  }

  private async recoverReceipt(orderTxid: string): Promise<BeaconReceiptState> {
    const descriptor = await this.descriptor()
    if (!descriptor) return { status: 'pending' }
    return readIndexedReceipt(await this.connect('guest'), descriptor, orderTxid, (id, round) => this.drawProof(id, round, descriptor.beacon.drand))
  }

  private async renewalBusy(observer?: AbortSignal): Promise<boolean> {
    if (this.maintenance) return true
    if (Date.now() >= this.nextMaintenance) {
      const pending = this.maintain(this.executor || observer ? async head => {
        if (observer?.aborted) return false
        const allowed = await this.canStartLocalRenewal(head)
        return allowed && !observer?.aborted
      } : undefined).finally(() => {
        // Even a scan longer than the interval must leave time for a normal keeper turn.
        this.nextMaintenance = Date.now() + 5000
        this.maintenance = undefined
      })
      this.maintenance = pending
      let timer: ReturnType<typeof setTimeout> | undefined
      let background = false
      try {
        await Promise.race([pending, new Promise<void>(resolve => {
          timer = setTimeout(() => { background = true; resolve() }, 1000)
        })])
      } finally {
        clearTimeout(timer)
        if (background) void pending.catch(error => this.logError(error))
      }
      if (background) return true
    }
    return !!await this.pool.activeRenewal()
  }

  private async duringMaintenance(descriptor: PoolGameDescriptor) {
    // Renewal reserves the vault for spending. Indexed payouts and independent refunds can still progress.
    if (!this.maintenanceReplay) {
      this.maintenanceReplay = this.recoverRejectedBatch(descriptor, 'inspect')
        .catch(error => this.logError(error)).finally(() => { this.maintenanceReplay = undefined })
      this.trackWrite(this.maintenanceReplay)
    }
    // A slow history read must not consume the next settlement turn. Manual ticks await both jobs.
    if (!this.stopped) return false
    const replay = this.maintenanceReplay
    try {
      const result = await refundNextBeaconOrder(await this.connect(), descriptor, this.retries)
      return result.action === 'refunded'
    } finally { await replay }
  }

  private async recoverAdmission(descriptor: PoolGameDescriptor, snapshot: PoolGameSnapshot) {
    const hold = this.admissionHold
    const rejectedAt = hold?.rejectedAt
    const head = snapshot.outpoint.txid
    if (!hold?.held || !rejectedAt || hold.failed || hold.dirty || hold.id !== descriptor.controlAssetId ||
        descriptor.beacon.admissionProof !== 1 || !this.receipts.clearReplayedAdmission ||
        (hold.inspectedHead === head && (hold.retryAt ?? 0) > Date.now())) return
    hold.inspectedHead = head
    hold.retryAt = Date.now() + 5000
    const recovered = await this.batchRecovery.run(head + ':' + rejectedAt, async () =>
      recoverCheckedAdmission(await this.connect(), descriptor, snapshot, rejectedAt))
    if (this.closed || this.admissionHold !== hold || !hold.held || hold.dirty) return
    if (!recovered?.length) {
      // Index timestamps and checkpoints can arrive after the idle head.
      hold.retryAt = Date.now() + 60_000
      return
    }
    await this.receipts.save(recovered)
    if (this.closed || this.admissionHold !== hold || !hold.held || hold.dirty) return
    hold.dirty = true
    try {
      if (await this.receipts.clearReplayedAdmission(hold.id, rejectedAt) && this.admissionHold === hold) {
        this.admissionHold = { id: hold.id, held: false, dirty: false, since: Date.now(), drand: descriptor.beacon.drand }
        this.view = undefined
      }
    } finally { hold.dirty = false }
  }

  private async recoverRejectedBatch(descriptor: PoolGameDescriptor, view: PoolGameSnapshot | 'inspect' | undefined) {
    const hold = this.admissionHold
    if (!hold?.failed || hold.dirty || hold.id !== descriptor.controlAssetId ||
        !this.receipts.clearReplayedBatch || (hold.retryAt ?? 0) > Date.now()) return
    hold.retryAt = Date.now() + 5000
    const failed = hold.failed
    const recovered = await this.batchRecovery.run(failed.txid, async () => {
      const snapshot = view === 'inspect' ? await this.reader.read(descriptor) : view
      const client = await this.connect()
      return snapshot ? recoverIndexedBeaconBatch(client, descriptor, snapshot, failed)
        : recoverRetiredBeaconBatch(client, descriptor, failed)
    })
    if (this.closed || !recovered?.length || this.admissionHold !== hold) return
    await this.receipts.save(recovered)
    if (this.closed || this.admissionHold !== hold) return
    const recoveryOnly = descriptor.beacon.admissionProof !== 1
    const cleared = await this.receipts.clearReplayedBatch(hold.id, failed, recoveryOnly)
    if (this.admissionHold !== hold) return
    if (!cleared) {
      // A newer batch may have replaced this rejection while the index was being read.
      const current = await this.receipts.rejectedBatch?.(hold.id)
      if (current && this.admissionHold === hold) {
        this.admissionHold = { ...hold, failed: current, retryAt: undefined }
        this.view = undefined
      }
      return
    }
    this.admissionHold = { id: hold.id, held: recoveryOnly, dirty: false, since: Date.now(), drand: descriptor.beacon.drand }
    this.proofGate?.recovered(hold.id, descriptor.beacon.drand)
    this.view = undefined
  }

  tick(): Promise<boolean> {
    if (this.pendingTick || this.retries.spends.draining) return Promise.resolve(false)
    return this.pendingTick = this.runTick()
  }

  private readonly directWork = new Set<Promise<string>>()
  private directHead?: { txid: string; until: number }
  private scale?: ElasticControl
  private lane?: number

  async retireFounder(games: BeaconService[], action?: RetirementAction, archive?: (id: string, txid: string) => Promise<void>) {
    const bank = await this.descriptor()
    if (!bank || !this.receipts.redemptions || games.length !== 4 || !this.scale) throw new RetirementError('No active Elastic bank.')
    const control = await this.scale.ready()
    const lanes = [this, ...games]
    const checkIdle = async () => {
      const desired = await this.pool.readScalePolicy?.()
      if (control.status().auto || control.targets().some(Boolean) || desired?.length !== 4 || desired.some(Boolean)) {
        throw new RetirementError('Close all four vaults manually before retiring.')
      }
      await Promise.all(lanes.map(async lane => {
        if (lane.closed || lane.stopped || lane.directWork.size || lane.directHead || lane.journalWrites.size ||
            await lane.pool.activeRenewal() || !lane.receipts.hasPendingFinalizations || await lane.receipts.hasPendingFinalizations()) {
          throw new RetirementError('Wait for game, transfer or renewal reservations to clear.')
        }
      }))
      if (JSON.stringify(await this.descriptor()) !== JSON.stringify(bank)) throw new RetirementError('The bank changed during review.')
    }
    const result = await founderRedemption(this.wallet, await this.connect('guest'), bank, this.receipts.redemptions,
      checkIdle, action, archive)
    if (result.status === 'archived') {
      control.drain(false)
      control.report('Pool archived. All game vaults remain closed.')
      for (const lane of lanes) lane.resetArchived()
    } else if (result.status === 'pending') this.wakeKeeper?.()
    return result
  }

  private registrationEpoch = 0
  private resetArchived() {
    this.registrationEpoch++
    this.nextRegistration = this.registeredCount = this.nextMaintenance = 0
    this.lastRegisteredAt = null
    this.renewalWatchIds = []
    this.registrationDelay = 5000
    this.registeredPolicy = this.admissionHold = this.ledger = this.retiredLedger = this.view = undefined
    this.observedDirect = this.lastAttempt = this.verifiedDraw = this.drawAtMs = undefined
    this.keeperTimings = []
    this.watchOrders()
    this.wakeKeeper?.()
  }

  attachGames(games: BeaconService[]) {
    if (games.length !== 4) throw new Error('Expected four Elastic game vaults')
    const control = this.scale ??= new ElasticControl(
      () => this.pool.readScalePolicy!(), policy => this.pool.saveScalePolicy!(policy),
      index => {
        this.view = undefined
        this.wakeKeeper?.()
        if (index !== undefined) {
          games[index].view = undefined
          games[index].wakeKeeper?.()
        }
      })
    games.forEach((game, i) => { game.scale = control; game.lane = i })
    return control
  }

  private canPlay() {
    return !this.scale || (this.lane !== undefined && this.scale.allows(this.lane))
  }

  async canRouteDirect(head: string): Promise<boolean> {
    return this.canPlay() && !this.stopped && !this.closed && this.directWork.size < 8 &&
      !(this.directHead?.txid === head && this.directHead.until > Date.now()) &&
      !await this.pool.activeRenewal()
  }

  async directAdmission(request: unknown, sending: () => void, finishPhase?: (phase: DirectPhase | 'prepare') => void): Promise<string> {
    const descriptor = await this.descriptor()
    if (!descriptor?.beacon.directAdmission || !this.canPlay() || isElasticBank(descriptor) || this.stopped || this.closed || this.directWork.size >= 8 ||
        await this.admissionPause(descriptor) || await this.pool.activeRenewal()) throw new Error('Pool unavailable')
    const client = await this.connect('guest')
    if (this.directWork.size >= 8 || this.stopped) throw new Error('Pool busy')
    let head: BeaconService['directHead']
    finishPhase?.('prepare')
    const work = relayDirectWager(this.wallet, client, descriptor, request, () => {
      // Only a fully validated, signed spend competes for the head. No wait
      // for a player, and no global lock on settlement, renewals or LP exits.
      const { headTxid } = request as { headTxid: string }
      if (!this.canPlay() || this.stopped || this.admissionHold?.held ||
          (this.directHead?.txid === headTxid && Date.now() < this.directHead.until)) {
        throw new Error('Pool already advancing')
      }
      this.directHead = head = { txid: headTxid, until: Date.now() + 12_000 }
      sending()
    }, finishPhase)
    this.directWork.add(work)
    try {
      const txid = await work
      this.scale?.used()
      return txid
    }
    finally {
      this.directWork.delete(work)
      if (head) {
        if (head === this.directHead) this.directHead = undefined
        this.view = undefined
        this.wakeKeeper?.()
      }
    }
  }

  private watchOrders(descriptor?: PoolGameDescriptor) {
    const indexer = this.wallet.indexerProvider
    const wake = this.wakeKeeper
    const id = descriptor?.bootstrapTxid
    const current = this.orderWatch
    if (current && current.id === id && (current.retryAt ?? Infinity) > Date.now()) return
    current?.lifetime.abort()
    this.orderWatch = undefined
    if (!wake || !descriptor || !id || !indexer?.subscribeForScripts || !indexer.getSubscription) return

    const watch: NonNullable<BeaconService['orderWatch']> = { id, lifetime: new AbortController() }
    this.orderWatch = watch
    const { signal } = watch.lifetime
    void (async () => {
      let subscriptionId: string | undefined
      try {
        const client = await this.connect()
        if (signal.aborted) return
        const scripts = descriptor.beacon.elasticDirect === 1 ? [] : [hex.encode(beaconOrderContract(client, descriptor).pkScript)]
        if (descriptor.beacon.directAdmission === 1) scripts.push(hex.encode(createPoolGameVault(client, descriptor).pkScript))
        if (descriptor.beacon.atomicLiquidity === 1 && !isElasticGame(descriptor)) {
          scripts.push(hex.encode(liquidityOrderContract(client, descriptor).pkScript))
        }
        subscriptionId = await indexer.subscribeForScripts(scripts, undefined, AbortSignal.any([signal, AbortSignal.timeout(INDEX_RESPONSE_TIMEOUT_MS)]))
        if (signal.aborted) return
        for await (const event of indexer.getSubscription(subscriptionId, signal)) {
          // Notifications only advance a poll. A fresh index read validates every candidate.
          if (!signal.aborted && event.newVtxos.some(coin => scripts.includes(coin.script))) wake()
        }
      } catch {
        // Polls remain authoritative even when the stream or subscription endpoint is unavailable.
      } finally {
        watch.retryAt = Date.now() + 10_000
        if (subscriptionId) void indexer.unsubscribeForScripts?.(subscriptionId).catch(() => {})
      }
    })()
  }

  // A browser or another keeper can settle first. Only replay a previously
  // observed game batch after its successor appears. Same-round renewals
  // are still in play. This read never changes a rejection or delays a tick.
  private observeDirect(descriptor: PoolGameDescriptor, head: PoolGameSnapshot) {
    const control = descriptor.controlAssetId
    const prior = this.observedDirect?.control === control ? this.observedDirect : undefined
    if (prior && head.phase === 'funded' && head.batch?.round === prior.round) return
    this.observedDirect = head.phase === 'funded' && head.batch
      ? { control, txid: head.outpoint.txid, round: head.batch.round } : undefined
    if (!prior || !canReplayRejectedBatch(head, prior, descriptor)) return
    // An atomic admission is itself the order. Reuse bounded, coalesced receipt
    // verification rather than walking both vault histories on a busy pool.
    this.trackWrite(this.receipt(prior.txid).then(result => {
      if (result.status === 'settled') this.view = undefined
    }).catch(error => this.logError(error)))
  }

  private async runTick(): Promise<boolean> {
    this.drawAtMs = undefined
    try {
      const descriptor = await this.descriptor()
      if (this.retries.spends.draining) return false
      this.watchOrders(descriptor)
      // An empty lane completes healthy polls while the operator funds a vault.
      // Avoid showing a keeper outage on the first read after activation.
      if (!descriptor) {
        this.lastProgressAt = Date.now()
        return false
      }
      const pause = await this.admissionPause(descriptor)
      if (this.retries.spends.draining) return false
      if (this.admissionHold?.retryWrite && this.admissionHold.id === descriptor.controlAssetId) this.persistHold(this.admissionHold)
      let busy
      try { busy = await this.renewalBusy() }
      catch (error) {
        if (this.retries.spends.draining) throw error
        if (this.executor) this.registerRenewals(descriptor, this.executor)
        await this.duringMaintenance(descriptor).catch(refundError => this.logError(refundError))
        throw error
      }
      if (this.retries.spends.draining) return false
      if (this.executor) this.registerRenewals(descriptor, this.executor)
      if (busy) return await this.duringMaintenance(descriptor)
      const failed = this.admissionHold?.id === descriptor.controlAssetId && this.admissionHold.failed
      const observe = descriptor.beacon.elasticDirect === 1 && !failed && pause !== 'unsupported-proof'
      if (!observe) this.observedDirect = undefined
      let replay: Promise<void> | undefined
      const reconcile = (snapshot?: PoolGameSnapshot) => {
        if (replay || this.maintenanceReplay) return
        // The next order scan can fail independently of an already indexed payout.
        if (failed) replay = this.recoverRejectedBatch(descriptor, snapshot)
        else if (snapshot) replay = this.recoverAdmission(descriptor, snapshot)
        else return
        void replay.catch(error => this.logError(error))
      }
      const client = await this.connect()
      if (this.retries.spends.draining) return false
      const result = await executeBeaconStep(client, descriptor, {
        elasticKeeper: isElasticBank(descriptor) ? await this.scale?.ready() : undefined,
        ...(descriptor.beacon.fastSettlement === 1 && {
          settlementWallet: this.wallet,
          onFastSettlement: (txid: string, submitMs: number) => {
            const timing: KeeperTiming = { txid, submitMs, betweenMs: 0, finalizeMs: 0, totalMs: submitMs, oneShot: true }
            if (!this.closed) this.keeperTimings = [timing, ...this.keeperTimings.filter(sample => sample.txid !== txid)].slice(0, 4)
          },
        }),
        // Manual ticks have no background refund loop.
        refundOrders: this.stopped,
        recoveryOnly: pause === 'recovery-only' || !!failed,
        onMissingHead: failed ? reconcile : undefined,
        onIdle: failed || pause === 'unsupported-proof' ? reconcile :
          observe ? snapshot => this.observeDirect(descriptor, snapshot) : undefined,
        onFunded: failed ? snapshot => {
          if (canReplayRejectedBatch(snapshot, failed, descriptor)) reconcile(snapshot)
        } : observe ? snapshot => this.observeDirect(descriptor, snapshot) : undefined,
        retries: this.retries,
        onAdmissionProof: outcome => {
          if (!this.closed && outcome === 'rejected' && descriptor.beacon.admissionProof === 1) {
            this.rejectProof(descriptor)
          }
        },
        proofStore: this.receipts.proofStore,
        onDrawProof: ({ txid, vout, round, signature }) => {
          if (vout !== 0 || this.drawProof(txid, round, descriptor.beacon.drand)) return
          this.verifiedDraw = { txid, record: { version: 1, chainHash: beaconChainHash(descriptor.beacon.drand), round, signature } }
          this.view = undefined
        },
        onSettlement: attempt => {
          if (this.closed) return
          const observedAt = Math.floor(Date.now() / 1000)
          this.lastAttempt = { ...attempt, observedAt }
          if (attempt.outcome === 'unsupported-proof') {
            this.rejectProof(descriptor, { txid: attempt.txid, round: attempt.round })
          }
          this.view = undefined
          const write = this.receipts.recordSettlementAttempt?.(attempt, observedAt)
          if (write) this.trackWrite(write)
        },
      }).then(async step => {
        if (!this.closed && step.receipts?.length) {
          await this.receipts.save(step.receipts)
          this.observedDirect = undefined
        }
        return step
      }).finally(() => replay)
      this.lastProgressAt = Date.now()
      this.drawAtMs = result.drawAtMs
      if (result.action !== 'waiting' || pause === 'keeper-delayed') this.view = undefined
      this.priorError = undefined
      return result.action !== 'waiting'
    } finally {
      this.pendingTick = undefined
    }
  }

  private async canStartLocalRenewal(head: PoolGameSnapshot): Promise<boolean> {
    if (!this.executor) return true
    const schedule = poolRenewalSchedule(head)
    if (schedule.kind !== 'time' || Date.now() < schedule.fallbackAt) return false
    // Give unresolved watches one more handoff window. After that, the supervisor must
    // recheck the indexed outpoint before claiming it, even when Executor is offline.
    if (Date.now() >= poolKeeperPriorityAt(schedule)) return true
    if (this.registering || !this.renewalWatchIds.length) return false
    return await executorRenewalAttempt(this.executor, this.renewalWatchIds, head.outpoint) === 'clear'
  }

  async settlementAttempts(snapshot: PoolGameSnapshot | null) {
    if (snapshot?.phase !== 'funded' || !snapshot.batch) return
    try {
      const row = await this.receipts.settlementAttempts?.({ ...snapshot.outpoint, round: snapshot.batch.round })
      const last = this.lastAttempt
      if (row && (!last || (last.txid === row.txid && last.vout === row.vout && last.round === row.round &&
        last.outcome === row.outcome && last.observedAt <= row.lastAt))) return row
    } catch { /* Diagnostics are optional even when the vault is available. */ }
  }

  // A verified, persisted signature is useful after a restart. It says nothing about payment.
  async proofRecovery(snapshot: PoolGameSnapshot | null, drand?: Drand) {
    if (snapshot?.phase !== 'funded' || !snapshot.batch) return
    const { round } = snapshot.batch
    const store = this.receipts.proofStore
    if (!store) return 'unavailable'
    try {
      const record = await store.load(round)
      if (record === undefined) return 'missing'
      return verifyBeaconProofRecord(round, record, drand) ? 'saved' : 'invalid'
    } catch { return 'unavailable' }
  }

  private renewalWatch(descriptor: PoolGameDescriptor, snapshot: PoolGameSnapshot): PoolRenewalWatch {
    const { txid, vout } = snapshot.outpoint
    const scope = { version: 1 as const, txid, vout, phase: snapshot.phase }
    if (!this.executor) return { ...scope, status: 'keeper-only' }
    const checkedAt = this.registeredPolicy === JSON.stringify(descriptor) ? this.lastRegisteredAt : null
    if (!this.registeredCount && !this.registering && this.nextRegistration) {
      return { ...scope, status: 'retrying', checkedAt: checkedAt ?? undefined }
    }
    if (!checkedAt) return { ...scope, status: 'checking' }
    const age = Date.now() - checkedAt
    return { ...scope, status: age >= 0 && age < WATCH_REFRESH_MS ? 'registered' : 'stale', checkedAt }
  }

  executorStatus() {
    const status = !this.executor ? 'disabled' : this.registering ? 'registering' :
      !this.nextRegistration ? 'waiting' : this.registeredCount ? 'registered' : 'retrying'
    return {
      status,
      watchCount: status === 'registered' ? this.registeredCount : 0,
      lastRegisteredAt: this.lastRegisteredAt,
      nextAttemptAt: this.registering ? null : this.nextRegistration || null,
    }
  }

  private registerRenewals(descriptor: PoolGameDescriptor, executor: BeaconExecutorConfig): void {
    if (this.registering || Date.now() < this.nextRegistration) return
    this.registering = true
    const epoch = this.registrationEpoch
    void this.connect().then(client => registerBeaconRenewals(client, descriptor, executor)).then(registrations => {
      if (epoch !== this.registrationEpoch) return
      this.renewalWatchIds = [registrations.idle.id, registrations.funded.id,
        ...(registrations.carried ? [registrations.carried.id] : [])]
      if (!this.nextRegistration || this.registrationDelay > 5000) {
        console.log('[beacon] Executor watches active:', Object.values(registrations).map(({ id }) => id).join(', '))
      }
      this.registrationDelay = 5000
      this.registeredCount = Object.keys(registrations).length
      this.lastRegisteredAt = Date.now()
      this.registeredPolicy = JSON.stringify(descriptor)
      this.nextRegistration = this.lastRegisteredAt + WATCH_REFRESH_MS
    }).catch(error => {
      if (epoch !== this.registrationEpoch) return
      this.logError(error)
      // Keep the last known IDs for the fallback intent check while registration retries.
      this.registeredCount = 0
      this.nextRegistration = Date.now() + this.registrationDelay
      this.registrationDelay = Math.min(this.registrationDelay * 2, 60_000)
    }).finally(() => { this.registering = false; this.view = undefined })
  }

  // Renewal and expired inputs must get time even when every vault turn completes
  // before the next timer fires. A slow refund scan must not delay a due draw.
  private supervise(signal: AbortSignal): void {
    const reconcile = () => { void this.finalizer?.recover(signal).catch(() =>
      this.logError(new Error('Cannot read keeper finalizations'))) }
    reconcile()
    const renewal = setInterval(async () => {
      reconcile()
      if (signal.aborted) return
      try {
        const descriptor = await this.descriptor()
        if (!descriptor || signal.aborted) return
        if (this.executor) this.registerRenewals(descriptor, this.executor)
        if (!this.maintenance && Date.now() >= this.nextMaintenance) {
          await this.renewalBusy(signal)
        }
      } catch (error) {
        if (!signal.aborted) this.logError(error)
      }
    }, 2000)
    renewal.unref()

    const timers = new Map<RefundQueue, ReturnType<typeof setTimeout>>()
    const schedule = (queue: RefundQueue, delay: number) => {
      if (signal.aborted) return
      const timer = setTimeout(() => { void scan(queue) }, delay)
      timers.set(queue, timer)
      timer.unref()
    }
    const scan = async (queue: RefundQueue) => {
      if (signal.aborted) return
      // An earlier generation can still own the scan for this queue.
      if (this.scanningRefunds.has(queue)) return schedule(queue, 2000)
      this.scanningRefunds.add(queue)
      let next = 2000
      try {
        const descriptor = await this.descriptor()
        if (!descriptor || signal.aborted) return
        if (queue === 'liquidity' ? descriptor.beacon.atomicLiquidity !== 1 || isElasticGame(descriptor)
          : descriptor.beacon.elasticDirect === 1) return
        const client = await this.connect(queue)
        if (signal.aborted) return
        const result = await refundNextBeaconOrder(client, descriptor, this.retries, signal, queue)
        if (result.action === 'refunded') next = 100
      } catch (error) {
        if (!signal.aborted) this.logError(error)
      } finally {
        this.scanningRefunds.delete(queue)
        schedule(queue, next)
      }
    }
    // Elastic admits wagers atomically. Only the treasury has refundable LP requests.
    if (!this.scale) schedule('wager', 2000)
    if (this.lane === undefined) schedule('liquidity', 2000)
    signal.addEventListener('abort', () => {
      clearInterval(renewal)
      for (const timer of timers.values()) clearTimeout(timer)
    }, { once: true })
  }

  start(): void {
    if (!this.stopped || this.retries.spends.draining) return
    this.stopped = false
    this.retries.spends.setPaused(false)
    if (!this.pendingTick) this.lastProgressAt = Date.now()
    const lifetime = new AbortController()
    this.supervisor = lifetime
    this.supervise(lifetime.signal)
    let running = false
    let wakeRequested = false
    let nextPoll = 0
    let backoffUntil = 0
    const schedule = (delay: number) => {
      if (lifetime.signal.aborted) return
      clearTimeout(this.timer)
      nextPoll = Date.now() + delay
      this.timer = setTimeout(() => { void scan() }, delay)
      this.timer.unref()
    }
    const scan = async () => {
      running = true
      wakeRequested = false
      let delay = 1000
      const deferrals = this.retries.deferrals
      // A restart while a submit is unresolved resumes its observer, not a second spend.
      const current = this.pendingTick ?? this.tick()
      try {
        if (await current) delay = 100
        else if (this.drawAtMs !== undefined) delay = Math.min(delay, Math.max(20, this.drawAtMs - Date.now()))
      } catch (error) {
        delay = this.retries.deferrals !== deferrals ? 250 : 3000
        backoffUntil = Date.now() + delay
        this.logError(error)
      }
      running = false
      if (wakeRequested && Date.now() >= backoffUntil) delay = Math.min(delay, 100)
      schedule(delay)
    }
    this.wakeKeeper = () => {
      if (lifetime.signal.aborted) return
      if (running) wakeRequested = true
      else if (Date.now() >= backoffUntil && nextPoll > Date.now() + 100) schedule(100)
    }
    void scan()
  }

  private stopScheduling() {
    this.stopped = true
    this.wakeKeeper = undefined
    this.orderWatch?.lifetime.abort()
    this.orderWatch = undefined
    this.supervisor?.abort()
    if (this.timer) clearTimeout(this.timer)
  }

  stop(): void {
    this.stopScheduling()
    this.retries.spends.setPaused(true)
  }

  shutdown(): Promise<void> {
    this.stopScheduling()
    return this.shutdownTask ??= this.finishShutdown()
  }

  private async finishShutdown() {
    const submitted = this.retries.spends.drain()
    const finish = async () => {
      await Promise.allSettled([submitted, this.finalizer?.drain(), this.pendingTick, this.maintenance, ...this.recovering.values(), ...this.directWork])
      await Promise.allSettled(this.journalWrites)
      if (!this.closed && this.admissionHold?.retryWrite) {
        this.persistHold(this.admissionHold)
        await Promise.allSettled(this.journalWrites)
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([finish(), new Promise<void>(resolve => {
        timer = setTimeout(() => {
          this.logError(new Error('Keeper shutdown deadline reached. Reconcile pending work on restart.'))
          resolve()
        }, 5000)
      })])
    } finally {
      clearTimeout(timer)
      this.closed = true
      this.retries.spends.setPaused(true)
    }
  }

  private logError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    if (this.priorError !== message) console.error('[beacon]', message)
    this.priorError = message
  }
}
