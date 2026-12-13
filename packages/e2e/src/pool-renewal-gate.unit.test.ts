import type { PoolGameSnapshot } from 'arkade-coinflip'
import type { PoolAdapter } from 'arkade-coinflip-server/dist/pool/adapter.js'
import type { PoolOperationRow, SQLitePoolRepository } from 'arkade-coinflip-server/dist/pool/repository.js'
import { PoolRenewalSupervisor } from 'arkade-coinflip-server/dist/pool/renewal.js'

const now = 1_800_000_000_000
const descriptor = { controlAssetId: `${'aa'.repeat(32)}:0` }
const head: PoolGameSnapshot = {
  outpoint: { txid: '11'.repeat(32), vout: 0 },
  valueSats: '100830', navSats: '100000', supply: '100000000000',
  phase: 'funded', expiresAt: now + 600_000, expiresAtHeight: null,
  readyForOperations: false, admissionClosesAt: null, rescueOpensAt: now,
  requiredLifetimeSeconds: 2400, recoveryMarginSeconds: 2400,
}

function fixture() {
  const repo = {
    bootstrap: jest.fn().mockResolvedValue({ status: 'ready', descriptor_json: JSON.stringify(descriptor) }),
    activeRenewal: jest.fn().mockResolvedValue(undefined),
    claimRenewal: jest.fn().mockResolvedValue(false),
    operation: jest.fn(),
    finishRenewal: jest.fn().mockResolvedValue(true),
  }
  const adapter = {
    read: jest.fn().mockResolvedValue(head),
    renew: jest.fn(),
    findRenewalSponsor: jest.fn(),
    reserveRenewalSponsor: jest.fn(),
  }
  const supervisor = new PoolRenewalSupervisor(repo as unknown as SQLitePoolRepository, adapter as unknown as PoolAdapter)
  return { repo, adapter, supervisor, gate: jest.fn().mockResolvedValue(true) }
}

