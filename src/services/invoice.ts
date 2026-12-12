import { decode } from 'light-bolt11-decoder'

/** BOLT11 amount is millisats; do not round a fractional sat into a different payment. */
export function invoiceSats(invoice: string): number {
  try {
    const amount = decode(invoice.replace(/^lightning:/i, '')).sections.find(section => section.name === 'amount')
    if (!amount || !('value' in amount)) return 0
    const millisats = BigInt(String(amount.value))
    if (millisats % 1000n !== 0n || millisats <= 0n || millisats > BigInt(Number.MAX_SAFE_INTEGER) * 1000n) return 0
    return Number(millisats / 1000n)
  } catch { return 0 }
}
