import { quoteVaultDeposit, quoteVaultWithdrawal, validateTokenVaultFees, type TokenVaultFees } from './token-vault'

export const LIQUIDITY_ORDER_PACKET = 46
export const LIQUIDITY_ORDER_SIZE = 66

const MAX_NAV = 1_000_000n
const MAX_PAIRED_NAV = 2n * MAX_NAV
const MAX_TREASURY = 5n * MAX_NAV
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
  /** Explicit consent to redeem against liquid treasury cash only. */
  cashOnly?: true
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
  if (order.cashOnly !== undefined && (deposit || order.cashOnly !== true)) throw new RangeError('Invalid cash-only liquidity order')
  bounded(order.amount, 1n, deposit ? MAX_NAV : MAX_SUPPLY, 'amount')
  bounded(order.minimum, 1n, deposit ? MAX_SUPPLY : MAX_TREASURY, 'minimum')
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
  bytes[0] = order.kind === 'deposit' ? 1 : order.cashOnly ? 3 : 2
  bytes.set(order.payout, PAYOUT)
  writeLE(bytes, AMOUNT, MINIMUM, order.amount)
  writeLE(bytes, MINIMUM, EXPIRY, order.minimum)
  writeLE(bytes, EXPIRY, NONCE, BigInt(order.expires))
  bytes.set(order.nonce, NONCE)
  return bytes
}

export function decodeLiquidityOrder(bytes: Uint8Array): LiquidityOrder {
  if (!(bytes instanceof Uint8Array) || bytes.length !== LIQUIDITY_ORDER_SIZE) throw new RangeError('Invalid liquidity order size')
  if (bytes[0] !== 1 && bytes[0] !== 2 && bytes[0] !== 3) throw new RangeError('Invalid liquidity order kind')
  const order: LiquidityOrder = {
    kind: bytes[0] === 1 ? 'deposit' : 'withdraw',
    ...(bytes[0] === 3 && { cashOnly: true }),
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
  if (order?.cashOnly) throw new Error('Cash-only exits require an elastic pool')
  return priceLiquidityOrder(policy, state, order, member, paired ? 'paired' : 'single')
}

function priceLiquidityOrder(policy: TokenVaultFees, state: LiquidityEquity,
  order: LiquidityOrder, member: LiquidityMember, mode: 'single' | 'paired' | 'elastic') {
  validate(order)
  const { depositFeeBps, withdrawalFeeBps } = validateTokenVaultFees(policy)
  const { navSats, supply } = state
  const maxNav = mode === 'elastic' ? MAX_TREASURY : mode === 'paired' ? MAX_PAIRED_NAV : MAX_NAV
  bounded(navSats, mode === 'paired' ? 2n : 1n, maxNav, 'NAV')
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

  if (mode === 'single' && order.amount === supply) throw new Error('Full redemption requires standalone retirement')
  bounded(order.amount, 1n, member.shares, 'share burn')
  const { nextNavSats, nextSupply, feeSats, payoutSats } = quoteVaultWithdrawal(navSats, supply, order.amount, withdrawalFeeBps)
  if (payoutSats < order.minimum) throw new Error('Liquidity withdrawal pays fewer than the minimum sats')
  if (nextSupply > 0n) bounded(nextNavSats, mode === 'paired' ? 2n : 1n, maxNav, 'remaining NAV')
  const memberSats = member.value + payoutSats
  bounded(memberSats, CARRIER, MAX_MONEY, 'withdrawal output')
  return { nextNavSats, nextSupply, feeSats, memberSats, memberShares: member.shares - order.amount }
}

interface ElasticCash { phase: string; navSats: bigint; activeCount?: number }

function countAt(bank: ElasticCash) {
  const n = bank.activeCount
  if (bank.phase !== 'idle' || n === undefined || !Number.isInteger(n) || n < 0 || n > 4) {
    throw new Error('Invalid elastic treasury state')
  }
  bounded(bank.navSats, 1n, MAX_TREASURY, 'treasury cash')
  return n
}

export function quoteElasticLiquidityOrder(policy: TokenVaultFees, bank: ElasticCash & { supply: bigint },
  order: LiquidityOrder, member: LiquidityMember) {
  const count = countAt(bank)
  if (!order.cashOnly && count !== 0) throw new Error('Full-value liquidity requires all games to be parked')
  if (order.cashOnly && order.amount >= bank.supply) throw new Error('A cash-only exit must leave shares outstanding')
  return priceLiquidityOrder(policy, bank, order, member, 'elastic')
}

/** Split only into a parked slot. A zero target returns its entire idle equity. */
export function quoteElasticScale(bank: ElasticCash, game: Pick<ElasticCash, 'phase' | 'navSats'>, amount: bigint) {
  const count = countAt(bank)
  if (game.phase !== 'idle') throw new Error('A pending game cannot be resized')
  bounded(game.navSats, 0n, MAX_NAV, 'game equity')
  const opening = amount !== 0n
  if (opening) {
    if (game.navSats !== 0n || count === 4) throw new Error('A split requires a parked game')
    bounded(amount, 2500n, MAX_NAV, 'split amount')
    if (amount > bank.navSats / 2n) throw new Error('A split can use at most half the treasury cash')
  } else if (!game.navSats || count === 0) throw new Error('A merge requires an active game')
  const activeCount = count + (opening ? 1 : -1)
  const bankNav = bank.navSats + game.navSats - amount
  // Even if all open games reach their cap, they must still fit on return.
  if (bankNav + BigInt(activeCount) * MAX_NAV > MAX_TREASURY) throw new Error('Insufficient treasury headroom')
  return { bankNav, gameNav: amount, activeCount }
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
