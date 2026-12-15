import { expect, it } from 'vitest'
import policy from './mutinynet.json'
import { arcadeApi, arcadeBase, poolId } from './arcadeLane'

it('binds the wallet journal and API to one Elastic pool', () => {
  expect(poolId).toBe('elastic')
  expect(arcadeApi).toBe('')
  expect(arcadeBase).toBe('/')
  expect(Object.keys(policy.activations)).toEqual([poolId])
  expect(Object.keys(policy.shareAssets)).toEqual([poolId])
})
