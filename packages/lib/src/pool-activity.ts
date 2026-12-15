import { asset, Extension, getAllNormalizedVtxos, isVtxoSpent, type arkade } from '@arkade-os/sdk'
import { canReplayRejectedBatch } from './pool-protocol'
import { poolInputPolicy } from './fresh-pool-input'
import { verifyPoolRetirement } from './pool-retirement'
import { readElasticPoolHistory } from './elastic-pool-history'
import { pinVaultLineage, summarizeVaultActivity, traceVaultLineage } from '@arkade-os/spellbook/token-vault'
import { hex } from '@scure/base'
import { PoolHeadChanged, PoolReportMismatch, readPairedPoolHistory, type PoolHistoryDeposit as Deposit, type PoolHistoryPoint as Point } from './paired-pool-history'
import {
  createPoolGameVault, POOL_RESERVE_SATS, createPoolSourceInspector, createPoolTransactionReader, readPoolBootstrapSources,
  type PoolGameDescriptor, type PoolGameSnapshot,
} from './pool-game-vault'

// Only decoded states and their incoming links survive a successful replay.
const verified = new WeakMap<NonNullable<arkade.Arkade['indexer']>, {
  policy: string; pin: ReturnType<typeof pinVaultLineage>; points: Point[]
}>()

export { PoolHeadChanged, PoolReportMismatch }

interface ActivityOptions {
  requireCurrent?: boolean
  /** Select wallet transactions from the entire verified history instead of the latest 60 public events. */
  eventTxids?: ReadonlySet<string>
}

export async function readPoolActivity(client: arkade.Arkade, descriptor: PoolGameDescriptor, snapshot: PoolGameSnapshot,
  options: ActivityOptions = {}): Promise<PoolActivityReport> {
  return (await poolHistory(client, descriptor, snapshot, options)).report
}

type SourceReader = ReturnType<typeof createPoolTransactionReader>

export async function withCurrentPoolHistory<T>(client: arkade.Arkade, descriptor: PoolGameDescriptor,
  snapshot: PoolGameSnapshot, inspect: (read: SourceReader) => Promise<T>) {
  if (!client.indexer) throw new Error('Missing pool index')
  const read = createPoolTransactionReader(client.indexer)
  const [, result] = await Promise.all([
    poolHistory(client, descriptor, snapshot, { requireCurrent: true }, read),
    inspect(read),
  ])
  return result
}

export async function settledBatchSources(client: arkade.Arkade, descriptor: PoolGameDescriptor,
  snapshot: PoolGameSnapshot | 'retired', target: { txid: string; round: number } | { admittedAfter: number }) {
  if (snapshot === 'retired') {
    if (!('txid' in target)) return
  } else if ('txid' in target ? !canReplayRejectedBatch(snapshot, target, descriptor) : snapshot.phase !== 'idle') return
  const { points, chain, read } = await poolHistory(client, descriptor, snapshot, { requireCurrent: true })
  const batch = settledRun(points, 'txid' in target ? target : undefined)
  if (!batch) return
  const { first, last, round } = batch
  // A renewal has a new creation date even though the same tickets remain admitted.
  const admittedAt = chain[first].createdAt?.getTime()
  if ('admittedAfter' in target && (!Number.isSafeInteger(admittedAt) ||
      admittedAt <= target.admittedAfter || admittedAt > Date.now())) return
  const ids = [points[last].txid, points[last + 1].txid]
  if (first !== last) ids.push(points[first].txid)
  const [head, settlement, admission = head] = await read.requireAll(ids)
  const fundedTxids = points.slice(first, last + 1).map(point => point.txid)
  return { admission, head, settlement, read, round, admittedAt, fundedTxids }
}

function settledRun(points: Point[], target?: { txid: string; round: number }) {
  let at = points.length - 1
  if (target) at = points.findIndex(p => p.txid === target.txid && p.phase === 'funded' && p.batch?.round === target.round)
  else while (at >= 0 && points[at].phase !== 'funded') at--
  if (at < 0) return
  let first = at, last = at
  while (points[first - 1]?.phase === 'funded') first--
  while (points[last + 1]?.phase === 'funded') last++
  if (!first || points[last + 1]?.phase !== 'idle') return
  const round = points[first].batch?.round
  if (round) return { first, last, round }
}

