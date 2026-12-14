export function totalShareLotSats(lots: readonly { value?: number }[]) {
  let total = 0n
  for (const { value } of lots) {
    if (value === undefined || !Number.isSafeInteger(value) || value < 0) return
    total += BigInt(value)
  }
  return total
}
