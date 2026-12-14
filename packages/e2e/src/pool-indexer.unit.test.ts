import { createServer, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { PoolIndexer } from 'arkade-coinflip/dist/pool-indexer.js'
import { createPoolInputReader } from 'arkade-coinflip/dist/pool-transactions.js'

it('batches exact input outpoints across receipts and reads fresh spends on the next pass', async () => {
  const indexer = new PoolIndexer('http://127.0.0.1:1')
  const ids = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(64, '0'))
  const points = ids.flatMap(txid => [{ txid, vout: 0 }, { txid, vout: 1 }])
  const lookup = jest.spyOn(indexer, 'getVtxos')
  const response = (vtxos: typeof points) => ({ vtxos } as Awaited<ReturnType<typeof indexer.getVtxos>>)
  lookup.mockResolvedValueOnce(response(points.filter(p => p.vout === 0).reverse()))
    .mockResolvedValueOnce(response(points.filter(p => p.vout === 1).reverse()))
  const read = createPoolInputReader(indexer)
  expect(await Promise.all(points.map(read))).toEqual(points)
  expect(lookup).toHaveBeenCalledTimes(2)
  for (const [vout, [query]] of lookup.mock.calls.entries()) {
    expect(query).toEqual({ outpoints: ids.map(txid => ({ txid, vout })), spendableOnly: false })
  }
  lookup.mockResolvedValueOnce(response([points[1]]))
  expect(await read(points[0])).toBeUndefined()
  lookup.mockResolvedValueOnce(response([points[0], points[0]]))
  await expect(read(points[0])).rejects.toThrow()
})

it.each(['headers', 'body'])('rechecks the same outpoint after a stall reading HTTP %s', async stage => {
  const requests: string[] = []
  const pending: ServerResponse[] = []
  const server = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url)
    if (requests.length > 2) return res.end('{"vtxos":[]}')
    if (stage === 'body') res.write('{"vtxos":')
    pending.push(res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const indexer = new PoolIndexer('http://127.0.0.1:' + (server.address() as AddressInfo).port)
  const opts = { outpoints: [{ txid: '12'.repeat(32), vout: 0 }] }
  const clock = jest.spyOn(performance, 'now').mockReturnValue(10)
  const start = () => indexer.getVtxos(opts)
  const accepted = once(server, 'request')
  const first = start(), joined = start()
  let retry: ReturnType<typeof start> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Retry joined the stalled HTTP request')), 2_500)
  })
  try {
    await Promise.race([accepted, deadline])
    expect(requests).toHaveLength(1)
    clock.mockReturnValue(4010)
    const next = once(server, 'request')
    retry = start()
    await Promise.race([next, deadline])
    clock.mockReturnValue(12010)
    const recovered = await Promise.race([start(), deadline])
    expect(recovered.vtxos).toEqual([])
    expect(requests).toHaveLength(3)
    expect(new Set(requests).size).toBe(1)
    expect(requests[0]).toMatch(/^GET \/v1\/indexer\/vtxos\?/)
    expect(pending).toHaveLength(2)
    for (const res of pending.reverse()) res.end(stage === 'body' ? '[]}' : '{"vtxos":[]}')
    const results = await Promise.all([first, joined, retry])
    expect(results[0]).not.toBe(results[1])
    expect(requests).toHaveLength(3)
  } finally {
    clearTimeout(timer)
    clock.mockRestore()
    for (const res of pending) if (!res.writableEnded) res.end(stage === 'body' ? '[]}' : '{"vtxos":[]}')
    await Promise.allSettled([first, joined, retry])
    server.close()
    server.closeAllConnections()
  }
})
