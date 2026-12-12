import { deriveQuicknetDraw } from '@arkade-os/spellbook/quicknet'
import { hex } from '@scure/base'

export interface DuelRoom {
  id: string
  host: string
  guest: string | null
  side: 0 | 1
  round: number | null
  expiresAt: number
}

const isNonce = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)

// This public pseudonym has no authority over a wallet or any funds.
export function duelPlayer() {
  const key = 'coinflip:duel:v1'
  const fresh = () => hex.encode(crypto.getRandomValues(new Uint8Array(16)))
  try {
    const saved = sessionStorage.getItem(key)
    if (isNonce(saved)) return saved
    const id = fresh()
    sessionStorage.setItem(key, id)
    return id
  } catch { return fresh() }
}

export function readDuel(value: unknown, id?: string, prior?: DuelRoom): DuelRoom {
  const next = value as DuelRoom
  if (!isNonce(next?.id) || (id && next.id !== id) || !isNonce(next.host) ||
      (next.side !== 0 && next.side !== 1) || !Number.isSafeInteger(next.expiresAt) ||
      (next.guest === null ? next.round !== null : !isNonce(next.guest) || next.guest === next.host ||
        !Number.isSafeInteger(next.round) || !next.round || next.round < 1)) {
    throw new Error('Invalid duel')
  }
  if (prior && (next.id !== prior.id || next.host !== prior.host || next.side !== prior.side ||
      (prior.guest && (prior.guest !== next.guest || prior.round !== next.round)))) {
    throw new Error('Duel terms changed')
  }
  return next
}

// Caller must first verify the signature against the exact round committed on join.
export function duelSide(room: DuelRoom, signature: string) {
  if (!room.guest || !room.round) throw new Error('Missing opponent')
  const ticket = hex.decode(room.id + room.host + room.guest)
  return deriveQuicknetDraw(signature, new TextEncoder().encode('coinflip/duel/v1'), ticket, room.side)[0] % 2
}
