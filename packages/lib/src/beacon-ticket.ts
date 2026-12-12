import { encodeBeaconTicket, decodeBeaconTicket } from '@arkade-os/spellbook/beacon-order'
import { betCode, type Side } from './beacon-games'

export const MAX_BATCH = 6
export const MIN_STAKE = 500

export function decodeArcadeTicket(ticket: Uint8Array) {
  const { stakeSats, expires, code, script } = decodeBeaconTicket(ticket)
  if (stakeSats < MIN_STAKE || stakeSats > 1_000_000) throw new Error('Invalid beacon order')
  return { stakeSats, expires, code: betCode(code), script }
}
export function encodeTicket(script: Uint8Array, stake: number, side: Side | number, expires: number, id: Uint8Array) {
  const ticket = encodeBeaconTicket(script, stake, betCode(side), expires, id)
  decodeArcadeTicket(ticket)
  return ticket
}
