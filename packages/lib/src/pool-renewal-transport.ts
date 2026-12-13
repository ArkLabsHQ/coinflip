import { SettlementEventType, type Proof, type Wallet } from '@arkade-os/sdk'

interface Registration {
  proof: string
  message: Proof.RegisterMessage
  registrationAttempted?: boolean
  intentId?: string
}

// A registration can still succeed after the caller times out. The response
// never writes storage, releases inputs or starts signing. Only the next
// exclusive owner may adopt it for this exact hold and signed request.
const replies = new WeakMap<object, Reply>()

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

type Provider = Wallet['arkProvider']
type Feed = ReturnType<typeof subscribe>
type Reply = { proof: string; message: string; intentId?: string; parked?: Feed }

function subscribe(provider: Provider, topics: string[]) {
  const life = new AbortController()
  const source = provider.getEventStream(life.signal, topics)
  let until = Date.now() + 120_000
  let timer: ReturnType<typeof setTimeout> | undefined
  function stop() {
    clearTimeout(timer)
    if (life.signal.aborted) return
    life.abort()
    void Promise.resolve().then(() => source.return?.()).catch(() => {})
  }
  function pull() {
    const next = source.next()
    void next.catch(() => {})
    return next
  }
  let pending: ReturnType<typeof pull>
  try { pending = pull() } catch (error) { stop(); throw error }
  return {
    provider, topics: JSON.stringify(topics), stop,
    park(reply: Reply, expires: number) {
      const now = Date.now()
      until = Math.min(until, expires, now + 15_000)
      const ms = until - now
      if (ms <= 0) return stop()
      reply.parked = this
      timer = setTimeout(() => { reply.parked = undefined; stop() }, ms)
      timer.unref?.()
    },
    resume() {
      clearTimeout(timer)
      if (Date.now() < until) return true
      stop()
      return false
    },
    async ready(signal: AbortSignal) {
      const first = await response(pending, signal)
      if (first.done || first.value.type !== SettlementEventType.StreamStarted) {
        throw new Error('Operator did not confirm the renewal event subscription')
      }
      pending = pull()
    },
    async *events(signal: AbortSignal) {
      for (;;) {
        const event = await response(pending, signal)
        if (event.done) return
        yield event.value
        signal.throwIfAborted()
        pending = pull()
      }
    },
  }
}

function takeFeed(provider: Provider, topics: string[], hold: object, journal: Registration) {
  const reply = replies.get(hold), feed = reply?.parked
  if (reply && feed && reply.intentId && (!journal.intentId || reply.intentId === journal.intentId) &&
      journal.registrationAttempted && reply.proof === journal.proof && reply.message === JSON.stringify(journal.message) &&
      feed.provider === provider && feed.topics === JSON.stringify(topics) && journal.message.expire_at * 1000 > Date.now()) {
    reply.parked = undefined
    if (feed.resume()) return { feed, adopted: reply }
  }
  return { feed: subscribe(provider, topics), adopted: undefined }
}

export function openRenewalTransport(provider: Provider, topics: string[], hold: object, original: Registration, parent?: AbortSignal) {
  parent?.throwIfAborted()
  const { feed, adopted } = takeFeed(provider, topics, hold, original)
  const controller = new AbortController(), { signal } = controller
  const abort = () => controller.abort(parent?.reason)
  const timeout = setTimeout(() => controller.abort(new Error('Renewal is waiting for operator recovery')), 120_000)
  parent?.addEventListener('abort', abort, { once: true })
  let interrupted: Reply | undefined = adopted
  let closed = false, listening = false
  function close() {
    if (closed) return
    closed = true
    clearTimeout(timeout)
    parent?.removeEventListener('abort', abort)
    controller.abort()
    if (interrupted) feed.park(interrupted, original.message.expire_at * 1000)
    else feed.stop()
  }
  async function ready() {
    const deadline = setTimeout(() => controller.abort(new Error('Renewal event subscription deadline exceeded')), 8000)
    try { await feed.ready(signal); listening = true } finally { clearTimeout(deadline) }
  }
  async function register(journal: Registration): Promise<string> {
    signal.throwIfAborted()
    const { proof, message } = journal
    if (adopted || !listening || !journal.registrationAttempted || journal.intentId || message.expire_at * 1000 <= Date.now()) {
      throw new Error('Expected a current renewal registration marker')
    }
    listening = false
    const reply: Reply = { proof, message: JSON.stringify(message) }
    replies.set(hold, reply)
    const result = provider.registerIntent({ proof, message }).then(id => {
      reply.intentId = id
      return id
    }, error => {
      interrupted = undefined
      reply.parked?.stop()
      reply.parked = undefined
      throw error
    })
    interrupted = reply
    return response(result, signal)
  }
  function checkJoin(journal: Registration) {
    signal.throwIfAborted()
    if (!journal.intentId || journal.message.expire_at * 1000 <= Date.now()) {
      throw new Error('Renewal registration is missing or expired. Reconcile the indexed outcome before retrying.')
    }
    interrupted = undefined
  }
  return { controller, events: feed.events(signal), ready, register, checkJoin, close }
}
