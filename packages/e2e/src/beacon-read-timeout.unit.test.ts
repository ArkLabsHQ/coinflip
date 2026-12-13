import express from 'express'
import request from 'supertest'
import { createBeaconRoutes } from 'arkade-coinflip-server'

const orderTxid = 'ab'.repeat(32)
const reads = [
  ['/api/beacon', 'state', 4000, 'Beacon table is unavailable', { status: 'ready' }],
  ['/api/beacon/activity', 'activity', 6000, 'Pool history is incomplete. Retry after the index updates.', { events: [] }],
  ['/api/beacon/retirement', 'retirement', 6000, 'Pool retirement has not been verified', { equitySats: '0' }],
  ['/api/beacon/receipts/' + orderTxid.toUpperCase(), 'receipt', 6000, 'Receipt lookup is unavailable', { status: 'pending' }],
] as const

it.each(reads)('%s times out a stalled response and serves the read when it finishes', async (url, method, deadline, error, body) => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
  try {
    let start!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    let finish!: (value: typeof body) => void
    const read = new Promise<typeof body>(resolve => { finish = resolve })
    const beacon = { state: jest.fn(), activity: jest.fn(), retirement: jest.fn(), receipt: jest.fn() }
    beacon[method].mockImplementation(() => {
      start()
      return read
    })
    const app = express().use(createBeaconRoutes(beacon))
    const stalled = request(app).get(url).expect(503, { error }).expect('Cache-Control', 'no-store').then(result => result)
    await started
    await jest.advanceTimersByTimeAsync(deadline)
    await stalled
    expect(beacon[method]).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)

    finish(body)
    await request(app).get(url).expect(200, body).expect('Cache-Control', 'no-store')
    expect(jest.getTimerCount()).toBe(0)
    if (method === 'receipt') expect(beacon.receipt).toHaveBeenLastCalledWith(orderTxid)
  } finally { jest.useRealTimers() }
})
