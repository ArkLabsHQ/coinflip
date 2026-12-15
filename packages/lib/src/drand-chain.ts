import type { DrandChain } from '@arkade-os/spellbook/drand-clock'
import type { PoolGameDescriptor } from './pool-game-vault'

export type BeaconDrand = PoolGameDescriptor['beacon']['drand']

/** Only an omitted chain selects Quicknet in the Arcade wire format. */
export function beaconChain(drand: BeaconDrand): DrandChain {
  if (drand === undefined) return 'quicknet'
  if (drand === 'evmnet') return drand
  throw new Error('Unsupported drand chain')
}
