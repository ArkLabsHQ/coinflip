import { elasticState } from './elastic.fixture'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'
import { projectTable } from './beaconMarket'
import policy from './mutinynet.json'
import { acceptsDeployment, MUTINYNET_PARTIAL_FILL } from './mutinynet'
import { poolIndexTarget } from './poolIndexTarget'

const deployment = 'coinflip.mutinynet.arkade.sh'
const descriptor = {
  network: 'mutinynet',
  operatorUrl: 'https://mutinynet.arkade.sh',
  shareAssetId: policy.shareAssets.elastic, controlAssetId: policy.shareAssets.elastic.slice(0, 64) + '0000',
  bootstrapTxid: policy.activations.elastic, beacon: { games: 2, elasticDirect: 1, partialFill: MUTINYNET_PARTIAL_FILL },
} as PoolGameDescriptor

describe('Public vault index target', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('pins the original activation and operator even if the API advertises another vault', () => {
    expect(poolIndexTarget(descriptor, deployment)).toBe(descriptor.operatorUrl)
    expect(acceptsDeployment(descriptor, deployment)).toBe(true)
    const changed = { ...descriptor.beacon, partialFill: MUTINYNET_PARTIAL_FILL ? undefined : 1 as const }
    expect(acceptsDeployment({ ...descriptor, beacon: changed }, deployment)).toBe(false)
    expect(poolIndexTarget({ ...descriptor, beacon: changed }, deployment)).toBeUndefined()
    expect(acceptsDeployment({ ...descriptor, beacon: { ...descriptor.beacon, elasticDirect: undefined } }, deployment)).toBe(false)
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

  it('keeps new funding paused for a rejected batch without a matching pause flag', () => {
    const state = { ...elasticState(), rejectedBatch: { txid: 'ab'.repeat(32), round: 34_757_129 } }
    expect(projectTable(state)).toMatchObject({ admissionPause: 'unsupported-proof', rejectedBatch: state.rejectedBatch })
  })
})
