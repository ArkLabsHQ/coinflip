import { futureRound } from '@arkade-os/spellbook/quicknet'
import { createDuelRoutes } from 'arkade-coinflip-server/dist/beacon/duels.js'
import express from 'express'
import request from 'supertest'

const start = 1_800_000_000_000
const ttl = 15 * 60_000
const host = 'aa'.repeat(16)
const guest = 'bb'.repeat(16)
const other = 'cc'.repeat(16)

function serve(maxRooms?: number) {
  const app = express().use(createDuelRoutes(maxRooms))
  const api = request(app)
  return {
    api,
    create: (player = host, side = 0) => api.post('/api/duels').send({ player, side }),
    view: (id: string) => api.get(`/api/duels/${id}`),
    join: (id: string, player = guest) => api.post(`/api/duels/${id}/join`).send({ player }),
  }
}

describe('practice coin duels', () => {
  let time: jest.SpyInstance
  beforeEach(() => { time = jest.spyOn(Date, 'now').mockReturnValue(start) })
  afterEach(() => time.mockRestore())

  it('creates an invitation and commits both seats to the same future round when the guest joins', async () => {
    const { create, view, join } = serve()
    const { body: waiting } = await create(host, 1).expect(201).expect('Cache-Control', 'no-store')
    const { id } = waiting
    expect(id).toMatch(/^[a-f0-9]{32}$/)
    expect(waiting).toEqual({ id, host, guest: null, side: 1, round: null, expiresAt: start + ttl })
    await view(id).expect(200).expect('Cache-Control', 'no-store').expect(waiting)
    await join(id, host).expect(409)
    const joinedAt = start + 2_500
    time.mockReturnValue(joinedAt)
    const drawn = { ...waiting, guest, round: futureRound(Math.floor(joinedAt / 1000), 3), expiresAt: joinedAt + ttl }
    await join(id).expect(200).expect('Cache-Control', 'no-store').expect(drawn)
    time.mockReturnValue(joinedAt + 5000)
    await join(id).expect(200).expect(drawn)
    await join(id, other).expect(409)
    await view(id).expect(200).expect(drawn)
  })

  it('assigns the guest seat only once when two browsers join concurrently', async () => {
    const { create, view, join } = serve()
    const { body: { id } } = await create().expect(201)
    const responses = await Promise.all([join(id, guest), join(id, other)])
    expect(responses.map(response => response.status).sort()).toEqual([200, 409])
    await view(id).expect(200).expect(responses.find(response => response.status === 200)!.body)
  })

  it('rejects invalid IDs, malformed JSON and oversize bodies before allocating a room', async () => {
    const { api, create, view, join } = serve(1)
    await create(host.toUpperCase()).expect(400).expect('Cache-Control', 'no-store')
    await create(host, 2).expect(400)
    await view('invalid').expect(400)
    await join('invalid').expect(400)
    await join(host, '').expect(400)
    await api.post('/api/duels').type('json').send('{').expect(400).expect('Content-Type', /json/)
    await api.post('/api/duels').type('json').send({ player: host, side: 0, padding: 'x'.repeat(256) })
      .expect(413).expect('Content-Type', /json/)
    await create().expect(201)
  })

  it('expires waiting and matched rooms, reclaims capacity and leaves no live room behind', async () => {
    const { create, view, join } = serve(2)
    const { body: waiting } = await create().expect(201)
    const { body: matched } = await create(other).expect(201)
    await create(guest).expect(503)
    const joinedAt = start + 2_500
    time.mockReturnValue(joinedAt)
    await join(matched.id).expect(200)
    time.mockReturnValue(start + ttl)
    await create(guest).expect(201)
    await view(waiting.id).expect(404).expect('Cache-Control', 'no-store')
    await join(waiting.id).expect(404)
    await view(matched.id).expect(200)
    time.mockReturnValue(joinedAt + ttl)
    await view(matched.id).expect(404)
    await create().expect(201)
  })

  it('throttles repeated invites for one host without applying the quota to the guest', async () => {
    const { create } = serve()
    for (let count = 0; count < 5; count++) await create().expect(201)
    await create().expect(429).expect('Retry-After', '60')
    await create(guest).expect(201)
    time.mockReturnValue(start + 60_000)
    await create().expect(201)
  })
})
