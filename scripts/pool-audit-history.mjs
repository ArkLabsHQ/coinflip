const buildPattern = /^[0-9a-f]{64}$/
const instancePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const lanePattern = /^[a-z][a-z0-9-]{0,23}$/
const nonnegative = value => Number.isSafeInteger(value) && value >= 0

function readIdentity(headers, name, pattern, length) {
  const value = headers?.get(name)
  return value?.length === length && pattern.test(value) ? value : null
}

export function poolAuditRegistry(body, headers, expectedDrand) {
  const { lanes, proofHistory } = body ?? {}
  const validLanes = Array.isArray(lanes) && lanes.length > 0 && new Set(lanes).size === lanes.length &&
    lanes.every(id => typeof id === 'string' && lanePattern.exec(id)?.[0] === id)
  const { complete, rejectedBatches, lastRejectedAtMs, drand } = proofHistory ?? {}
  const validHistory = typeof complete === 'boolean' && nonnegative(rejectedBatches) && nonnegative(lastRejectedAtMs) &&
    (rejectedBatches === 0 || lastRejectedAtMs > 0) && drand === expectedDrand &&
    (drand === undefined || drand === 'evmnet' || drand === 'quicknet')
  return {
    lanes: validLanes ? lanes : null,
    build: readIdentity(headers, 'x-coinflip-build', buildPattern, 64),
    instance: readIdentity(headers, 'x-coinflip-instance', instancePattern, 36),
    proofHistory: validHistory ? { complete, rejectedBatches, lastRejectedAtMs, ...(drand && { drand }) } : null,
  }
}

// Keep an active refusal or cutoff observed at either end of the audit.
// The instance ID identifies the CoinFlip process. The operator needs separate evidence.
export function auditProofHistory(initial, final, proofFundedAt) {
  const before = initial.proofHistory
  const after = final?.proofHistory?.drand === before?.drand ? final?.proofHistory : null
  const sameRegistry = !!initial.lanes && !!final?.lanes &&
    initial.lanes.length === final.lanes.length && initial.lanes.every((lane, i) => lane === final.lanes[i]) &&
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

export function auditPoolSelection(summary, selected, deployment) {
  const expected = deployment && (deployment.expectedPools ?? [deployment.defaultPool])
  const keep = id => selected.has(id) && (!deployment || expected.includes(id))
  const checkedIdle = summary.checkedIdle.filter(keep)
  const coverage = summary.coverage.map(game => ({ ...game, pools: game.pools.filter(keep) }))
  const blockers = []
  if (deployment) {
    const { defaultPool, registeredPools, publicPools } = deployment
    const directOnly = lanes => Array.isArray(lanes) && lanes.length === expected.length && expected.every(id => lanes.includes(id))
    if (!directOnly(publicPools) || !directOnly(registeredPools)) blockers.push('unexpected-public-pools')
    if (!checkedIdle.includes(defaultPool)) blockers.push('default-pool-not-ready')
    for (const id of expected) if (id !== defaultPool && !checkedIdle.includes(id)) blockers.push(id + '-pool-not-ready')
  } else if (checkedIdle.length < 2) {
    blockers.push('fewer-than-two-independent-checked-vaults')
  }
  if (coverage.some(item => !item.pools.length)) blockers.push('missing-game-coverage')
  return { checkedIdle, coverage, blockers }
}
