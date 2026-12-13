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

it.each([0, 15, 31, 32, 64])('isolates one unavailable source at position %i and retries it on the next scan', async offset => {
  const refused = ids[offset]
  let offline = true
  const getVirtualTxs = jest.fn(async (group: string[]) => {
    if (offline && group.includes(refused)) throw new Error('one unavailable source')
    return { txs: group.map(id => sources.get(id)!).reverse() }
  })
  const read = createOrderSourceReader({ getVirtualTxs })
  const rows = await Promise.all(ids.map(read))
  expect(rows.map(tx => tx?.id)).toEqual(ids.map(id => id === refused ? undefined : id))
  expect(getVirtualTxs.mock.calls.length).toBeLessThanOrEqual(13)
  expect(getVirtualTxs.mock.calls.every(([group]) => group.length <= 32)).toBe(true)
  offline = false
  expect((await read(refused))?.id).toBe(refused)
})

it('stops splitting a failed page when both halves are unavailable', async () => {
  const getVirtualTxs = jest.fn(async (_group: string[]): Promise<{ txs: string[] }> => { throw new Error('offline') })
  const read = createOrderSourceReader({ getVirtualTxs })
  expect((await Promise.all(ids.slice(0, 32).map(read))).every(tx => !tx)).toBe(true)
  expect(getVirtualTxs.mock.calls.map(([group]) => group.length)).toEqual([32, 16, 16])
})

it('skips ambiguous sources only in discovery and still rejects incomplete transaction history', async () => {
  const [a, b, c, unrelated] = ids
  const getVirtualTxs = jest.fn(async () => ({
    txs: [sources.get(b)!, 'malformed', sources.get(a)!, sources.get(a)!, sources.get(unrelated)!],
  }))
  const read = createOrderSourceReader({ getVirtualTxs })
  expect((await Promise.all([a, b, c].map(read))).map(tx => tx?.id)).toEqual([undefined, b, undefined])
  expect(getVirtualTxs).toHaveBeenCalledTimes(1)
  await expect(createPoolTransactionReader({ getVirtualTxs }).requireAll([a, b, c])).rejects.toThrow()
})
