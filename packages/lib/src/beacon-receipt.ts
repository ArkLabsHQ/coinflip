import { hex } from '@scure/base'
import { MAX_BATCH, decodeArcadeTicket } from './beacon-ticket'
import { createQuicknetVerifier, deriveQuicknetDraw, quicknetRandomness, type QuicknetFetchOptions, type QuicknetReadOptions } from '@arkade-os/spellbook/quicknet'
import { createEvmnetVerifier, deriveEvmnetDraw, evmnetRandomness, type EvmnetFetchOptions, type EvmnetReadOptions } from '@arkade-os/spellbook/evmnet'
import type { BeaconDrand } from './beacon-market'
import { quoteBeaconBet, winsBeaconBet, type Side } from './beacon-games'

export { MAX_BATCH, MIN_STAKE, decodeArcadeTicket, encodeTicket } from './beacon-ticket'
const quicknet = {
  ...createQuicknetVerifier(),
  derive: deriveQuicknetDraw, randomness: quicknetRandomness,
  domain: new TextEncoder().encode('coinflip/quicknet/v1'), proofBytes: 48,
}
const evmnet = {
  ...createEvmnetVerifier(),
  derive: deriveEvmnetDraw, randomness: evmnetRandomness,
  domain: new TextEncoder().encode('coinflip/evmnet/v1'), proofBytes: 64,
}

export type BeaconFetchOptions = QuicknetFetchOptions & EvmnetFetchOptions
export type BeaconReadOptions = QuicknetReadOptions & EvmnetReadOptions

function verifier(drand?: BeaconDrand) {
  if (drand === undefined) return quicknet
  if (drand === 'evmnet') return evmnet
  throw new Error('Unsupported drand chain')
}

export function verifyArcadeRound(round: number, signature: string | Uint8Array, drand?: BeaconDrand) {
  return verifier(drand).verify(round, signature)
}

export function fetchArcadeRound(round: number, options?: BeaconFetchOptions, drand?: BeaconDrand) {
  return verifier(drand).fetchRound(round, options)
}

export function readArcadeRound(round: number, options?: BeaconReadOptions, drand?: BeaconDrand) {
  return verifier(drand).readRound(round, options)
}

export function arcadeRandomness(signature: string | Uint8Array, drand?: BeaconDrand) {
  return verifier(drand).randomness(signature)
}

export interface FlipReceipt {
  drand?: BeaconDrand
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

/** Derive a draw from a proof already verified for its round. */
export function drawFlip(signature: Uint8Array, ticket: Uint8Array, slot: number, edgeBps: number, drand?: BeaconDrand) {
  const { derive, domain, proofBytes } = verifier(drand)
  if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_BATCH || !Number.isInteger(edgeBps) || edgeBps < 0 ||
    edgeBps > 1000 || signature.length !== proofBytes) throw new Error('Invalid draw parameters')
  const { code, stakeSats, script } = decodeArcadeTicket(ticket)
  const roll = derive(signature, domain, ticket, slot)[0] % 64
  const side = (value: number): Side => value % 2 ? 'tails' : 'heads'
  const coin = code < 2 ? { side: side(code), result: side(roll) } : {}
  const quote = quoteBeaconBet(stakeSats, code, edgeBps)
  return { ...coin, code, roll, stakeSats, script, payoutSats: winsBeaconBet(code, roll) ? quote.payoutSats : 0 }
}
/** Validate a public draw against the terms of a specific table. Transaction inclusion requires indexed replay. */
export function verifyTableReceipt(receipt: FlipReceipt, edgeBps: number, drand?: BeaconDrand): boolean {
  return receipt?.edgeBps === edgeBps && receipt.drand === drand && typeof receipt.txid === 'string' && /^[a-f0-9]{64}$/.test(receipt.txid) &&
    typeof receipt.orderTxid === 'string' && /^[a-f0-9]{64}$/.test(receipt.orderTxid) &&
    typeof receipt.signature === 'string' &&
    typeof receipt.ticketHex === 'string' && receipt.ticketHex.length === 116 && verifyFlipReceipt(receipt)
}

/** Verify the round signature and payout calculation. Settlement requires indexed replay. */
export function verifyFlipReceipt(receipt: FlipReceipt): boolean {
  try {
    const { drand, round, signature, randomness, slot, ticketHex, edgeBps } = receipt
    if (!verifyArcadeRound(round, signature, drand) || randomness !== hex.encode(arcadeRandomness(signature, drand))) return false
    const draw = drawFlip(hex.decode(signature), hex.decode(ticketHex), slot, edgeBps, drand)
    return receipt.code === draw.code && receipt.roll === draw.roll &&
      draw.payoutSats === receipt.payoutSats && draw.result === receipt.result &&
      draw.side === receipt.side && draw.stakeSats === receipt.stakeSats
  } catch { return false }
}
