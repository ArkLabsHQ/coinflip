import type { DrandChain } from '@arkade-os/spellbook/drand-clock'
import type { PoolGameDescriptor } from './pool-game-vault'

export type BeaconDrand = PoolGameDescriptor['beacon']['drand']

// HTTP 425 can add 0.8 + 1.6 + 3.2 seconds before the last relay request.
// Leave room for network time within the browser's 12-second proof deadline.
export const DRAW_PUBLICATION_TIMEOUT_MS = 8500

/** Only an omitted chain selects Quicknet in the Arcade wire format. */
export function beaconChain(drand: BeaconDrand): DrandChain {
  if (drand === undefined) return 'quicknet'
  if (drand === 'evmnet') return drand
  throw new Error('Unsupported drand chain')
}
