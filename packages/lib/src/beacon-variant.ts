import { decodeBeaconTicket, BEACON_TICKET_SIZE } from '@arkade-os/spellbook/beacon-order'
import { hex } from '@scure/base'
import { MIN_STAKE } from './beacon-ticket'

/** A presentation of an existing threshold ticket. Only the code determines its payout. */
export type ArcadeVariant = { game: 'slots' | 'wheel' | 'lottery'; wins: number; start: number }

export function sameVariant(a?: ArcadeVariant, b?: ArcadeVariant) {
  return a?.game === b?.game && a?.wins === b?.wins && a?.start === b?.start
}

const magic = [0x43, 0x46, 0x31] // CF1
const gameBytes = { slots: 0x40, wheel: 0x80, lottery: 0xc0 } as const
const gamesByByte = ['slots', 'wheel', 'lottery'] as const

function eligible(variant: ArcadeVariant) {
  const { game, wins, start } = variant
  if (!Number.isInteger(start) || start < 0) return false
  switch (game) {
    case 'slots': return start === 0 && (wins === 16 || wins === 40)
    case 'wheel': return start < 8 && (wins === 16 || wins === 32)
    case 'lottery': return start < 64 && (wins === 4 || wins === 8 || wins === 16 || wins === 32)
    default: return false
  }
}

export function variantCode(variant: ArcadeVariant): number {
  if (!variant || typeof variant !== 'object' || !eligible(variant)) throw new RangeError('Invalid Arcade variant')
  return 64 + variant.wins
}

/** Reserve the first four bytes for the presentation and retain 96 random bits. */
export function variantTicketId(id: Uint8Array, variant: ArcadeVariant): Uint8Array {
  variantCode(variant)
  if (!(id instanceof Uint8Array) || id.length !== 16) throw new RangeError('Invalid Arcade ticket ID')
  const tagged = Uint8Array.from(id)
  tagged.set(magic)
  tagged[3] = gameBytes[variant.game] | variant.start
  return tagged
}

/** Decode the presentation from the committed ticket, independent of any reported game label. */
export function ticketVariant(code: number, ticket: Uint8Array | string): ArcadeVariant | undefined {
  try {
    if (typeof ticket === 'string' && (ticket.length !== 2 * BEACON_TICKET_SIZE || !/^[a-f0-9]+$/i.test(ticket))) return
    const stored = decodeBeaconTicket(typeof ticket === 'string' ? hex.decode(ticket) : ticket)
    if (stored.code !== code || stored.stakeSats < MIN_STAKE || stored.stakeSats > 1_000_000) return
    if (!magic.every((byte, i) => stored.id[i] === byte)) return
    const flag = stored.id[3]
    const game = gamesByByte[(flag >> 6) - 1]
    if (game === undefined) return
    const variant = { game, start: flag & 63, wins: code - 64 }
    if (eligible(variant)) return variant
  } catch { /* Older and malformed tickets have no variant. */ }
}

function slotPermutation(anyPair: boolean) {
  const winners: number[] = [], others: number[] = []
  for (let roll = 0; roll < 64; roll++) {
    const first = roll >> 4, second = (roll >> 2) & 3, third = roll & 3
    if (first === second || (anyPair && (first === third || second === third))) winners.push(roll)
    else others.push(roll)
  }
  return [...winners, ...others]
}

const slotPairs = slotPermutation(false)
const slotAnyPair = slotPermutation(true)

/** Permute the 64 outcomes so the displayed win predicate agrees with the threshold. */
export function variantRoll(variant: ArcadeVariant | undefined, roll: number): number {
  if (!Number.isInteger(roll) || roll < 0 || roll >= 64) throw new RangeError('Invalid draw')
  if (!variant) return roll
  variantCode(variant)
  switch (variant.game) {
    case 'slots': return (variant.wins === 16 ? slotPairs : slotAnyPair)[roll]
    case 'wheel': return (roll % 8) * 8 + ((Math.floor(roll / 8) + variant.start) % 8)
    case 'lottery': return (roll + variant.start) % 64
  }
}

/** Whether a zero-based pocket or ball belongs to the selected group. */
export function variantCovers(variant: ArcadeVariant, index: number): boolean {
  variantCode(variant)
  if (variant.game === 'slots') return false
  const wheel = variant.game === 'wheel'
  const size = wheel ? 8 : 64
  const count = wheel ? variant.wins / 8 : variant.wins
  if (!Number.isInteger(index) || index < 0 || index >= size) return false
  return (index - variant.start + size) % size < count
}