describe('Pool renewal handoff', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(now)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it.each([
    ['new transaction', { ...head, outpoint: { ...head.outpoint, txid: '22'.repeat(32) } }],
    ['new output index', { ...head, outpoint: { ...head.outpoint, vout: 1 } }],
    ['different deadline', { ...head, expiresAt: now + 601_000 }],
    ['missing time deadline', { ...head, expiresAt: null }],
    ['height deadline', { ...head, expiresAt: null, expiresAtHeight: 1337 }],
    ['missing head', null],
  ])('does not claim a renewal if the index returns a %s after the handoff check', async (_label, current) => {
    const { repo, adapter, supervisor, gate } = fixture()
    gate.mockImplementationOnce(async () => {
      adapter.read.mockResolvedValueOnce(current)
      return true
    })

    await supervisor.tick(gate)

    expect(gate).toHaveBeenCalledWith(head)
    expect(repo.claimRenewal).not.toHaveBeenCalled()
    expect(adapter.read).toHaveBeenCalledTimes(2)
    expect(adapter.renew).not.toHaveBeenCalled()
  })

  it('claims the same indexed output when the handoff allows it and its deadline still matches', async () => {
    const { repo, adapter, supervisor, gate } = fixture()
    adapter.read.mockResolvedValueOnce(head).mockResolvedValueOnce({ ...head, outpoint: { ...head.outpoint } })

    await supervisor.tick(gate)

    expect(gate).toHaveBeenCalledTimes(1)
    expect(adapter.read).toHaveBeenCalledTimes(2)
    expect(repo.claimRenewal).toHaveBeenCalledTimes(1)
    expect(repo.claimRenewal).toHaveBeenCalledWith(expect.stringMatching(/^renew:/), head.outpoint)
  })

  it('reads the head once when the handoff denies a new renewal', async () => {
    const { repo, adapter, supervisor, gate } = fixture()
    gate.mockResolvedValueOnce(false)

    await supervisor.tick(gate)

    expect(gate).toHaveBeenCalledTimes(1)
    expect(adapter.read).toHaveBeenCalledTimes(1)
    expect(repo.claimRenewal).not.toHaveBeenCalled()
  })

  it('leaves a far-future deadline alone', async () => {
    const { repo, adapter, supervisor, gate } = fixture()
    adapter.read.mockResolvedValueOnce({ ...head, expiresAt: now + 86_400_000 })

    await supervisor.tick(gate)

    expect(adapter.read).toHaveBeenCalledTimes(1)
    expect(gate).not.toHaveBeenCalled()
    expect(repo.claimRenewal).not.toHaveBeenCalled()
  })

  it('does not claim a new renewal after shutdown interrupts the final head check', async () => {
    const { repo, adapter, supervisor, gate } = fixture()
    gate.mockImplementationOnce(async () => {
      adapter.read.mockImplementationOnce(async () => { supervisor.stop(); return head })
      return true
    })
    await supervisor.tick(gate)
    await supervisor.tick(gate)
    expect(adapter.read).toHaveBeenCalledTimes(2)
    expect(repo.claimRenewal).not.toHaveBeenCalled()
  })

  it('never reserves a sponsor if shutdown interrupts coin selection', async () => {
    const { repo, adapter, supervisor } = fixture()
    repo.claimRenewal.mockResolvedValueOnce(true)
    repo.operation.mockResolvedValueOnce({ operation_id: 'renew:claimed' })
    adapter.findRenewalSponsor.mockImplementationOnce(async signal => {
      supervisor.stop()
      expect(signal.aborted).toBe(true)
      return { txid: '12'.repeat(32), vout: 0 }
    })
    await supervisor.tick()
    expect(adapter.reserveRenewalSponsor).not.toHaveBeenCalled()
    expect(adapter.renew).not.toHaveBeenCalled()
  })

  it('stops before recording a new registration attempt but accepts an already submitted renewal', async () => {
    const { repo, adapter, supervisor } = fixture()
    const saved = { operation_id: 'renew:replay', head_txid: head.outpoint.txid, head_vout: 0,
      ark_txid: '35'.repeat(32), status: 'pending', renewal_journal_json: '{}' }
    const receipt = { proofTxid: saved.ark_txid, nextHead: { txid: '47'.repeat(32), vout: 0 } }
    repo.activeRenewal.mockResolvedValueOnce(saved)
    repo.operation.mockResolvedValueOnce(saved)
    adapter.renew.mockImplementationOnce(async (_descriptor, persistence) => {
      supervisor.stop()
      await expect(persistence.save({ registrationAttempted: true })).rejects.toThrow('stopping before renewal registration')
      return receipt
    })
    await supervisor.tick()
    expect(repo.finishRenewal).toHaveBeenCalledWith(saved.operation_id, receipt)
  })

  it('resumes the saved renewal without opening a new claim', async () => {
    const { repo, adapter, supervisor, gate } = fixture()
    const saved: PoolOperationRow = {
      operation_id: 'renew:existing', head_txid: head.outpoint.txid, head_vout: head.outpoint.vout,
      ark_txid: '33'.repeat(32), status: 'pending', renewal_journal_json: '{}',
      renewal_session_json: null, renewal_replay_json: null, error: null,
    }
    const receipt = { proofTxid: saved.ark_txid, nextHead: { txid: '44'.repeat(32), vout: 0 } }
    repo.activeRenewal.mockResolvedValueOnce(saved)
    repo.operation.mockResolvedValueOnce(saved)
    adapter.renew.mockResolvedValueOnce(receipt)

    await supervisor.tick(gate)

    expect(adapter.read).not.toHaveBeenCalled()
    expect(gate).not.toHaveBeenCalled()
    expect(repo.claimRenewal).not.toHaveBeenCalled()
    expect(adapter.findRenewalSponsor).not.toHaveBeenCalled()
    expect(adapter.reserveRenewalSponsor).not.toHaveBeenCalled()
    expect(adapter.renew).toHaveBeenCalledTimes(1)
    expect(repo.finishRenewal).toHaveBeenCalledWith(saved.operation_id, receipt)
  })
})
