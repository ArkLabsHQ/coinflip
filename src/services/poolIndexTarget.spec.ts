import { describe, expect, it } from 'vitest'
import type { PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'
import { poolIndexTarget } from './poolIndexTarget'

const deployment = 'coinflip.mutinynet.arkade.sh'
const descriptor = {
  network: 'mutinynet',
  operatorUrl: 'https://mutinynet.arkade.sh',
  bootstrapTxid: 'b9ee504c7b6dfe5771ed8e83ebcb19e7c63e2c545be10041fad0be7a30206c78',
} as PoolGameDescriptor

describe('Public vault index target', () => {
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
})
