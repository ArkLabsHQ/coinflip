import { Transaction } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { createOrderSourceReader, createPoolTransactionReader } from 'arkade-coinflip/dist/pool-transactions.js'

const script = hex.decode('5120' + '99'.repeat(32))
const sources = new Map(Array.from({ length: 65 }, (_, i) => {
  const tx = new Transaction({ version: 3 })
  tx.addInput({ txid: (i + 1).toString(16).padStart(64, '0'), index: 0, witnessUtxo: { script, amount: 500n } })
  tx.addOutput({ script, amount: 500n })
  return [tx.id, base64.encode(tx.toPSBT())] as const
}))
const ids = [...sources.keys()]
const queue = 'wager-admission:' + hex.encode(script)

it.each([0, 15, 31, 32, 64])('isolates one unavailable source at position %i and retries it on the next scan', async offset => {
  const refused = ids[offset]
  let offline = true
  const getVirtualTxs = jest.fn(async (group: string[]) => {
    if (offline && group.includes(refused)) throw new Error('one unavailable source')
    return { txs: group.map(id => sources.get(id)!).reverse() }
  })
  const read = createOrderSourceReader({ getVirtualTxs }, queue)
  const rows = await Promise.all(ids.map(read))
  expect(rows.map(tx => tx?.id)).toEqual(ids.map(id => id === refused ? undefined : id))
  expect(getVirtualTxs.mock.calls.length).toBeLessThanOrEqual(13)
  expect(getVirtualTxs.mock.calls.every(([group]) => group.length <= 32)).toBe(true)
  offline = false
  expect((await read(refused))?.id).toBe(refused)
})

it('covers every healthy row across two failed pages while a second queue scans the same indexer', async () => {
  const pages = ids.slice(0, 64)
  const refused = new Set([0, 31, 32, 63].map(i => pages[i]))
  const otherQueue = 'wager-refund:' + hex.encode(script)
  let singles = 0, peakSingles = 0
  const getVirtualTxs = jest.fn(async (group: string[]) => {
    if (group.length > 1) {
      if (group.some(id => refused.has(id))) throw new Error('failed page')
      return { txs: group.map(id => sources.get(id)!) }
    }
    peakSingles = Math.max(peakSingles, ++singles)
    try {
      await Promise.resolve()
      if (refused.has(group[0])) throw new Error('unavailable source')
      return { txs: [sources.get(group[0])!] }
    } finally { singles-- }
  })
  const indexer = { getVirtualTxs }
  const recovered = new Set<string>()
  for (let phase = 0; phase < 8; phase++) {
    // Independent queues can poll at different rates.
    if (phase % 2 === 0) await Promise.all(pages.slice(0, 32).map(createOrderSourceReader(indexer, otherQueue)))
    getVirtualTxs.mockClear()
    const rows = await Promise.all(pages.map(createOrderSourceReader(indexer, queue)))
    expect(rows.map(tx => tx?.id)).toEqual(pages.map((id, i) =>
      !refused.has(id) && Math.floor((i % 32) / 4) === phase ? id : undefined))
    for (const tx of rows) if (tx) recovered.add(tx.id)
    expect(getVirtualTxs).toHaveBeenCalledTimes(14)
  }
  expect(peakSingles).toBe(4)
  expect(recovered).toEqual(new Set(pages.filter(id => !refused.has(id))))
  const wrapped = await Promise.all(pages.slice(0, 32).map(createOrderSourceReader(indexer, queue)))
  expect(wrapped.map(tx => tx?.id).filter(Boolean)).toEqual(pages.slice(1, 4))
  const other = await Promise.all(pages.slice(0, 32).map(createOrderSourceReader(indexer, otherQueue)))
  expect(other.map(tx => tx?.id).filter(Boolean)).toEqual(pages.slice(16, 20))
})

it('bounds requests on a full outage and skips a singleton already refused during bisection', async () => {
  const getVirtualTxs = jest.fn(async (_group: string[]): Promise<{ txs: string[] }> => { throw new Error('offline') })
  const indexer = { getVirtualTxs }
  const read = createOrderSourceReader(indexer, queue)
  expect((await Promise.all(ids.slice(0, 32).map(read))).every(tx => !tx)).toBe(true)
  expect(getVirtualTxs.mock.calls.map(([group]) => group.length)).toEqual([32, 16, 16, 1, 1, 1, 1])
  getVirtualTxs.mockClear()
  const short = ids.slice(0, 3)
  expect(await Promise.all(short.map(createOrderSourceReader(indexer, 'liquidity:' + hex.encode(script)))))
    .toEqual([undefined, undefined, undefined])
  expect(getVirtualTxs.mock.calls.map(([group]) => group)).toEqual([short, short.slice(0, 2), [short[2]], [short[0]], [short[1]]])
})

it('skips ambiguous sources only in discovery and still rejects incomplete transaction history', async () => {
  const [a, b, c, unrelated] = ids
  const getVirtualTxs = jest.fn(async () => ({
    txs: [sources.get(b)!, 'malformed', sources.get(a)!, sources.get(a)!, sources.get(unrelated)!],
  }))
  const read = createOrderSourceReader({ getVirtualTxs }, queue)
  expect((await Promise.all([a, b, c].map(read))).map(tx => tx?.id)).toEqual([undefined, b, undefined])
  expect(getVirtualTxs).toHaveBeenCalledTimes(1)
  await expect(createPoolTransactionReader({ getVirtualTxs }).requireAll([a, b, c])).rejects.toThrow()
})
