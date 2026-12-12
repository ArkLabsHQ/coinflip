import type { QuicknetProofRecord } from '@arkade-os/spellbook/quicknet'
import { drawProofFor } from './drawProof'

type Listener = (randomness?: string) => void
interface PendingProof {
  listeners: Set<Listener>
  stop: () => void
}

const recent = new Map<number, string>()
const pending = new Map<number, PendingProof>()
const capacity = 32

function remember(round: number, randomness: string) {
  recent.delete(round)
  recent.set(round, randomness)
  if (recent.size > capacity) recent.delete(recent.keys().next().value!)
}

/** Only a public round and an optional signature record go to the verifier. */
export function requestRoundProof(round: number, done: Listener, proofRecord?: QuicknetProofRecord) {
  let active = true
  const notify: Listener = randomness => {
    if (!active) return
    active = false
    done(randomness)
  }
  const cached = recent.get(round)
  if (cached !== undefined) {
    remember(round, cached)
    queueMicrotask(() => notify(cached))
    return () => { active = false }
  }

  let request = pending.get(round)
  if (!request) {
    const listeners = new Set([notify])
    request = startRoundProof(round, listeners, proofRecord)
  } else {
    request.listeners.add(notify)
  }
  return () => {
    active = false
    request.listeners.delete(notify)
    if (!request.listeners.size) request.stop()
  }
}

function startRoundProof(round: number, listeners: Set<Listener>, proofRecord?: QuicknetProofRecord): PendingProof {
  let worker: Worker | undefined
  const request = { listeners, stop }
  pending.set(round, request)
  const timer = setTimeout(() => finish(), 12_000)

  function stop() {
    if (pending.get(round) !== request) return
    pending.delete(round)
    clearTimeout(timer)
    worker?.terminate()
  }

  function finish(randomness?: string) {
    if (pending.get(round) !== request) return
    stop()
    if (randomness !== undefined) remember(round, randomness)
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
      if (data?.round === round && data.verified === true && typeof data.randomness === 'string' &&
        /^[0-9a-f]{64}$/.test(data.randomness)) finish(data.randomness)
      else finish()
    }
    worker.onerror = worker.onmessageerror = () => finish()
    const record = drawProofFor(round, proofRecord)
    worker.postMessage(record ? { round, proofRecord: record } : round)
  } catch {
    queueMicrotask(() => finish())
  }
  return request
}