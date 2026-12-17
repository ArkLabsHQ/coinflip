import type { DrandChain } from './drandChain'
import { beaconChain, DRAW_PUBLICATION_TIMEOUT_MS } from 'arkade-coinflip/dist/drand-chain.js'

self.onmessage = async ({ data }: MessageEvent<number | { round: number; proofRecord?: unknown; drand?: DrandChain }>) => {
  const { round, proofRecord, drand } = typeof data === 'number' ? { round: data, proofRecord: undefined, drand: undefined } : data
  try {
    const wait = beaconChain(drand) === 'evmnet'
      ? (await import('@arkade-os/spellbook/evmnet')).waitForEvmnetRound
      : (await import('@arkade-os/spellbook/quicknet')).waitForQuicknetRound
    const proof = await wait(round, { proofRecord, timeoutMs: DRAW_PUBLICATION_TIMEOUT_MS })
    self.postMessage({ round: proof.round, drand, verified: true, randomness: proof.randomness })
  } catch {
    self.postMessage({ round, verified: false })
  }
}
