import { POOL_SHARE_UNITS_PER_SAT } from 'arkade-coinflip'

const shareNumberFormat = new Intl.NumberFormat()
export const shareDecimal = shareNumberFormat.formatToParts(0.5).find(part => part.type === 'decimal')?.value ?? '.'

export function formatShares(units: bigint, grouped = true) {
  const whole = units / POOL_SHARE_UNITS_PER_SAT
  const fraction = String(units % POOL_SHARE_UNITS_PER_SAT).padStart(6, '0').replace(/0+$/, '')
  const wholeText = grouped ? shareNumberFormat.format(whole) : String(whole)
  return fraction ? `${wholeText}${grouped ? shareDecimal : '.'}${fraction}` : wholeText
}
