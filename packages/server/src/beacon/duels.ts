import { randomBytes } from 'node:crypto'
import { futureRound } from '@arkade-os/spellbook/quicknet'
import express, { type ErrorRequestHandler } from 'express'

interface DuelRoom {
  id: string
  host: string
  guest: string | null
  side: 0 | 1
  round: number | null
  expiresAt: number
}

const nonce = /^[a-f0-9]{32}$/
const ttl = 15 * 60_000
const creationWindow = 60_000
const invitationsPerWindow = 5

const invalidBody: ErrorRequestHandler = (error, _req, res, next) => {
  const { status } = error
  if (status !== 400 && status !== 413 && status !== 415) return next(error)
  res.status(status).json({ error: 'Send a small JSON body.' })
}

export function createDuelRoutes(maxRooms = 2048): express.Router {
  const router = express.Router()
  const invitations = new Map<string, { startedAt: number; room: DuelRoom }>()
  const body = express.json({ limit: 256, inflate: false })
  const prefix = '/api/duels'

  router.use(prefix, (_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })

  function invitation(id: string, now: number) {
    const entry = invitations.get(id)
    if (!entry || entry.room.expiresAt > now) return entry
    invitations.delete(id)
    return undefined
  }

  router.post(prefix, body, (req, res) => {
    const { player, side } = req.body ?? {}
    if (typeof player !== 'string' || !nonce.test(player) || (side !== 0 && side !== 1)) {
      res.status(400).json({ error: 'Invalid player or coin side.' })
      return
    }

    const now = Date.now()
    let recent = 0
    for (const id of invitations.keys()) {
      const entry = invitation(id, now)
      if (entry?.room.host === player && now - entry.startedAt < creationWindow) recent++
    }
    if (recent >= invitationsPerWindow) {
      res.set('Retry-After', '60').status(429).json({ error: 'Give it a minute before creating another invite.' })
      return
    }
    if (invitations.size >= maxRooms) {
      res.status(503).json({ error: 'All duel rooms are in use. Try again shortly.' })
      return
    }

    let id: string
    do { id = randomBytes(16).toString('hex') } while (invitations.has(id))
    const room: DuelRoom = { id, host: player, guest: null, side, round: null, expiresAt: now + ttl }
    invitations.set(id, { startedAt: now, room })
    res.status(201).json(room)
  })

  router.get(`${prefix}/:id`, (req, res) => {
    const { id } = req.params
    if (!nonce.test(id)) {
      res.status(400).json({ error: 'Invalid invitation.' })
      return
    }
    const entry = invitation(id, Date.now())
    if (!entry) {
      res.status(404).json({ error: 'This invitation has expired or could not be found.' })
      return
    }
    res.json(entry.room)
  })

  router.post(`${prefix}/:id/join`, body, (req, res) => {
    const { id } = req.params
    const { player } = req.body ?? {}
    if (!nonce.test(id) || typeof player !== 'string' || !nonce.test(player)) {
      res.status(400).json({ error: 'Invalid invitation or player.' })
      return
    }
    const now = Date.now()
    const entry = invitation(id, now)
    if (!entry) {
      res.status(404).json({ error: 'This invitation has expired or could not be found.' })
      return
    }
    const { room } = entry
    if (room.host === player || (room.guest !== null && room.guest !== player)) {
      res.status(409).json({ error: room.host === player ? 'Send the invitation to a different player.' : 'The guest seat is taken.' })
      return
    }
    if (room.guest === null) {
      entry.room = { ...room, guest: player, round: futureRound(Math.floor(now / 1000), 3), expiresAt: now + ttl }
    }
    res.json(entry.room)
  })

  router.use(invalidBody)
  return router
}
