import { afterEach, expect, it, vi } from 'vitest'
import type { Wallet } from '@arkade-os/sdk'
import { displayOperatorInfo } from './displayOperator'

afterEach(() => { vi.useRealTimers() })

it('shares operator metadata only for the same wallet and refreshes on demand or after a minute', async () => {
  vi.useFakeTimers()
  const getOperatorInfo = vi.fn().mockResolvedValue({})
  const wallet = { getOperatorInfo } as unknown as Wallet
  const initial = displayOperatorInfo(wallet)
  expect(displayOperatorInfo(wallet)).toBe(initial)
  await initial
  vi.advanceTimersByTime(59_999)
  expect(displayOperatorInfo(wallet)).toBe(initial)
  await displayOperatorInfo({ ...wallet } as Wallet)
  vi.advanceTimersByTime(1)
  expect(displayOperatorInfo(wallet)).not.toBe(initial)
  await displayOperatorInfo(wallet, true)
  expect(getOperatorInfo).toHaveBeenCalledTimes(4)
  expect(getOperatorInfo).toHaveBeenCalledWith({ requireLive: true })
})

it('drops failed reads without evicting a newer successful refresh', async () => {
  const slow = Promise.withResolvers<unknown>()
  const getOperatorInfo = vi.fn().mockRejectedValueOnce(new Error('offline'))
    .mockReturnValueOnce(slow.promise).mockResolvedValue({})
  const wallet = { getOperatorInfo } as unknown as Wallet
  await expect(displayOperatorInfo(wallet)).rejects.toThrow('offline')
  const previous = displayOperatorInfo(wallet)
  const latest = displayOperatorInfo(wallet, true)
  slow.reject(new Error('late'))
  await expect(previous).rejects.toThrow('late')
  expect(displayOperatorInfo(wallet)).toBe(latest)
})
