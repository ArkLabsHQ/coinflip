export interface AutoplayLimits {
  rounds: number
  lossLimit?: number
  profitTarget?: number
  winStreak?: number
  lossStreak?: number
}

function positive(value: number) {
  return Number.isSafeInteger(value) && value > 0
}

export function limitsError(limits: AutoplayLimits, stake: number): string | undefined {
  const { rounds, lossLimit, profitTarget, winStreak, lossStreak } = limits
  if (!positive(stake)) return 'Enter a positive stake in whole sats.'
  if (!positive(rounds) || rounds > 100) return 'Choose 1 to 100 rounds.'
  if (lossLimit !== undefined && (!positive(lossLimit) || lossLimit < stake)) {
    return 'Set a loss limit of at least one stake in whole sats.'
  }
  if (profitTarget !== undefined && !positive(profitTarget)) return 'Enter a positive profit target in whole sats.'
  if (winStreak !== undefined && (!positive(winStreak) || winStreak > rounds)) return 'Choose a win streak from 1 to ' + rounds + '.'
  if (lossStreak !== undefined && (!positive(lossStreak) || lossStreak > rounds)) return 'Choose a loss streak from 1 to ' + rounds + '.'
}

/** Progress counts settled rounds in this run only. A negative streak means consecutive losses. */
export function autoplayStop(limits: AutoplayLimits, stake: number,
  progress: { rounds: number; net: number; streak: number }): string | undefined {
  const error = limitsError(limits, stake)
  if (error) return error
  const { rounds, net, streak } = progress
  if (!Number.isSafeInteger(rounds) || rounds < 0 || !Number.isSafeInteger(net) ||
      !Number.isSafeInteger(streak) || Math.abs(streak) > rounds) return 'Could not verify autoplay progress.'
  const { lossLimit, profitTarget, winStreak, lossStreak } = limits
  if (lossLimit !== undefined && net <= -lossLimit) return 'Loss limit reached.'
  if (profitTarget !== undefined && net >= profitTarget) return 'Profit target reached.'
  if (winStreak !== undefined && streak >= winStreak) return 'Win streak reached.'
  if (lossStreak !== undefined && streak <= -lossStreak) return 'Loss streak reached.'
  if (rounds >= limits.rounds) return 'All rounds complete.'
  // Equality is safe. The next loss could reach the limit but cannot exceed it.
  if (lossLimit !== undefined && net < stake - lossLimit) return 'The next stake could exceed your loss limit.'
}
