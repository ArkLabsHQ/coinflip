import { randomUUID } from 'node:crypto'
import { PoolReads } from './reads.js'
import { Transaction } from '@arkade-os/sdk'
import { base64 } from '@scure/base'
import type { PoolGameDescriptor, PoolGameSnapshot } from 'arkade-coinflip'
import type { PoolRenewalJournal } from 'arkade-coinflip/dist/pool-game-vault.js'
import type { PoolAdapter, PoolInputReservation } from './adapter.js'
import type { PoolOperationRow, SQLitePoolRepository } from './repository.js'

export type PoolRenewalGate = (head: PoolGameSnapshot) => Promise<boolean>

export class PoolRenewalSupervisor {
  private running = false
  private stopping = false
  private readonly headReads = new PoolReads(8000, 2)
  private readonly sponsorReads = new PoolReads(8000, 2)
  private discovery?: AbortController
  private readonly sponsorHolds = new Map<string, PoolInputReservation>()
  constructor(private readonly repo: SQLitePoolRepository, private readonly adapter: PoolAdapter) {}

  async restore(): Promise<void> {
    await this.repo.restoreInterruptedFinalizations()
    for (const row of await this.repo.activeRenewals()) {
      if (!row.renewal_journal_json) await this.repo.rejectUnpreparedRenewal(row.operation_id)
      else this.adapter.restoreRenewalHolds(JSON.parse(row.renewal_journal_json) as PoolRenewalJournal)
    }
  }

  stop() {
    this.stopping = true
    this.discovery?.abort()
  }

  private async findSponsor(asset: string) {
    const read = this.discovery = new AbortController()
    try {
      return await this.sponsorReads.run(asset, () => this.adapter.findRenewalSponsor(read.signal))
    } finally {
      read.abort()
      this.discovery = undefined
    }
  }

  async tick(canStart?: PoolRenewalGate): Promise<void> {
    if (this.stopping || this.running) return
    this.running = true
    let claimed: PoolOperationRow | undefined
    try {
      const bootstrap = await this.repo.bootstrap()
      if (bootstrap?.status !== 'ready' || !bootstrap.descriptor_json) return
      const descriptor = JSON.parse(bootstrap.descriptor_json) as PoolGameDescriptor
      claimed = await this.repo.activeRenewal()
      if (!claimed) {
        const head = await this.headReads.run(descriptor.controlAssetId, () => this.adapter.read(descriptor))
        const lead = head ? head.requiredLifetimeSeconds + 600 : Infinity
        if (!head || head.expiresAtHeight !== null || head.expiresAt === null || !Number.isFinite(lead) ||
            head.expiresAt > Date.now() + lead * 1000) return
        if (canStart) {
          if (!await canStart(head)) return
          // The Executor or a settling keeper may have spent the vault during the handoff.
          const current = await this.headReads.run(descriptor.controlAssetId, () => this.adapter.read(descriptor))
          if (!current || current.outpoint.txid !== head.outpoint.txid || current.outpoint.vout !== head.outpoint.vout ||
              current.expiresAt !== head.expiresAt || current.expiresAtHeight !== null) return
        }
        if (this.stopping) return
        const operationId = `renew:${randomUUID()}`
        if (!await this.repo.claimRenewal(operationId, head.outpoint)) return
        claimed = (await this.repo.operation(operationId))!
      }
      if (this.stopping) return
      const operationId = claimed.operation_id
      const sponsor = !claimed.renewal_journal_json ? await this.findSponsor(descriptor.controlAssetId) : undefined
      if (this.stopping) return
      if (!claimed.renewal_journal_json) {
        const owner = await this.repo.activeRenewal()
        if (this.stopping || owner?.operation_id !== operationId || owner.renewal_journal_json) return
      }
      // Only a timely read for the same unprepared claim may acquire a wallet hold.
      const reservation = sponsor && this.adapter.reserveRenewalSponsor(sponsor)
      if (reservation) this.sponsorHolds.set(operationId, reservation)
      const receipt = await this.adapter.renew(descriptor, {
        load: async () => {
          const saved = (await this.repo.operation(operationId))?.renewal_journal_json
          return saved ? JSON.parse(saved) as PoolRenewalJournal : undefined
        },
        save: async journal => {
          if (this.stopping && journal.registrationAttempted && !journal.intentId) throw new Error('Pool is stopping before renewal registration')
          const proof = Transaction.fromPSBT(base64.decode(journal.proof))
          await this.repo.saveRenewalJournal(operationId, journal, proof.id)
          await this.repo.updateOperation(operationId, 'pending')
        },
        abandon: async journal => {
          if (!await this.repo.abandonMaintenance(operationId, 'Pool renewal intent lapsed before finalization', journal)) {
            throw new Error('Pool renewal changed before abandonment. Retain its inputs for reconciliation.')
          }
        },
        loadSession: async () => {
          const saved = (await this.repo.operation(operationId))?.renewal_session_json
          return saved ? JSON.parse(saved) : undefined
        },
        saveSession: (session, expectedRevision) => this.repo.saveRenewalSession(operationId, session, expectedRevision),
        loadReplay: async () => {
          const saved = (await this.repo.operation(operationId))?.renewal_replay_json
          return saved ? JSON.parse(saved) : undefined
        },
        saveReplay: (replay, expectedRevision) => this.repo.saveRenewalReplay(operationId, replay, expectedRevision),
      }, sponsor, AbortSignal.timeout(120_000), reservation)
      const stored = (await this.repo.operation(operationId))!
      if (!stored.renewal_journal_json || receipt.proofTxid !== stored.ark_txid ||
          !receipt.nextHead || receipt.nextHead.txid === stored.head_txid && receipt.nextHead.vout === stored.head_vout) {
        throw new Error('Pool renewal receipt does not match the saved batch proof')
      }
      if (!await this.repo.finishRenewal(operationId, receipt)) throw new Error('Pool renewal lost its completion permission')
      this.sponsorHolds.get(operationId)?.release(); this.sponsorHolds.delete(operationId)
    } catch (error) {
      if (claimed) {
        const current = await this.repo.operation(claimed.operation_id)
        if (current && ['confirmed', 'rejected', 'conflict'].includes(current.status)) {
          this.sponsorHolds.get(claimed.operation_id)?.release(); this.sponsorHolds.delete(claimed.operation_id)
        } else if (current?.renewal_journal_json) await this.repo.updateOperation(claimed.operation_id, 'unknown',
          error instanceof Error ? error.message : 'Pool renewal needs recovery')
        else if (await this.repo.rejectUnpreparedRenewal(claimed.operation_id)) {
          this.sponsorHolds.get(claimed.operation_id)?.release(); this.sponsorHolds.delete(claimed.operation_id)
        }
      }
      throw error
    } finally { this.running = false }
  }
}
