import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { useBoardingConfirmation } from './useBoardingConfirmation'

describe('Boarding confirmations in the wallet drawer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('only reads while a confirmation is pending, backing off on transient failures', async () => {
    const pending = ref(false)
    const refresh = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
    const scope = effectScope()
    scope.run(() => useBoardingConfirmation(() => pending.value, refresh))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(refresh).not.toHaveBeenCalled()
    pending.value = true
    await nextTick()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(refresh).toHaveBeenCalledTimes(2)
    pending.value = false
    await nextTick()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(refresh).toHaveBeenCalledTimes(2)
    scope.stop()
  })

  it('avoids overlapping reads and drops the timer when the drawer unmounts mid-read', async () => {
    const read = Promise.withResolvers<void>()
    const refresh = vi.fn(() => read.promise)
    const scope = effectScope()
    scope.run(() => useBoardingConfirmation(() => true, refresh))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(refresh).toHaveBeenCalledOnce()
    scope.stop()
    read.resolve()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(refresh).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})