/** Reconcile the closing withdrawal, optionally binding a separately verified receipt to this history. */
export async function readRetiredPoolActivity(client: arkade.Arkade, descriptor: PoolGameDescriptor,
  receipt?: { admissionTxid: string; headTxid: string; settlementTxid: string; round: number }) {
  const history = await poolHistory(client, descriptor, 'retired', {})
  const { report, points, chain } = history
  if (receipt) {
    const lanes = 'games' in history ? history.games : [points]
    if (!lanes.some(lane => {
      const run = settledRun(lane, { txid: receipt.admissionTxid, round: receipt.round })
      return run && lane[run.first].txid === receipt.admissionTxid && lane[run.last].txid === receipt.headTxid &&
        lane[run.last + 1].txid === receipt.settlementTxid
    })) throw new PoolReportMismatch('Receipt is outside the retired vault history')
  }
  const last = points[points.length - 1], burnTxid = chain[chain.length - 1].arkTxId
  if (!burnTxid || report.lockedStakeSats !== '0') throw new PoolReportMismatch('Incomplete final redemption')
  const { head, supply, events: _events, ...totals } = report
  const finalWithdrawal = 'equitySats' in report ? BigInt(report.equitySats) : last.navSats
  return {
    ...totals, lastIdleTxid: head, burnTxid, sharesBurned: supply, finalWithdrawalSats: finalWithdrawal.toString(),
    withdrawalsSats: (BigInt(report.withdrawalsSats) + finalWithdrawal).toString(), supply: '0', equitySats: '0',
  }
}

async function poolHistory(client: arkade.Arkade, descriptor: PoolGameDescriptor, snapshot: PoolGameSnapshot | 'retired',
  options: ActivityOptions, shared?: SourceReader) {
  if (descriptor.beacon.elasticDirect === 1) return readElasticPoolHistory(client, descriptor, snapshot, options.eventTxids, shared)
  if (descriptor.beacon.pairedDirect === 1) return readPairedPoolHistory(client, descriptor, snapshot, options.eventTxids, shared)
  return singlePoolHistory(client, descriptor, snapshot, options, shared)
}

