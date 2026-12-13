import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'
import { projectTable, type PublicState } from './beaconMarket'
import { lookupBeaconReceipt } from './beaconReceiptLookup'
import policy from './mutinynet.json'
import { acceptsDeployment } from './mutinynet'
import { poolIndexTarget } from './poolIndexTarget'

vi.mock('./mutinynet.json', async original => {
  const { default: policy } = await original<{ default: typeof import('./mutinynet.json') }>()
  return { default: { ...policy, activations: { ...policy.activations, primary: 'cd'.repeat(32) } } }
})

const deployment = 'coinflip.mutinynet.arkade.sh'
const descriptor = {
  network: 'mutinynet',
  operatorUrl: 'https://mutinynet.arkade.sh',
  bootstrapTxid: policy.activations.primary,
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

  it('only lets the previous primary read the pinned index after the active pool changes', () => {
    vi.stubGlobal('location', { hostname: deployment })
    const vault = { ...descriptor, bootstrapTxid: policy.historical[0], maxStakeBps: 2000,
      beacon: { games: 2 as const, admissionProof: 1 as const, depositFeeBps: 50, withdrawalFeeBps: 75 } }
    const snapshot = { phase: 'idle', navSats: '100000', supply: '100000', readyForOperations: true } as NonNullable<PublicState['snapshot']>
    const state = { descriptor: vault, snapshot, recent: [] }
    expect(poolIndexTarget(vault, deployment)).toBe(descriptor.operatorUrl)
    expect(poolIndexTarget({ ...vault, operatorUrl: 'https://other.invalid' }, deployment)).toBeUndefined()
    expect(acceptsDeployment(vault, 'primary')).toBe(false)
    expect(projectTable(state)).toMatchObject({ available: false, reason: 'This vault does not match the approved pool.' })
    expect(projectTable(state, snapshot, { direct: true })).toMatchObject({ admissionPause: 'recovery-only' })
  })

  it('lets guests check a historical Quicknet receipt against the pinned index', async () => {
    vi.stubGlobal('location', { hostname: deployment })
    const receipt = {
      result: 'heads', side: 'tails', code: 1, roll: 34, stakeSats: 1000, payoutSats: 0, slot: 0, edgeBps: 100, round: 34740468,
      ticketHex: '0ac7bd9e1b9eb861ce57ec8d911d91142db33b2e7abc1d3e1933a7c3e8ca916ee803000001256c1c6b0086db974319aae26057295fea485ba31d',
      orderTxid: 'f4153ef0a1b1ba7e675d0ea6b40dad933828cdda6c690aad93d223e9b858d9f7',
      txid: 'cf8fed796ab9d1756d9bab26f5ea4c41a15376c0aedaec990cf9bdac99cff529',
      signature: '8479b599b87c4313dce6768e8a04a84710a0f15091ef6f452790f39d43427cf3a088217f15c7a8dec98cd675747ccc35',
      randomness: '45b4da8373d1efa946021d6d501f6896e3f0f0b16e8e098f7e70fbeae6824d7b',
    }
    const receiptVault = {
      ...descriptor, version: 1, bootstrapTxid: policy.historical[0], minHouseEdgeBps: 100, beacon: { games: 2 },
      controlAssetId: 'aa'.repeat(34), shareAssetId: 'bb'.repeat(34), checkpointPsbts: ['cHNidP8=', 'cHNidP9='],
    }
    vi.stubGlobal('fetch', async () => Response.json({ status: 'settled', receipt, receiptVault }))
    const lookedUp = await lookupBeaconReceipt(receipt.orderTxid)
    expect(lookedUp).toEqual({ status: 'settled', receipt, receiptVault })
    vi.stubGlobal('fetch', async () => Response.json({ status: 'settled', receipt,
      receiptVault: { ...receiptVault, bootstrapTxid: '00'.repeat(32) },
    }))
    await expect(lookupBeaconReceipt(receipt.orderTxid)).resolves.toEqual({ status: 'settled', receipt })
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
