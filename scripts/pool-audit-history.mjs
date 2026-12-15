const buildPattern = /^[0-9a-f]{64}$/
const instancePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const elasticOnly = lanes => Array.isArray(lanes) && lanes.length === 1 && lanes[0] === 'elastic'
const nonnegative = value => Number.isSafeInteger(value) && value >= 0

function readIdentity(headers, name, pattern, length) {
  const value = headers?.get(name)
  return value?.length === length && pattern.test(value) ? value : null
}

export function poolAuditRegistry(body, headers) {
  const { lanes, proofHistory } = body ?? {}
  const { complete, rejectedBatches, lastRejectedAtMs, drand } = proofHistory ?? {}
  const validHistory = typeof complete === 'boolean' && nonnegative(rejectedBatches) && nonnegative(lastRejectedAtMs) &&
    (rejectedBatches === 0 || lastRejectedAtMs > 0) && drand === 'evmnet'
  return {
    lanes: elasticOnly(lanes) ? lanes : null,
    build: readIdentity(headers, 'x-coinflip-build', buildPattern, 64),
    instance: readIdentity(headers, 'x-coinflip-instance', instancePattern, 36),
    proofHistory: validHistory ? { complete, rejectedBatches, lastRejectedAtMs, drand } : null,
  }
}

// Keep an active refusal or cutoff observed at either end of the audit.
// The instance ID identifies the CoinFlip process. The operator needs separate evidence.
export function auditProofHistory(initial, final, proofFundedAt) {
  const before = initial.proofHistory
  const after = final?.proofHistory
  const sameRegistry = elasticOnly(initial.lanes) && elasticOnly(final?.lanes) &&
    !!initial.build && initial.build === final.build && !!initial.instance && initial.instance === final.instance
  const complete = sameRegistry && before?.complete === true && after?.complete === true &&
    before.lastRejectedAtMs <= after.lastRejectedAtMs && before.rejectedBatches === after.rejectedBatches
  const cutoff = Math.max(before?.lastRejectedAtMs ?? 0, after?.lastRejectedAtMs ?? 0)
  const rejected = (before?.rejectedBatches ?? 0) > 0 || (after?.rejectedBatches ?? 0) > 0
  const blockers = []
  if (!complete) blockers.push('operator-history-unconfirmed')
  if (Number.isSafeInteger(proofFundedAt) && proofFundedAt > 0 && proofFundedAt <= cutoff) {
    blockers.push('check-predates-rejection')
  }
  return {
    proofHistory: after ?? undefined,
    proofHistoryObservations: { initial, final: final ?? null },
    blockers,
    rejected,
  }
}

export function auditPoolSelection(summary, registeredPools, publicPools) {
  const checkedIdle = summary.checkedIdle.filter(id => id === 'elastic')
  const coverage = summary.coverage.map(game => ({ ...game, pools: game.pools.filter(id => id === 'elastic') }))
  const blockers = []
  if (!elasticOnly(publicPools) || !elasticOnly(registeredPools)) blockers.push('unexpected-public-pools')
  if (!elasticOnly(checkedIdle)) blockers.push('default-pool-not-ready')
  if (!coverage.length || coverage.some(item => !item.pools.length)) blockers.push('missing-game-coverage')
  return { checkedIdle, coverage, blockers }
}
