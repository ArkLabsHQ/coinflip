import { reactive } from 'vue'
import { QUICKNET } from '@arkade-os/spellbook/quicknet-clock'
import { EVMNET } from '@arkade-os/spellbook/evmnet-clock'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const round = 34757129
const randomness = 'a0'.repeat(32)
class ProofWorker {
  static instances: ProofWorker[] = []
  onmessage?: (message: { data: unknown }) => void
  onerror?: () => void
  postMessage = vi.fn()
  terminate = vi.fn()
  constructor() { ProofWorker.instances.push(this) }
  reply(requested = round, value = randomness, drand?: 'evmnet') {
    this.onmessage?.({ data: { round: requested, verified: true, randomness: value, drand } })
  }
}

beforeEach(() => {
  vi.resetModules()
  ProofWorker.instances = []
  vi.stubGlobal('Worker', ProofWorker)
})
afterEach(() => vi.unstubAllGlobals())

describe('drand proofs in a tab', () => {
  it('rejects malformed chains before looking up a cached Quicknet proof', async () => {
    const { requestRoundProof } = await import('./roundProof')
    requestRoundProof(round, vi.fn())
    ProofWorker.instances[0].reply()
    for (const chain of [null, 'quicknet', 'unknown', false]) {
      const done = vi.fn()
      expect(() => requestRoundProof(round, done, undefined, chain as never)).toThrow(/Unsupported drand chain/)
      await Promise.resolve()
      expect(done).not.toHaveBeenCalled()
    }
    expect(ProofWorker.instances).toHaveLength(1)
  })

  it('sends a plain record to the worker without claimed results or reactive proxies', async () => {
    const { requestRoundProof } = await import('./roundProof')
    const record = { version: 1 as const, chainHash: QUICKNET.chainHash, round, signature: 'aa'.repeat(48) }
    const candidate = reactive({ ...record, payoutSats: 990, randomness })
    const done = vi.fn()
    requestRoundProof(round, done, candidate)
    const [worker] = ProofWorker.instances
    expect(structuredClone(worker.postMessage.mock.calls[0][0])).toEqual({ round, proofRecord: record })
    expect(done).not.toHaveBeenCalled()
    worker.reply()
    expect(done).toHaveBeenCalledExactlyOnceWith(randomness)
  })

  it('shares one worker and allows either use of the same callback to cancel independently', async () => {
    const { requestRoundProof } = await import('./roundProof')
    const done = vi.fn()
    const stop = requestRoundProof(round, done)
    requestRoundProof(round, done)
    const [worker] = ProofWorker.instances
    expect(ProofWorker.instances).toHaveLength(1)
    expect(worker.postMessage).toHaveBeenCalledExactlyOnceWith(round)
    stop()
    expect(worker.terminate).not.toHaveBeenCalled()
    worker.reply()
    expect(worker.terminate).toHaveBeenCalledOnce()
    expect(done).toHaveBeenCalledExactlyOnceWith(randomness)
  })

  it('uses a separate cache entry and worker for each beacon at the same round', async () => {
    const { requestRoundProof } = await import('./roundProof')
    const quicknet = { version: 1 as const, chainHash: QUICKNET.chainHash, round, signature: 'aa'.repeat(48) }
    const evmnet = { version: 1 as const, chainHash: EVMNET.chainHash, round, signature: 'bb'.repeat(64) }
    requestRoundProof(round, vi.fn(), quicknet)
    ProofWorker.instances[0].reply()
    const wrongChain = vi.fn()
    requestRoundProof(round, wrongChain, quicknet, 'evmnet')
    expect(ProofWorker.instances[1].postMessage).toHaveBeenCalledExactlyOnceWith({ round, drand: 'evmnet' })
    ProofWorker.instances[1].reply()
    expect(wrongChain).toHaveBeenCalledExactlyOnceWith(undefined)
    const done = vi.fn()
    const answer = 'ab'.repeat(32)
    requestRoundProof(round, done, evmnet, 'evmnet')
    expect(ProofWorker.instances[2].postMessage).toHaveBeenCalledExactlyOnceWith({ round, drand: 'evmnet', proofRecord: evmnet })
    ProofWorker.instances[2].reply(round, answer, 'evmnet')
    expect(done).toHaveBeenCalledExactlyOnceWith(answer)
    const fromCache = vi.fn()
    requestRoundProof(round, fromCache, undefined, 'evmnet')
    requestRoundProof(round, fromCache)
    await Promise.resolve()
    expect(fromCache.mock.calls).toEqual([[answer], [randomness]])
    expect(ProofWorker.instances).toHaveLength(3)
  })

  it('delivers an exact cached round asynchronously and permits cancellation before delivery', async () => {
    const { requestRoundProof } = await import('./roundProof')
    const cached = vi.fn()
    requestRoundProof(round, vi.fn())
    ProofWorker.instances[0].reply()
    requestRoundProof(round, cached)()
    requestRoundProof(round, cached)
    requestRoundProof(round + 1, cached)
    expect(cached).not.toHaveBeenCalled()
    expect(ProofWorker.instances).toHaveLength(2)
    expect(ProofWorker.instances[1].postMessage).toHaveBeenCalledExactlyOnceWith(round + 1)
    await Promise.resolve()
    expect(cached).toHaveBeenCalledExactlyOnceWith(randomness)
    ProofWorker.instances[1].reply(round + 1)
  })

  it('terminates on last cancellation and ignores a late result while a replacement is active', async () => {
    const { requestRoundProof } = await import('./roundProof')
    const abandoned = vi.fn()
    const replacement = vi.fn()
    requestRoundProof(round, abandoned)()
    const [stale] = ProofWorker.instances
    expect(stale.terminate).toHaveBeenCalledOnce()
    requestRoundProof(round, replacement)
    stale.reply()
    expect(abandoned).not.toHaveBeenCalled()
    expect(replacement).not.toHaveBeenCalled()
    ProofWorker.instances[1].reply()
    expect(replacement).toHaveBeenCalledExactlyOnceWith(randomness)
  })

  it('retries wrong rounds, malformed randomness and worker failures', async () => {
    const { requestRoundProof } = await import('./roundProof')
    const done = vi.fn()
    requestRoundProof(round, done)
    ProofWorker.instances[0].reply(round + 1)
    requestRoundProof(round, done)
    ProofWorker.instances[1].reply(round, 'not hex')
    requestRoundProof(round, done)
    ProofWorker.instances[2].onerror?.()
    requestRoundProof(round, done)
    ProofWorker.instances[3].reply()
    expect(done.mock.calls).toEqual([[undefined], [undefined], [undefined], [randomness]])
    for (const worker of ProofWorker.instances) expect(worker.terminate).toHaveBeenCalledOnce()
  })

  it('evicts the least recently used result after 32 rounds', async () => {
    const { requestRoundProof } = await import('./roundProof')
    for (let i = 0; i < 32; i++) {
      requestRoundProof(round + i, vi.fn())
      ProofWorker.instances[i].reply(round + i)
    }
    requestRoundProof(round, vi.fn())
    requestRoundProof(round + 32, vi.fn())
    ProofWorker.instances[32].reply(round + 32)
    requestRoundProof(round, vi.fn())
    expect(ProofWorker.instances).toHaveLength(33)
    const stop = requestRoundProof(round + 1, vi.fn())
    expect(ProofWorker.instances[33].postMessage).toHaveBeenCalledExactlyOnceWith(round + 1)
    stop()
  })
})
