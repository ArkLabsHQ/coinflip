import { createHash } from 'node:crypto'
import { SettlementEventType, type Wallet } from '@arkade-os/sdk'

export function delayRegistrationThroughBatchStart(provider: Wallet['arkProvider'], reason: string) {
  const stop = new AbortController()
  let releaseReply!: () => void, observerStopped!: () => void, matchBatch!: () => void
  const replyHeld = new Promise<void>(resolve => { releaseReply = resolve })
  const firstWaitDone = new Promise<void>(resolve => { observerStopped = resolve })
  const batchStarted = new Promise<void>(resolve => { matchBatch = resolve })
  let acceptedId: string | undefined
  const events = provider.getEventStream.bind(provider)
  const subscription = jest.spyOn(provider, 'getEventStream').mockImplementationOnce((...args) => {
    const stream = events(...args)
    const next = stream.next.bind(stream)
    stream.next = async () => {
      const result = await next()
      if (!result.done && result.value.type === SettlementEventType.BatchStarted) {
        await firstWaitDone
        if (acceptedId && result.value.intentIdHashes.includes(createHash('sha256').update(acceptedId).digest('hex'))) matchBatch()
      }
      return result
    }
    return stream
  })
  const register = provider.registerIntent.bind(provider)
  const submitted = jest.spyOn(provider, 'registerIntent').mockImplementationOnce(async intent => {
    const id = acceptedId = await register(intent)
    stop.abort(new Error(reason))
    await replyHeld
    return id
  })
  return {
    signal: stop.signal,
    submitted,
    subscription,
    async deliverAfterBatchStart() {
      observerStopped()
      let watchdog: ReturnType<typeof setTimeout> | undefined
      const missing = new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error('Original renewal stream missed BatchStarted while the reply was held')), 20_000)
      })
      try {
        await Promise.race([batchStarted, missing])
        releaseReply()
        return await submitted.mock.results[0].value as string
      } finally { clearTimeout(watchdog) }
    },
    close() {
      observerStopped()
      releaseReply()
      subscription.mockRestore()
      submitted.mockRestore()
    },
  }
}
