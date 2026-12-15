import { afterEach, describe, expect, it, vi } from 'vitest'
import { readWagerHistory, rememberWager, wagerHistoryKey } from './wagerHistory'

const owner = 'aa'.repeat(32)
const key = 'coinflip:beacon-order:v1:regtest:' + owner + ':lane:elastic'
const historyKey = wagerHistoryKey(key)
const order = (value: number) => value.toString(16).padStart(64, '0')

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('saved wager IDs', () => {
  it('scopes history to the wallet and network without touching the funding journal', () => {
    const otherWallet = key.replace(owner, 'bb'.repeat(32))
    const otherNetwork = key.replace('regtest', 'mutinynet')
    localStorage.setItem(key, 'journal')
    expect(rememberWager(key, order(1))).toBe(true)
    expect(rememberWager(otherWallet, order(2))).toBe(true)
    expect(rememberWager(otherNetwork, order(3))).toBe(true)
    expect(readWagerHistory(key)).toEqual([order(1)])
    expect(readWagerHistory(otherWallet)).toEqual([order(2)])
    expect(readWagerHistory(otherNetwork)).toEqual([order(3)])
    expect(localStorage.getItem(historyKey)).toBe(JSON.stringify([order(1)]))
    expect(localStorage.getItem(key)).toBe('journal')
  })

  it('retains the latest 12 distinct IDs and promotes an old ID when remembered again', () => {
    for (let value = 1; value <= 14; value++) {
      expect(rememberWager(key, order(value))).toBe(true)
    }
    expect(readWagerHistory(key)).toEqual(Array.from({ length: 12 }, (_, slot) => order(14 - slot)))
    expect(rememberWager(key, order(10))).toBe(true)
    expect(readWagerHistory(key)).toEqual([10, 14, 13, 12, 11, 9, 8, 7, 6, 5, 4, 3].map(order))
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    expect(rememberWager(key, order(10))).toBe(true)
    expect(setItem).not.toHaveBeenCalled()
  })

  it.each([
    '',
    '[',
    'null',
    JSON.stringify({ orders: [order(1)] }),
    JSON.stringify([42]),
    JSON.stringify([order(10).toUpperCase()]),
    JSON.stringify([order(1), order(1)]),
    JSON.stringify(Array.from({ length: 13 }, (_, index) => order(index))),
    '[' + ' '.repeat(4096) + ']',
  ])('preserves malformed or oversized history %#', raw => {
    localStorage.setItem(historyKey, raw)
    expect(readWagerHistory(key)).toEqual([])
    expect(rememberWager(key, order(2))).toBe(false)
    expect(localStorage.getItem(historyKey)).toBe(raw)
  })

  it('rejects invalid IDs without creating a history record', () => {
    for (const id of ['a'.repeat(63), 'F'.repeat(64), 'g'.repeat(64), '0'.repeat(64) + '\n']) {
      expect(rememberWager(key, id)).toBe(false)
    }
    expect(localStorage.getItem(historyKey)).toBeNull()
  })

  it('handles unavailable storage, failed reads and quota errors', () => {
    expect(rememberWager(key, order(1))).toBe(true)
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage disabled') })
    expect(readWagerHistory(key)).toEqual([])
    expect(rememberWager(key, order(2))).toBe(false)
    getItem.mockRestore()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => { throw new Error('Quota exceeded') })
    expect(rememberWager(key, order(2))).toBe(false)
    expect(readWagerHistory(key)).toEqual([order(1)])
    vi.stubGlobal('localStorage', undefined)
    expect(readWagerHistory(key)).toEqual([])
    expect(rememberWager(key, order(2))).toBe(false)
  })
})
