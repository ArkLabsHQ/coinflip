import type { Proof, SettlementEvent, Wallet } from '@arkade-os/sdk'

interface Registration {
  proof: string
  message: Proof.RegisterMessage
  registrationAttempted?: boolean
  intentId?: string
}

// A registration can still succeed after the caller times out. The response
// never writes storage, releases inputs or starts signing. Only the next
// exclusive owner may adopt it for this exact hold and signed request.
const replies = new WeakMap<object, { proof: string; message: string; intentId?: string }>()

export function recoveredRenewalIntent(hold: object | undefined, journal: Registration): string | undefined {
  if (!hold || !journal.registrationAttempted || journal.intentId || journal.message.expire_at * 1000 <= Date.now()) return
  const reply = replies.get(hold)
  if (reply?.proof === journal.proof && reply.message === JSON.stringify(journal.message)) return reply.intentId
}

// Only wait on provider responses this way. In particular, never abandon a
// signer, a durable write or the batch handler while it still owns the inputs.
async function response<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel!: () => void
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
  })
  try {
    const value = await Promise.race([stopped, pending])
    signal.throwIfAborted()
    return value
  } finally { signal.removeEventListener('abort', cancel) }
}

export function openRenewalTransport(provider: Wallet['arkProvider'], topics: string[], parent?: AbortSignal) {
  parent?.throwIfAborted()
  const controller = new AbortController(), { signal } = controller
  const abort = () => controller.abort(parent?.reason)
  const timeout = setTimeout(() => controller.abort(new Error('Renewal is waiting for operator recovery')), 120_000)
  parent?.addEventListener('abort', abort, { once: true })
  let source: AsyncIterableIterator<SettlementEvent> | undefined
  function close() {
    clearTimeout(timeout)
    parent?.removeEventListener('abort', abort)
    controller.abort()
    // Async generators queue return() behind next(). A lost next() must
    // not keep the wallet or vault locked inside its finally block.
    const stream = source
    source = undefined
    if (stream?.return) void Promise.resolve().then(() => stream.return!()).catch(() => {})
  }
  async function register(hold: object, journal: Registration): Promise<string> {
    signal.throwIfAborted()
    const { proof, message } = journal
    if (!journal.registrationAttempted || journal.intentId || message.expire_at * 1000 <= Date.now()) {
      throw new Error('Expected a current renewal registration marker')
    }
    const reply = { proof, message: JSON.stringify(message), intentId: undefined as string | undefined }
    replies.set(hold, reply)
    const result = provider.registerIntent({ proof, message }).then(id => {
      reply.intentId = id
      return id
    })
    return response(result, signal)
  }
  try {
    const stream = source = provider.getEventStream(signal, topics)
    const first = stream.next()
    void first.catch(() => {})
    // Subscribe before registration. Never delegate return() to the raw
    // iterator, even if Batch.join exits early after a terminal event.
    async function* events() {
      let next = first
      for (;;) {
        const event = await response(next, signal)
        if (event.done) return
        yield event.value
        signal.throwIfAborted()
        next = stream.next()
      }
    }
    function checkJoin(journal: Registration) {
      signal.throwIfAborted()
      if (!journal.intentId || journal.message.expire_at * 1000 <= Date.now()) {
        throw new Error('Renewal registration is missing or expired. Reconcile the indexed outcome before retrying.')
      }
    }
    return { controller, events: events(), register, checkJoin, close }
  } catch (error) {
    close()
    throw error
  }
}
