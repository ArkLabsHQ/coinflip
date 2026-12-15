import type { DrandProofRecord } from '@arkade-os/spellbook/drand-clock'
import { beaconChain } from 'arkade-coinflip/dist/drand-chain.js'
import { drawProofFor } from './drawProof'
import type { DrandChain } from './drandChain'

type Listener = (randomness?: string) => void
interface PendingProof {
  listeners: Set<Listener>
  stop: () => void
}

const recent = new Map<string, string>()
const pending = new Map<string, PendingProof>()
const capacity = 32

function remember(key: string, randomness: string) {
  recent.delete(key)
  recent.set(key, randomness)
  if (recent.size > capacity) recent.delete(recent.keys().next().value!)
}

/** Only a public round and an optional signature record go to the verifier. */
export function requestRoundProof(round: number, done: Listener, proofRecord?: DrandProofRecord, drand?: DrandChain) {
  const key = `${beaconChain(drand)}/${round}`
  let active = true
  const notify: Listener = randomness => {
    if (!active) return
    active = false
    done(randomness)
  }
  const cached = recent.get(key)
  if (cached !== undefined) {
    remember(key, cached)
    queueMicrotask(() => notify(cached))
    return () => { active = false }
  }

  let request = pending.get(key)
  if (!request) {
    const listeners = new Set([notify])
    request = startRoundProof(key, round, listeners, proofRecord, drand)
  } else {
    request.listeners.add(notify)
  }
  return () => {
    active = false
    request.listeners.delete(notify)
    if (!request.listeners.size) request.stop()
  }
}

function startRoundProof(key: string, round: number, listeners: Set<Listener>,
  proofRecord: DrandProofRecord | undefined, drand: DrandChain): PendingProof {
  let worker: Worker | undefined
  const request = { listeners, stop }
  pending.set(key, request)
  const timer = setTimeout(() => finish(), 12_000)

  function stop() {
    if (pending.get(key) !== request) return
    pending.delete(key)
    clearTimeout(timer)
    worker?.terminate()
  }

  function finish(randomness?: string) {
    if (pending.get(key) !== request) return
    stop()
    if (randomness !== undefined) remember(key, randomness)
    for (const listener of listeners) {
      listeners.delete(listener)
      try {
        listener(randomness)
      } catch (error) {
        queueMicrotask(() => { throw error })
      }
    }
  }

  try {
    worker = new Worker(new URL('./wagerProof.worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }) => {
      if (data?.round === round && data.drand === drand && data.verified === true && typeof data.randomness === 'string' &&
        /^[0-9a-f]{64}$/.test(data.randomness)) finish(data.randomness)
      else finish()
    }
    worker.onerror = worker.onmessageerror = () => finish()
    const record = drawProofFor(round, proofRecord, drand)
    worker.postMessage(drand || record ? { round, ...(drand && { drand }), ...(record && { proofRecord: record }) } : round)
  } catch {
    queueMicrotask(() => finish())
  }
  return request
}
