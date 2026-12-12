import { hex } from '@scure/base'
import { encodeBeaconTicket, decodeBeaconTicket } from '@arkade-os/spellbook/beacon-order'
import { createQuicknetVerifier, deriveQuicknetDraw, quicknetRandomness } from './beacon'
import { betCode, quoteBeaconBet, winsBeaconBet, type Side } from './beacon-games'

export const MAX_BATCH = 6
export const MIN_STAKE = 500
export const { verify: verifyArcadeRound, fetchRound: fetchArcadeRound } = createQuicknetVerifier()
const domain = new TextEncoder().encode('coinflip/quicknet/v1')

export interface FlipReceipt {
  round: number
  signature: string
  randomness: string
  txid: string
  orderTxid: string
  stakeSats: number
  payoutSats: number
  side?: Side
  result?: Side
  code: number
  roll: number
  slot: number
  ticketHex: string
  edgeBps: number
}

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
/** Derive a draw from a proof already verified for its round. */
export function drawFlip(signature: Uint8Array, ticket: Uint8Array, slot: number, edgeBps: number) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_BATCH || !Number.isInteger(edgeBps) || edgeBps < 0 ||
    edgeBps > 1000 || signature.length !== 48) throw new Error('Invalid draw parameters')
  const { code, stakeSats, script } = decodeArcadeTicket(ticket)
  const roll = deriveQuicknetDraw(signature, domain, ticket, slot)[0] % 64
  const side = (value: number): Side => value % 2 ? 'tails' : 'heads'
  const coin = code < 2 ? { side: side(code), result: side(roll) } : {}
  const quote = quoteBeaconBet(stakeSats, code, edgeBps)
  return { ...coin, code, roll, stakeSats, script, payoutSats: winsBeaconBet(code, roll) ? quote.payoutSats : 0 }
}
/** Validate a public draw against the terms of a specific table. Transaction inclusion requires indexed replay. */
export function verifyTableReceipt(receipt: FlipReceipt, edgeBps: number): boolean {
  return receipt?.edgeBps === edgeBps && typeof receipt.txid === 'string' && /^[a-f0-9]{64}$/.test(receipt.txid) &&
    typeof receipt.orderTxid === 'string' && /^[a-f0-9]{64}$/.test(receipt.orderTxid) &&
    typeof receipt.signature === 'string' && receipt.signature.length === 96 &&
    typeof receipt.ticketHex === 'string' && receipt.ticketHex.length === 116 && verifyFlipReceipt(receipt)
}

/** Verify the round signature and payout calculation. Settlement requires indexed replay. */
export function verifyFlipReceipt(receipt: FlipReceipt): boolean {
  try {
    const { round, signature, randomness, slot, ticketHex, edgeBps } = receipt
    if (!verifyArcadeRound(round, signature) || randomness !== hex.encode(quicknetRandomness(signature))) return false
    const draw = drawFlip(hex.decode(signature), hex.decode(ticketHex), slot, edgeBps)
    return receipt.code === draw.code && receipt.roll === draw.roll &&
      draw.payoutSats === receipt.payoutSats && draw.result === receipt.result &&
      draw.side === receipt.side && draw.stakeSats === receipt.stakeSats
  } catch { return false }
}