async function singlePoolHistory(client: arkade.Arkade, descriptor: PoolGameDescriptor, snapshot: PoolGameSnapshot | 'retired',
  options: ActivityOptions, shared?: SourceReader) {
  const indexer = client.indexer
  if (!indexer || snapshot !== 'retired' && snapshot.outpoint.vout !== 0) throw new Error('Missing pool index')
  const vault = createPoolGameVault(client, descriptor)
  const script = hex.encode(vault.pkScript)
  const requested = snapshot === 'retired' ? undefined : snapshot.outpoint.txid
  const cached = verified.get(indexer), policy = JSON.stringify([descriptor, script])
  const knownHead = cached?.policy === policy && cached.pin.headTxid === requested
  const read = shared ?? createPoolTransactionReader(indexer)
  const [bootstrap, coins] = await Promise.all([
    readPoolBootstrapSources(vault, descriptor, read, knownHead ? undefined : requested),
    getAllNormalizedVtxos(indexer, [script], { spendableOnly: false }),
  ])
  const outputs = coins.filter(c => c.vout === 0 && c.script === script && c.assets?.length === 1 &&
    c.assets[0].assetId === descriptor.controlAssetId && c.assets[0].amount === 1n)
  let head: string
  if (snapshot === 'retired') {
    const ids = new Set(outputs.map(c => c.txid))
    const last = outputs.filter(c => c.arkTxId && !ids.has(c.arkTxId))
    if (last.length !== 1 || outputs.some(c => !isVtxoSpent(c))) throw new Error('No unique final vault spend')
    head = last[0].txid
  } else head = snapshot.outpoint.txid
  if (options.requireCurrent && snapshot !== 'retired') {
    const current = outputs.filter(c => !isVtxoSpent(c))
    if (current.length !== 1) throw new Error('No unique unspent vault output')
    if (current[0].txid !== head) throw new PoolHeadChanged('The indexed vault has moved')
    const policy = poolInputPolicy(client)
    if ((current[0].expiresAt?.getTime() ?? null) !== snapshot.expiresAt ||
        (current[0].expiresAtHeight ?? null) !== snapshot.expiresAtHeight ||
        policy.recoveryMarginSeconds !== snapshot.recoveryMarginSeconds || policy.minTTL !== snapshot.requiredLifetimeSeconds) {
      throw new PoolReportMismatch('Vault expiry or renewal policy differs from the index')
    }
  }
  const chain = traceVaultLineage(outputs, descriptor.bootstrapTxid, head)

  if (snapshot === 'retired' && chain.length !== outputs.length) throw new Error('Incomplete final vault history')
  const prefix = cached?.policy === policy && cached.pin.matchesPrefix(chain) ? cached.points : []
  const start = Math.max(1, prefix.length)
  const end = chain.length - (bootstrap.headSource ? 1 : 0)
  const sources = await read.requireAll(chain.slice(start, end).map(c => c.txid))
  if (!prefix.length) sources.unshift(bootstrap.activation)
  if (bootstrap.headSource) sources.push(bootstrap.headSource)
  const points = prefix.slice()
  const inspect = sources.length ? createPoolSourceInspector(vault, descriptor) : undefined
  const assets = inspect ? sources.map((tx, i) => {
    const coin = chain[prefix.length + i]
    const { state, groups } = inspect(tx, coin)
    points.push({ ...state, txid: coin.txid, lockedStakeSats: BigInt(coin.value) - POOL_RESERVE_SATS - state.navSats })
    return groups
  }) : []
  const tip = points[points.length - 1]
  if (points[0].navSats !== bootstrap.navSats || points[0].supply !== bootstrap.supply) {
    throw new PoolReportMismatch('Pool history does not reconcile to activation')
  }
  if (snapshot === 'retired') {
    await verifyPoolRetirement(vault, descriptor, chain[chain.length - 1], tip, read)
  } else if (tip.navSats.toString() !== snapshot.navSats || tip.supply.toString() !== snapshot.supply ||
      tip.phase !== snapshot.phase || tip.batch?.round !== snapshot.batch?.round ||
      tip.batch?.ticketsHex !== snapshot.batch?.ticketsHex || String(chain[chain.length - 1].value) !== snapshot.valueSats) {
    throw new PoolReportMismatch('Pool history does not reconcile to the current snapshot')
  }

  const summary = summarizeVaultActivity(points, descriptor.beacon, { atomicLiquidity: descriptor.beacon.atomicLiquidity === 1 })
  const checks: { id: string; previous: typeof chain[number] }[] = []
  for (const { index, kind } of summary.events.slice(Math.max(1, prefix.length))) {
    const previous = chain[index - 1], tx = sources[index - prefix.length]
    const groups = assets[index - prefix.length]
    if (kind === 'deposit') {
      const issued = groups?.find(g => g.assetId?.toString() === descriptor.shareAssetId)
      const point = points[index], before = points[index - 1], change = tx.getOutput(1)
      const shares = point.supply - before.supply
      if (groups?.length !== 2 || !issued?.isReissuance() || issued.inputs.length || issued.outputs.length !== 1 ||
          issued.outputs[0].vout !== 1 || issued.outputs[0].amount !== shares || !change.script || !change.amount) {
        throw new Error('Deposit does not match the issued shares')
      }
      point.deposit = { shares, costSats: point.navSats - before.navSats, script: hex.encode(change.script), value: change.amount }
    }
    const proof = groups?.find(g =>
      g.assetId?.toString() === descriptor.controlAssetId)?.inputs[0]?.input.type === asset.AssetInputType.Proof
    if (kind === 'renewal') {
      if (!proof || previous.arkTxId || points[index].batch?.round !== points[index - 1].batch?.round ||
        points[index].batch?.ticketsHex !== points[index - 1].batch?.ticketsHex) throw new Error('Invalid pool renewal')
    } else {
      const input = tx.getInput(0)
      if (proof || previous.arkTxId !== points[index].txid || !input.txid || input.index !== 0) throw new Error('Invalid vault continuation')
      checks.push({ id: hex.encode(input.txid), previous })
    }
  }
  const checkpoints = await read.requireAll(checks.map(c => c.id))
  checkpoints.forEach((tx, i) => {
    const input = tx.getInput(0), { previous } = checks[i]
    if (tx.inputsLength !== 1 || !input.txid || hex.encode(input.txid) !== previous.txid || input.index !== previous.vout ||
        input.witnessUtxo?.amount !== BigInt(previous.value) || hex.encode(input.witnessUtxo.script) !== script) {
      throw new Error('Pool history checkpoint does not match the previous vault')
    }
  })
  verified.set(indexer, { policy, pin: pinVaultLineage(chain), points })
  const { events, ...totals } = summary
  const { eventTxids } = options
  const selected = eventTxids ? events.filter(({ index }) => eventTxids.has(chain[index].txid)) : events.slice(-60)
  const report = {
    head, initialSupply: bootstrap.supply.toString(), supply: tip.supply.toString(),
    ...Object.fromEntries(Object.entries(totals).map(([field, amount]) => [field, amount.toString()])) as {
      [K in keyof typeof totals]: string
    },
    events: selected.reverse().map(({ index, kind, amountSats, feeSats, stakeSats, payoutSats }) => ({
      txid: chain[index].txid, kind, amountSats: amountSats.toString(), feeSats: feeSats.toString(),
      stakeSats: stakeSats.toString(), payoutSats: payoutSats.toString(),
      round: (points[index].batch ?? points[index - 1]?.batch)?.round,
    })),
  }
  return { report, points, chain, read }
}

