import { quoteVaultDeposit, quoteVaultWithdrawal, validateTokenVaultFees, type TokenVaultFees } from './token-vault'

export const LIQUIDITY_ORDER_PACKET = 46
export const LIQUIDITY_ORDER_SIZE = 66

const MAX_NAV = 1_000_000n
const MAX_PAIRED_NAV = 2n * MAX_NAV
const MAX_SUPPLY = 1_000_000_000_000n
const MAX_MONEY = 2_100_000_000_000_000n
const CARRIER = 330n
const MIN_EXPIRY = 500_000_000
const MAX_EXPIRY = 0xffffffff
const PAYOUT = 1
const AMOUNT = 33
const MINIMUM = 39
const EXPIRY = 45
const NONCE = 50

export interface LiquidityOrder {
  kind: 'deposit' | 'withdraw'
  payout: Uint8Array
  amount: bigint
  minimum: bigint
  expires: number
  nonce: Uint8Array
}

function bounded(value: bigint, min: bigint, max: bigint, field: string): void {
  if (typeof value !== 'bigint' || value < min || value > max) throw new RangeError(`Invalid liquidity order ${field}`)
}

function validate(order: LiquidityOrder): void {
  if (!order || (order.kind !== 'deposit' && order.kind !== 'withdraw')) throw new RangeError('Invalid liquidity order kind')
  if (!(order.payout instanceof Uint8Array) || order.payout.length !== 32) throw new RangeError('Invalid liquidity order payout')
  if (!(order.nonce instanceof Uint8Array) || order.nonce.length !== 16) throw new RangeError('Invalid liquidity order nonce')
  if (!Number.isInteger(order.expires) || order.expires < MIN_EXPIRY || order.expires > MAX_EXPIRY) {
    throw new RangeError('Invalid liquidity order expiry')
  }
  const deposit = order.kind === 'deposit'
  bounded(order.amount, 1n, deposit ? MAX_NAV : MAX_SUPPLY, 'amount')
  bounded(order.minimum, 1n, deposit ? MAX_SUPPLY : MAX_PAIRED_NAV, 'minimum')
}

function writeLE(bytes: Uint8Array, from: number, to: number, value: bigint): void {
  for (let i = from; i < to; i++, value >>= 8n) bytes[i] = Number(value & 255n)
}

function readLE(bytes: Uint8Array, from: number, to: number): bigint {
  let value = 0n
  for (let i = to - 1; i >= from; i--) value = (value << 8n) | BigInt(bytes[i])
  return value
}

export function encodeLiquidityOrder(order: LiquidityOrder): Uint8Array {
  validate(order)
  const bytes = new Uint8Array(LIQUIDITY_ORDER_SIZE)
  bytes[0] = order.kind === 'deposit' ? 1 : 2
  bytes.set(order.payout, PAYOUT)
  writeLE(bytes, AMOUNT, MINIMUM, order.amount)
  writeLE(bytes, MINIMUM, EXPIRY, order.minimum)
  writeLE(bytes, EXPIRY, NONCE, BigInt(order.expires))
  bytes.set(order.nonce, NONCE)
  return bytes
}

export function decodeLiquidityOrder(bytes: Uint8Array): LiquidityOrder {
  if (!(bytes instanceof Uint8Array) || bytes.length !== LIQUIDITY_ORDER_SIZE) throw new RangeError('Invalid liquidity order size')
  if (bytes[0] !== 1 && bytes[0] !== 2) throw new RangeError('Invalid liquidity order kind')
  const order: LiquidityOrder = {
    kind: bytes[0] === 1 ? 'deposit' : 'withdraw',
    payout: Uint8Array.from(bytes.subarray(PAYOUT, AMOUNT)),
    amount: readLE(bytes, AMOUNT, MINIMUM),
    minimum: readLE(bytes, MINIMUM, EXPIRY),
    expires: Number(readLE(bytes, EXPIRY, NONCE)),
    nonce: Uint8Array.from(bytes.subarray(NONCE)),
  }
  validate(order)
  return order
}

interface LiquidityEquity { navSats: bigint; supply: bigint }
interface LiquidityMember { value: bigint; shares: bigint }

/** Price the LP action at idle equity, before counting the stakes in the new batch. */
export function quoteLiquidityOrder(policy: TokenVaultFees, state: LiquidityEquity,
  order: LiquidityOrder, member: LiquidityMember, paired = false) {
  validate(order)
  const { depositFeeBps, withdrawalFeeBps } = validateTokenVaultFees(policy)
  const { navSats, supply } = state
  bounded(navSats, paired ? 2n : 1n, paired ? MAX_PAIRED_NAV : MAX_NAV, 'NAV')
  bounded(supply, 1n, MAX_SUPPLY, 'supply')
  bounded(member.value, CARRIER, MAX_MONEY, 'input value')
  bounded(member.shares, 0n, supply, 'held shares')
  if (order.kind === 'deposit') {
    if (member.shares !== 0n) throw new Error('Liquidity deposit requires an input without shares')
    const memberSats = member.value - order.amount
    bounded(memberSats, CARRIER, MAX_MONEY, 'deposit change')
    const { nextNavSats, nextSupply, feeSats, mintedShares } = quoteVaultDeposit(navSats, supply, order.amount, depositFeeBps)
    bounded(nextNavSats, 1n, MAX_NAV, 'resulting NAV')
    bounded(nextSupply, 1n, MAX_SUPPLY, 'resulting supply')
    if (mintedShares < order.minimum) throw new Error('Liquidity deposit mints fewer than the minimum shares')
    return { nextNavSats, nextSupply, feeSats, memberSats, memberShares: mintedShares }
  }

  if (!paired && order.amount === supply) throw new Error('Full redemption requires standalone retirement')
  bounded(order.amount, 1n, member.shares, 'share burn')
  const { nextNavSats, nextSupply, feeSats, payoutSats } = quoteVaultWithdrawal(navSats, supply, order.amount, withdrawalFeeBps)
  if (payoutSats < order.minimum) throw new Error('Liquidity withdrawal pays fewer than the minimum sats')
  if (paired && nextSupply > 0n) bounded(nextNavSats, 2n, MAX_PAIRED_NAV, 'remaining NAV')
  const memberSats = member.value + payoutSats
  bounded(memberSats, CARRIER, MAX_MONEY, 'withdrawal output')
  return { nextNavSats, nextSupply, feeSats, memberSats, memberShares: member.shares - order.amount }
}

export function quotePairedLiquidityOrder(policy: TokenVaultFees,
  states: readonly [LiquidityEquity & { phase: string }, LiquidityEquity & { phase: string }],
  order: LiquidityOrder, member: LiquidityMember) {
  const [primary, secondary] = states
  if (primary.phase !== 'idle' || secondary.phase !== 'idle' || primary.supply !== secondary.supply) {
    throw new Error('Paired liquidity requires two idle vaults with the same share supply')
  }
  const quote = quoteLiquidityOrder(policy, {
    navSats: primary.navSats + secondary.navSats, supply: primary.supply,
  }, order, member, true)
  const primaryNav = quote.nextNavSats / 2n
  return { ...quote, primaryNav, secondaryNav: quote.nextNavSats - primaryNav }
}
