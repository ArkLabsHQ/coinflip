import { validateBeaconVaultPolicy, type PoolBootstrapRequest } from 'arkade-coinflip'
import type { PoolBootstrapJournal } from 'arkade-coinflip/dist/pool-game-vault.js'
import type { OperatorProofGate } from '../beacon/operator-proof.js'
import type { PoolAdapter } from './adapter.js'
import type { SQLitePoolRepository } from './repository.js'
import { PoolRenewalSupervisor, type PoolRenewalGate } from './renewal.js'

export class PoolError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

function text(error: unknown): string { return error instanceof Error ? error.message : 'Vault operation failed' }

function normalize(request: PoolBootstrapRequest): PoolBootstrapRequest {
  if (!request || typeof request.name !== 'string' || !request.name.trim() || request.name.length > 80) {
    throw new PoolError('Vault name must contain 1 to 80 characters')
  }
  const sats = request.initialNavSats
  if (typeof sats !== 'string' || !/^\d{3,7}$/.test(sats) || sats.startsWith('0') || +sats < 330 || +sats > 1_000_000) {
    throw new PoolError('Initial vault equity must be between 330 and 1,000,000 sats')
  }
  const { operatorFeeBps = 0, minHouseEdgeBps = 100, maxStakeBps = 2000 } = request
  if (operatorFeeBps !== 0 || minHouseEdgeBps !== 100 || maxStakeBps !== 2000) {
    throw new PoolError('Arcade requires zero operator fees, a 1% house edge, and a 20% exposure limit')
  }
  if (request.beacon?.games !== 2) throw new PoolError('Arcade vault fee policy is required')
  if (request.beacon.elasticDirect === 1 && +sats < 12500) {
    throw new PoolError('Four Elastic game vaults require at least 12,500 sats of initial equity')
  }
  try {
    return { name: request.name.trim(), initialNavSats: sats, operatorFeeBps, minHouseEdgeBps, maxStakeBps,
      beacon: validateBeaconVaultPolicy(request.beacon) }
  } catch (error) {
    throw new PoolError(text(error))
  }
}

export class PoolService {
  private setup?: Promise<void>
  private readonly renewal: PoolRenewalSupervisor

  constructor(private readonly repo: SQLitePoolRepository, private readonly adapter: PoolAdapter, private readonly proofGate?: OperatorProofGate) {
    this.renewal = new PoolRenewalSupervisor(repo, adapter)
  }

  async restoreStartupHolds(): Promise<void> {
    await this.renewal.restore()
    const saved = (await this.repo.bootstrap())?.journal_json
    if (saved) this.adapter.restoreBootstrapHolds(JSON.parse(saved) as PoolBootstrapJournal)
    else await this.repo.cancelUnpreparedBootstrap()
  }

  async bootstrapReview() {
    const saved = await this.repo.bootstrap()
    if (!saved?.journal_json) return
    const { genesis, activation } = JSON.parse(saved.journal_json) as PoolBootstrapJournal
    const { beacon } = JSON.parse(saved.request_json) as PoolBootstrapRequest
    const unresolved = genesis && !genesis.confirmed && !genesis.finalizeCheckpointTxs && !activation
    return {
      batchedLiquidity: beacon.atomicLiquidity === 1,
      ...(beacon.partialFill === 1 && { bootstrapPartialFill: true }),
      ...(beacon.fastSettlement === 1 && { fastSettlement: true }),
      ...(beacon.drand && { bootstrapDrand: beacon.drand }),
      ...(unresolved && (genesis.submitted ? { reconcilingGenesis: true } : { awaitingGenesisCheck: true })),
    }
  }

  async bootstrapStatus() {
    return (await this.repo.bootstrap())?.status ?? 'unconfigured'
  }

  stopRenewals() { this.renewal.stop() }

  async maintain(canStart?: PoolRenewalGate): Promise<void> {
    await this.renewal.tick(canStart)
  }

  async archiveRetired(control: string, retirementTxid: string): Promise<void> {
    if (this.setup || !await this.repo.archiveRetired(control, retirementTxid)) {
      throw new PoolError('The retired pool or its saved state changed. Refresh the retirement receipt.', 409)
    }
  }

  async bootstrap(request: PoolBootstrapRequest): Promise<void> {
    const plan = normalize(request)
    if (this.setup) throw new PoolError('Vault setup is already in progress', 409)
    const setup = this.bootstrapLocked(plan, request.quicknetCheck)
    this.setup = setup
    try { await setup }
    finally { this.setup = undefined }
  }

  private async bootstrapLocked(request: PoolBootstrapRequest, quicknetCheck?: string): Promise<void> {
    const existing = await this.repo.bootstrap()
    const saved = existing && normalize(JSON.parse(existing.request_json))
    if (!saved || saved.beacon.admissionProof === 1) request.beacon.admissionProof = 1
    if (existing) {
      if (JSON.stringify(saved) !== JSON.stringify(request)) {
        throw new PoolError('Vault setup requires the original saved plan', 409)
      }
      if (existing.status === 'ready') return
      if (!existing.journal_json || !await this.repo.resumeBootstrap()) {
        throw new PoolError('Vault setup is already in progress', 409)
      }
    } else if (!await this.repo.beginBootstrap(request)) {
      throw new PoolError('Vault setup is already in progress', 409)
    }
    try {
      const funding = quicknetCheck === undefined ? request : { ...request, quicknetCheck }
      const { descriptor, snapshot } = await this.adapter.bootstrap(funding, {
        load: async () => {
          const saved = (await this.repo.bootstrap())?.journal_json
          return saved ? JSON.parse(saved) as PoolBootstrapJournal : undefined
        },
        save: journal => this.repo.saveBootstrapJournal(journal),
        assertProofCurrent: fundedAt => this.proofGate?.assertCurrent(fundedAt, request.beacon.drand),
      })
      if (JSON.stringify(descriptor.beacon) !== JSON.stringify(request.beacon)) throw new Error('Vault fee policy changed')
      const verified = await this.adapter.read(descriptor)
      if (!verified || verified.outpoint.txid !== snapshot.outpoint.txid || verified.outpoint.vout !== snapshot.outpoint.vout) {
        throw new Error('Vault setup receipt has not been verified')
      }
      await this.repo.finishBootstrap(descriptor)
    } catch (error) {
      if ((await this.repo.bootstrap())?.journal_json) {
        await this.repo.failBootstrap(text(error))
        throw new PoolError('Vault setup needs reconciliation: ' + text(error), 503)
      }
      await this.repo.cancelUnpreparedBootstrap()
      throw new PoolError('Vault setup was not submitted: ' + text(error), 503)
    }
  }
}
