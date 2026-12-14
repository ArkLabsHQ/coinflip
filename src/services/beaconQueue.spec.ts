import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextReceiptCheckMs, scanBeaconQueue, scanBeaconRefund, shouldAssistQueue } from './beaconQueue'

const originalVault = { network: 'regtest', controlAssetId: '11'.repeat(34) } as const
const arcadeVault = { ...originalVault, controlAssetId: '22'.repeat(34) }
const start = 10_000

function installLocks() {
  const held = new Set<string>()
  const request = vi.fn(async (name: string, options: LockOptions, callback: LockGrantedCallback<unknown>) => {
    expect(options.ifAvailable).toBe(true)
    if (held.has(name)) return callback(null)
    held.add(name)
    try { return await callback({ name, mode: 'exclusive' }) } finally { held.delete(name) }
  })
  vi.stubGlobal('navigator', { locks: { request } })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('Receipt polling', () => {
  it('leaves time for a published draw to settle while preserving independent wallet assistance', () => {
    const round = start + 7_000
    expect(shouldAssistQueue(start, undefined, start + 3_499)).toBe(false)
    expect(shouldAssistQueue(start, undefined, start + 3_500)).toBe(true)
    expect(shouldAssistQueue(start, round, round + 1_999)).toBe(false)
    expect(shouldAssistQueue(start, round, round + 2_000)).toBe(true)
    expect(shouldAssistQueue(round + 2_000, round, round + 3_000)).toBe(false)
    expect(shouldAssistQueue(round + 2_000, round, round + 5_500)).toBe(true)
  })

  it('checks quickly around admission and the real draw time, backing off for a busy queue', () => {
    expect(nextReceiptCheckMs(start, undefined, start)).toBe(350)
    expect(nextReceiptCheckMs(start, undefined, start + 5_000)).toBe(350)
    expect(nextReceiptCheckMs(start, undefined, start + 7_000)).toBe(1_000)
    const round = start + 8_000
    expect(nextReceiptCheckMs(start, round, start)).toBe(3_500)
    expect(nextReceiptCheckMs(start, round, start + 6_000)).toBe(2_150)
    expect(nextReceiptCheckMs(start, round, round + 400)).toBe(450)
    expect(nextReceiptCheckMs(start, round, round + 4_000)).toBe(1_000)
  })
})

describe('Beacon browser queue scans', () => {
  it('holds one refund across tabs while allowing a different refund and the same vault to advance', async () => {
    installLocks()
    vi.resetModules()
    const otherTab = await import('./beaconQueue')
    const held = Promise.withResolvers<string>()
    const first = vi.fn(() => held.promise)
    const other = vi.fn(async () => 'second')
    const batch = vi.fn(async () => undefined)
    const firstOrder = '11'.repeat(32), secondOrder = '22'.repeat(32)
    const pending = scanBeaconRefund(arcadeVault, firstOrder, first)

    await expect(otherTab.scanBeaconRefund(arcadeVault, firstOrder, other)).resolves.toBeUndefined()
    expect(other).not.toHaveBeenCalled()
    await expect(otherTab.scanBeaconRefund(arcadeVault, secondOrder, other)).resolves.toBe('second')
    await otherTab.scanBeaconQueue(arcadeVault, batch)
    expect(batch).toHaveBeenCalledOnce()

    held.resolve('first')
    await expect(pending).resolves.toBe('first')
    await expect(otherTab.scanBeaconRefund(arcadeVault, firstOrder, other)).resolves.toBe('second')
    expect(first).toHaveBeenCalledOnce()
  })

  it('coalesces overlapping and staggered scans across tabs while allowing a different vault to advance', async () => {
    installLocks()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    vi.resetModules()
    const otherTab = (await import('./beaconQueue')).scanBeaconQueue
    const inFlight = Promise.withResolvers<void>()
    const first = vi.fn(() => inFlight.promise)
    const peer = vi.fn(async () => undefined)
    const otherVault = vi.fn(async () => undefined)
    const scan = scanBeaconQueue(originalVault, first)

    await otherTab(originalVault, peer)
    await otherTab(arcadeVault, otherVault)
    expect(first).toHaveBeenCalledOnce()
    expect(peer).not.toHaveBeenCalled()
    expect(otherVault).toHaveBeenCalledOnce()

    inFlight.resolve()
    await scan
    clock.mockReturnValue(start + 3499)
    await otherTab(originalVault, peer)
    expect(peer).not.toHaveBeenCalled()
    clock.mockReturnValue(start + 3500)
    await otherTab(originalVault, peer)
    expect(peer).toHaveBeenCalledOnce()
  })

  it('releases the vault lock after a scan fails and retries after the cooldown', async () => {
    installLocks()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    const retry = vi.fn(async () => undefined)
    await expect(scanBeaconQueue(originalVault, async () => {
      throw new Error('indexer unavailable')
    })).rejects.toThrow('indexer unavailable')

    await scanBeaconQueue(originalVault, retry)
    expect(retry).not.toHaveBeenCalled()
    clock.mockReturnValue(start + 3500)
    await scanBeaconQueue(originalVault, retry)
    expect(retry).toHaveBeenCalledOnce()
  })

  it('keeps one scan in flight in a page without Web Locks or storage', async () => {
    vi.stubGlobal('navigator', {})
    const storageUnavailable = () => { throw new DOMException('Storage unavailable', 'SecurityError') }
    vi.stubGlobal('localStorage', { getItem: storageUnavailable, setItem: storageUnavailable })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    const inFlight = Promise.withResolvers<void>()
    const peer = vi.fn(async () => undefined)
    const scan = scanBeaconQueue(originalVault, () => inFlight.promise)

    clock.mockReturnValue(start + 3500)
    await scanBeaconQueue(originalVault, peer)
    expect(peer).not.toHaveBeenCalled()
    inFlight.resolve()
    await scan
    await scanBeaconQueue(originalVault, peer)
    expect(peer).toHaveBeenCalledOnce()
  })
})