export interface PoolShareLot { txid: string; vout: number; shares: bigint }

/** Trace wallet-owned lots to an exact mint, optionally through its same-script cash release. */
export async function readPoolLotCosts(client: arkade.Arkade, descriptor: PoolGameDescriptor, snapshot: PoolGameSnapshot,
  lots: readonly PoolShareLot[]) {
  const { points } = await poolHistory(client, descriptor, snapshot, { requireCurrent: true })
  const deposits = new Map(points.map(point => [point.txid, point.deposit]))
  const read = createPoolTransactionReader(client.indexer!)

  async function origin(lot: PoolShareLot) {
    if (lot.vout === 1) return deposits.get(lot.txid)
    if (lot.vout !== 0 || deposits.has(lot.txid)) return
    const release = await read(lot.txid)
    if (!release || release.inputsLength !== 1 || release.outputsLength !== 4) return
    const input = release.getInput(0)
    if (!input.txid || input.index !== 0) return
    const cp = await read(hex.encode(input.txid))
    if (!cp || cp.inputsLength !== 1) return
    const prior = cp.getInput(0)
    if (!prior.txid || prior.index !== 1) return
    const deposit = deposits.get(hex.encode(prior.txid))
    if (!deposit || deposit.value < 660n || prior.witnessUtxo?.amount !== deposit.value ||
        hex.encode(prior.witnessUtxo.script) !== deposit.script) return
    const carrier = release.getOutput(0), cash = release.getOutput(1)
    if (carrier.amount !== 330n || cash.amount !== deposit.value - 330n ||
        !carrier.script || !cash.script || hex.encode(carrier.script) !== deposit.script || hex.encode(cash.script) !== deposit.script) return
    const groups = Extension.fromTx(release).getAssetPacket()?.groups
    if (groups?.length !== 1) return
    const [group] = groups
    if (group.assetId?.toString() !== descriptor.shareAssetId || group.inputs.length !== 1 ||
        group.inputs[0].vin !== 0 || group.inputs[0].amount !== deposit.shares || group.outputs.length !== 1 ||
        group.outputs[0].vout !== 0 || group.outputs[0].amount !== deposit.shares) return
    return deposit
  }

  const origins = await Promise.all(lots.map(origin))
  const used = new Set<Deposit>()
  return origins.map((deposit, i) => {
    if (!deposit || deposit.shares !== lots[i].shares) return undefined
    if (used.has(deposit)) throw new Error('Duplicate deposit in share position')
    used.add(deposit)
    return deposit.costSats
  })
}

export type PoolActivityReport = Awaited<ReturnType<typeof singlePoolHistory>>['report'] & {
  siblingHead?: string; gameHeads?: string[]; equitySats?: string
}

/** Compare the complete public report, including event order. JSON key order is irrelevant. */
export function matchesPoolActivity(indexed: PoolActivityReport, reported: PoolActivityReport) {
  function sameFields<T extends object>(actual: T, claim: T) {
    return Object.keys(actual).every(key => actual[key as keyof T] === claim[key as keyof T])
  }
  const { events, gameHeads, ...totals } = indexed
  if (gameHeads === undefined ? reported.gameHeads !== undefined :
    !Array.isArray(reported.gameHeads) || gameHeads.length !== reported.gameHeads.length ||
    gameHeads.some((head, i) => head !== reported.gameHeads![i])) return false
  return indexed.siblingHead === reported.siblingHead && indexed.equitySats === reported.equitySats &&
    sameFields(totals, reported) && events.length === reported.events.length &&
    events.every((row, i) => !!reported.events[i] && sameFields(row, reported.events[i]))
}
