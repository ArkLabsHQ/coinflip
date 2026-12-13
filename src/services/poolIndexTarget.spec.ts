import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'
import { projectTable, type PublicState } from './beaconMarket'
import { poolIndexTarget } from './poolIndexTarget'

const deployment = 'coinflip.mutinynet.arkade.sh'
const descriptor = {
  network: 'mutinynet',
  operatorUrl: 'https://mutinynet.arkade.sh',
  bootstrapTxid: 'b9ee504c7b6dfe5771ed8e83ebcb19e7c63e2c545be10041fad0be7a30206c78',
} as PoolGameDescriptor

describe('Public vault index target', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('pins the original activation and operator even if the API advertises another vault', () => {
    expect(poolIndexTarget(descriptor, deployment)).toBe(descriptor.operatorUrl)
    expect(poolIndexTarget({ ...descriptor, bootstrapTxid: 'ab'.repeat(32) }, deployment)).toBeUndefined()
    expect(poolIndexTarget({ ...descriptor, operatorUrl: 'https://example.org' }, deployment)).toBeUndefined()
    expect(poolIndexTarget({ ...descriptor, network: 'bitcoin' }, deployment)).toBeUndefined()
  })

  it('limits local regtest reads to local pages and loopback operators', () => {
    const local = { ...descriptor, network: 'regtest', operatorUrl: 'http://127.0.0.1:37770' }
    expect(poolIndexTarget(local, 'localhost')).toBe(local.operatorUrl)
    expect(poolIndexTarget(local, deployment)).toBeUndefined()
    expect(poolIndexTarget({ ...local, operatorUrl: 'https://example.org' }, 'localhost')).toBeUndefined()
  })

  it('projects only the approved activation on its own lane on the public deployment', () => {
    vi.stubGlobal('location', { hostname: deployment })
    const snapshot = { phase: 'idle', navSats: '100000', supply: '100000', readyForOperations: true } as NonNullable<PublicState['snapshot']>
    const vault = { ...descriptor, beacon: { games: 2 as const, depositFeeBps: 50, withdrawalFeeBps: 75 }, maxStakeBps: 2000 }
    const state = { descriptor: vault, snapshot, recent: [] }
    expect(projectTable(state, snapshot, undefined, 'primary')).toMatchObject({ receiptVault: vault, admissionPause: 'recovery-only' })
    for (const [lane, candidate] of [
      ['east', vault], ['primary', { ...vault, bootstrapTxid: 'ab'.repeat(32) }],
      ['primary', { ...vault, network: 'regtest', operatorUrl: 'http://localhost:7070' }],
    ] as const) {
      const offered = projectTable({ ...state, descriptor: candidate }, snapshot, undefined, lane)
      expect(offered.available).toBe(false)
      expect(offered.receiptVault).toBeUndefined()
    }
    const recovery = projectTable(state, snapshot, { direct: true }, 'east')
    expect(recovery).toMatchObject({ receiptVault: vault, admissionPause: 'recovery-only', available: true })
  })

  it('keeps new funding paused for a rejected batch without a matching pause flag', () => {
    const state = { descriptor: { ...descriptor, beacon: { games: 2 as const, admissionProof: 1 as const, depositFeeBps: 50, withdrawalFeeBps: 75 } },
      snapshot: null, recent: [], rejectedBatch: { txid: 'ab'.repeat(32), round: 34_757_129 } }
    expect(projectTable(state)).toMatchObject({ admissionPause: 'unsupported-proof', rejectedBatch: state.rejectedBatch })
  })
})
