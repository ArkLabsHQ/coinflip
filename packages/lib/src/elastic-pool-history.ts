import { Extension, getAllNormalizedVtxos, isVtxoSpent, P2A, type arkade, type Transaction, type VirtualCoin } from '@arkade-os/sdk'
import { assertBeaconSettlement } from '@arkade-os/spellbook/beacon-order'
import { elasticEquity, orderElasticMoves, quoteElasticScale, type ElasticMove } from '@arkade-os/spellbook/elastic-vault'
import { composeVaultTransitions, traceVaultLineage, type VaultHead } from '@arkade-os/spellbook/vault'
import { hex } from '@scure/base'
import { MAX_DIRECT_WAGER_INPUTS, quoteBeaconBatch, timeOfBeaconRound } from './beacon-market'
import { decodeArcadeTicket, drawFlip, MAX_BATCH, verifyArcadeRound } from './beacon-receipt'
import { carryCommitment } from './carried-game'
import { requireFundedLiquidityOrder, verifyCarry } from './liquidity-input'
import { decodeLiquidityOrder, LIQUIDITY_ORDER_PACKET, quoteElasticLiquidityOrder, quoteElasticPartialFill } from './liquidity-order'
import {
  checkCheckpoint, checkGroup, currentHead, event, finalHead, independent, PoolHeadChanged, PoolReportMismatch,
  sameBytes, sameSnapshot, type PoolHistoryPoint, type ReportEvent,
} from './shared-pool-history'
import {
  createPoolGameVault, createPoolSourceInspector, elasticDescriptors, POOL_RESERVE_SATS, readPoolBootstrapSources,
  type PoolGameDescriptor, type PoolGameSnapshot,
} from './pool-game-vault'
import { createPoolInputReader, createPoolTransactionReader } from './pool-transactions'

type Indexer = NonNullable<arkade.Arkade['indexer']>
type SourceReader = ReturnType<typeof createPoolTransactionReader>
type Entry = { coin: VirtualCoin; point: PoolHistoryPoint; participants: number[]; carry?: string; event?: ReportEvent }
type Move = ElasticMove<Entry>
type Vault = ReturnType<typeof createPoolGameVault>
const verified = new WeakMap<Indexer, { policy: string; lanes: Entry[][] }>()
const last = <T>(entries: T[]) => entries[entries.length - 1]
const outpoint = ({ txid, vout }: VirtualCoin) => ({ txid, vout })
const controls = (coin: VirtualCoin, id: string) =>
  coin.assets?.length === 1 && coin.assets[0].assetId === id && coin.assets[0].amount === 1n

async function rereadHeads(indexer: Indexer, heads: VirtualCoin[]) {
  const { vtxos } = await indexer.getVtxos({ outpoints: heads.map(outpoint), spendableOnly: false })
  return heads.map(head => {
    const matches = vtxos.filter(coin => coin.txid === head.txid && coin.vout === head.vout)
    const coin = matches[0]
    if (matches.length !== 1 || coin.script !== head.script || coin.value !== head.value ||
        !controls(coin, head.assets![0].assetId)) throw new PoolHeadChanged('Missing or inconsistent elastic vault head')
    return coin
  })
}

// Follow spent tips by exact outpoint. A batch renewal needs a commitment lookup,
// and a long offline interval is cheaper to read in one paged script query.
async function appendHistory(indexer: Indexer, lanes: Entry[][], partial: boolean) {
  const tips = await rereadHeads(indexer, lanes.map(entries => last(entries).coin))
  const tails = tips.map(coin => [coin])
  for (let depth = 0; depth < 12; depth++) {
    const spent = tails.filter(tail => isVtxoSpent(last(tail)))
    if (!spent.length) return tails
    if (spent.some(tail => !last(tail).arkTxId)) return
    const ids = new Set(spent.map(tail => last(tail).arkTxId!))
    const outpoints = [...ids].flatMap(txid => {
      const slots = [0, 1]
      if (partial) tails.forEach((tail, lane) => {
        if (lane && last(tail).arkTxId === txid) slots.push(lane + 1)
      })
      return slots.map(vout => ({ txid, vout }))
    })
    const { vtxos } = await indexer.getVtxos({ outpoints, spendableOnly: false })
    for (const tail of spent) {
      const previous = last(tail)
      const matches = vtxos.filter(coin => coin.txid === previous.arkTxId && coin.script === previous.script &&
        controls(coin, previous.assets![0].assetId))
      if (matches.length !== 1) throw new PoolHeadChanged('Waiting for the indexed elastic vault successor')
      tail.push(matches[0])
    }
  }
}

function checkedExtension(tx: Transaction) {
  const at = tx.outputsLength - 2
  if (at < 1 || tx.getOutput(at).amount !== 0n || !Extension.isExtension(tx.getOutput(at).script!) ||
      tx.getOutput(at + 1).amount !== 0n || !sameBytes(tx.getOutput(at + 1).script, P2A.script)) {
    throw new PoolReportMismatch('Malformed elastic vault extension or anchor')
  }
  const ext = Extension.fromTx(tx)
  if (ext.getPacketByType(LIQUIDITY_ORDER_PACKET)) throw new PoolReportMismatch('Unexpected liquidity order in a vault spend')
  return ext
}

function requireLeaf(ext: Extension, vin: number, expected?: Uint8Array) {
  const entries = ext.getEmulatorPacket()?.entries.filter(entry => entry.vin === vin)
  if (entries?.length !== 1 || !sameBytes(entries[0].script, expected)) {
    throw new PoolReportMismatch('Vault action does not match the compiled contract')
  }
}

async function scale(tx: Transaction, bank: Move, slot: Move, descriptors: PoolGameDescriptor[], vaults: Vault[], read: SourceReader) {
  const ext = checkedExtension(tx), groups = ext.getAssetPacket()?.groups
  const next = quoteElasticScale(bank.before.point, slot.before.point, slot.after.point.navSats)
  if (bank.lane !== 0 || slot.lane === 0 || tx.inputsLength !== 2 || tx.outputsLength !== 4 || groups?.length !== 2 ||
      bank.after.point.activeCount !== next.activeCount || bank.after.point.navSats !== next.bankNav) {
    throw new PoolReportMismatch('Elastic vault allocation does not reconcile')
  }
  const game = vaults[slot.lane]
  requireLeaf(ext, 0, vaults[0].unlock.scale().fn.arkadeScript)
  requireLeaf(ext, 1, (next.slotNav ? game.unlock.split() : game.unlock.scale()).fn.arkadeScript)
  await Promise.all([bank, slot].map(async ({ lane, before, after }, i) => {
    if (after.carry || after.coin.vout !== i || after.point.phase !== 'idle' || after.point.supply !== bank.before.point.supply) {
      throw new PoolReportMismatch('Elastic allocation changed supply, phase or output order')
    }
    checkGroup(groups.find(group => group.assetId?.toString() === descriptors[lane].controlAssetId), i, 1n, i, 1n)
    await checkCheckpoint(tx, i, before.coin, read)
  }))
}

async function liquidity(client: arkade.Arkade, descriptors: PoolGameDescriptor[], vaults: Vault[], tx: Transaction, read: SourceReader,
  readCoin: ReturnType<typeof createPoolInputReader>, bank: Entry, after?: Entry, games?: Entry[]) {
  const [treasury] = descriptors
  const ext = checkedExtension(tx), groups = ext.getAssetPacket()?.groups
  const orderInput = tx.getInput(1)
  const carry = after && games
  if (tx.inputsLength !== (games ? 6 : 2) || tx.outputsLength !== (carry ? 8 : 4) || !orderInput.txid ||
      groups?.length !== tx.inputsLength || !!after?.carry !== !!carry || (!carry && ext.getPacketByType(47))) {
    throw new PoolReportMismatch('Invalid treasury liquidity structure')
  }
  const [checkpoint] = await read.requireAll([hex.encode(orderInput.txid)])
  const prior = checkpoint.getInput(0)
  if (!prior.txid || prior.index === undefined) throw new PoolReportMismatch('Incomplete treasury order checkpoint')
  const point = { txid: hex.encode(prior.txid), vout: prior.index }
  const [member, [source]] = await Promise.all([readCoin(point), read.requireAll([point.txid])])
  if (!member || !isVtxoSpent(member)) throw new PoolReportMismatch('Missing indexed treasury order')
  const inputs = [bank.coin, member, ...(games ?? []).map(entry => entry.coin)]
  await Promise.all(inputs.map((coin, vin) => checkCheckpoint(tx, vin, coin, read)))
  const terms = decodeLiquidityOrder(Extension.fromTx(source).getPacketByType(LIQUIDITY_ORDER_PACKET)?.serialize() ?? new Uint8Array())
  const { script, held, contract } = requireFundedLiquidityOrder(client, treasury, { coin: { ...member, sourceTx: source.toBytes() }, order: terms })
  const funds = { value: BigInt(member.value), shares: held }
  const slots = carry?.map(game => game.point)
  const quote = slots ? quoteElasticPartialFill(treasury.beacon, bank.point, slots, terms, funds)
    : quoteElasticLiquidityOrder(treasury.beacon, bank.point, terms, funds)
  const payout = tx.getOutput(1)
  if (!sameBytes(payout.script, script) || payout.amount !== quote.memberSats || (quote.nextSupply > 0n) !== !!after) {
    throw new PoolReportMismatch('Invalid treasury order payout or retirement')
  }
  const group = (id: string) => groups.find(candidate => candidate.assetId?.toString() === id)
  checkGroup(group(treasury.controlAssetId), 0, 1n, 0, after ? 1n : 0n)
  checkGroup(group(treasury.shareAssetId), 1, held, 1, quote.memberShares)
  if (games) descriptors.slice(1).forEach((game, i) => checkGroup(group(game.controlAssetId), i + 2, 1n, i + 2, after ? 1n : 0n))
  if (slots) verifyCarry(ext, tx, [vaults[0], contract, ...vaults.slice(1)], inputs, quote.nextSupply, bank.point.activeCount!, slots)
  if (!after) {
    const reserve = tx.getOutput(0)
    if (games?.length !== 4 || games.some(slot => slot.point.phase !== 'idle' || slot.point.navSats !== 0n) ||
        reserve.amount !== POOL_RESERVE_SATS * 5n || !sameBytes(reserve.script, hex.decode(treasury.operatorPayoutPkScript)) ||
        [32, 33, 34, 35, 36, 37].some(type => ext.getPacketByType(type))) {
      throw new PoolReportMismatch('Final redemption must close all four parked games and return all reserves')
    }
    return
  }
  if (after.coin.vout !== 0 || after.point.phase !== 'idle' || after.point.supply !== quote.nextSupply ||
      after.point.navSats !== quote.nextNavSats || after.point.activeCount !== bank.point.activeCount) {
    throw new PoolReportMismatch('Treasury liquidity changes the quoted accounting')
  }
  const deposit = terms.kind === 'deposit'
  const amount = deposit ? terms.amount : payout.amount - BigInt(member.value)
  after.event = event(tx.id, deposit ? 'deposit' : 'withdrawal', amount, quote.feeSats)
  if (deposit) after.point.deposit = { shares: quote.memberShares, costSats: amount, script: hex.encode(script), value: payout.amount }
}

function checkGame(vault: Vault, descriptor: PoolGameDescriptor, tx: Transaction, { before, after }: Move, row: ReportEvent) {
  const ext = checkedExtension(tx), drand = descriptor.beacon.drand
  const batch = (row.kind === 'admission' ? after : before).point.batch!
  const ticket = hex.decode(batch.ticketsHex)
  if (row.kind === 'admission') {
    const { expires, stakeSats, script } = decodeArcadeTicket(ticket)
    requireLeaf(ext, 0, vault.unlock.direct({ arkadeScript: [batch.round] }).fn.arkadeScript)
    const change = tx.outputsLength === 4 ? tx.getOutput(1) : undefined
    if (tx.inputsLength < 2 || tx.inputsLength > MAX_DIRECT_WAGER_INPUTS + 1 || ![3, 4].includes(tx.outputsLength) ||
        (change && (!change.amount || !sameBytes(change.script, script))) || !sameBytes(ext.getPacketByType(44)?.serialize(), ticket) ||
        expires !== timeOfBeaconRound(batch.round, drand) ||
        BigInt(stakeSats) !== after.point.lockedStakeSats) {
      throw new PoolReportMismatch('Invalid atomic wager admission')
    }
    quoteBeaconBatch(descriptor, Number(before.point.navSats), [ticket])
  } else {
    const signature = ext.getPacketByType(45)?.serialize()
    if (tx.inputsLength !== 1 || !signature || !verifyArcadeRound(batch.round, signature, drand)) {
      throw new PoolReportMismatch('Invalid settlement draw proof')
    }
    const { payoutSats } = drawFlip(signature, ticket, 0, descriptor.minHouseEdgeBps, drand)
    assertBeaconSettlement({ script: vault.pkScript, amount: BigInt(before.coin.value) },
      [{ ticket, payoutSats: BigInt(payoutSats) }], MAX_BATCH, Array.from({ length: tx.outputsLength - 2 }, (_, i) => tx.getOutput(i)))
  }
}

export async function readElasticPoolHistory(client: arkade.Arkade, descriptor: PoolGameDescriptor,
  snapshot: PoolGameSnapshot | 'retired', eventTxids?: ReadonlySet<string>, shared?: SourceReader) {
  const indexer = client.indexer
  if (!indexer) throw new Error('Missing pool index')
  const descriptors = elasticDescriptors(descriptor)
  const local = descriptors.findIndex(lane => lane.controlAssetId === descriptor.controlAssetId)
  const vaults = descriptors.map(lane => createPoolGameVault(client, lane))
  const scripts = vaults.map(vault => hex.encode(vault.pkScript))
  const policy = JSON.stringify([descriptors, scripts]), prior = verified.get(indexer)
  const read = shared ?? createPoolTransactionReader(indexer)
  const readCoin = createPoolInputReader(indexer)
  const retired = snapshot === 'retired'
  const partial = descriptor.beacon.partialFill === 1
  const tails = !retired && prior?.policy === policy ? await appendHistory(indexer, prior.lanes, partial) : undefined
  const cache = tails && prior?.lanes
  const [bootstrap, coins] = cache ? [undefined, []] : await Promise.all([
    readPoolBootstrapSources(vaults[0], descriptors[0], read),
    getAllNormalizedVtxos(indexer, scripts, { spendableOnly: false }),
  ])
  const chains = descriptors.map((lane, i) => {
    const outputs = cache && tails ? [...cache[i].slice(0, -1).map(entry => entry.coin), ...tails[i]] :
      coins.filter(coin => coin.script === scripts[i] && controls(coin, lane.controlAssetId))
    const head = retired ? finalHead(outputs) : currentHead(outputs)
    const chain = traceVaultLineage(outputs, descriptor.bootstrapTxid, head.txid)
    if (chain.length !== outputs.length || chain.some((coin, n) => n + 1 < chain.length && !isVtxoSpent(coin))) {
      throw new PoolReportMismatch('Inconsistent treasury or game lineage')
    }
    return chain
  })
  const ids = new Set(chains.flatMap((chain, i) => chain.slice(cache?.[i].length ?? 1).map(coin => coin.txid)))
  const sources = new Map((await read.requireAll([...ids])).map(tx => [tx.id, tx]))
  if (bootstrap) sources.set(descriptor.bootstrapTxid, bootstrap.activation)
  // Read the independently committed participant set once, even when the indexer
  // still shows the previous head for one of the outputs of a split or merge.
  const controlLane = new Map(descriptors.map((lane, i) => [lane.controlAssetId, i]))
  const participants = new Map<string, number[]>()
  for (const [txid, tx] of sources) {
    const groups = Extension.fromTx(tx).getAssetPacket()?.groups ?? []
    participants.set(txid, groups.flatMap(group => {
      const lane = controlLane.get(group.assetId?.toString() ?? '')
      return lane === undefined ? [] : [lane]
    }))
  }
  const lanes = chains.map((chain, i): Entry[] => {
    const inspect = createPoolSourceInspector(vaults[i], descriptors[i])
    return chain.map((coin, n) => {
      const known = cache?.[i][n]
      if (known) {
        if (known.coin.txid !== coin.txid || known.coin.vout !== coin.vout || ids.has(coin.txid)) {
          throw new PoolReportMismatch('Previously checked vault lineage moved')
        }
        return { ...known, coin }
      }
      const source = sources.get(coin.txid)!
      const { state } = inspect(source, coin)
      const carry = partial ? carryCommitment(source) : undefined
      const point = { ...state, txid: coin.txid, lockedStakeSats: BigInt(coin.value) - POOL_RESERVE_SATS - state.navSats }
      return { coin, point, participants: participants.get(coin.txid) ?? [], carry }
    })
  })
  if (!retired) sameSnapshot({ entries: lanes[local] }, snapshot, client)
  const end = lanes.map(last)
  const [bank, ...slots] = end
  const first = lanes[0][0].point, initial = first.navSats, initialSupply = first.supply
  if (bootstrap) {
    const founder = bootstrap.activation.getOutput(1)
    if (!founder.script || !founder.amount || lanes.some(([{ coin, point, carry }], i) => carry ||
      coin.vout !== (i === 0 ? 0 : i + 1) || point.supply !== bootstrap.supply ||
      point.phase !== 'idle' || point.navSats !== (i === 0 ? bootstrap.navSats : 0n))) {
      throw new PoolReportMismatch('Elastic history does not start with the verified activation')
    }
    first.deposit = { shares: initialSupply, costSats: initial, script: hex.encode(founder.script), value: founder.amount }
  }
  let steps: Move[][]
  const head = (entry: Entry, lane: number): VaultHead => ({
    controlId: descriptors[lane].controlAssetId, script: entry.coin.script, ...outpoint(entry.coin),
  })
  try {
    steps = orderElasticMoves(lanes, entry => entry.coin, (_, entry) => entry.participants)
    let current = lanes.map(([entry], i) => head(entry, i))
    for (const step of steps) {
      const { after } = step[0]
      current = composeVaultTransitions(current, [{
        txid: after.coin.txid,
        participants: after.participants.map(lane => descriptors[lane].controlAssetId),
        inputs: step.map(({ before, lane }) => head(before, lane)),
        outputs: step.map(({ after, lane }) => head(after, lane)),
      }])
    }
  }
  catch { throw new PoolReportMismatch('Elastic vault histories disagree on spend order') }
  // Finish the index reads already in flight before a failed replay can be retried.
  const checks = await Promise.allSettled(steps.map(async step => {
    const [move, other] = step
    const { lane, before, after } = move
    const tx = sources.get(after.coin.txid)
    if (!tx) return
    if (partial && step.length === 5 && step.every((m, i) => m.lane === i && m.after.coin.vout === (i ? i + 1 : 0))) {
      return liquidity(client, descriptors, vaults, tx, read, readCoin, before, after, step.slice(1).map(m => m.before))
    }
    if (step.length > 2) throw new PoolReportMismatch('Unexpected shared vault spend')
    if (other) return scale(tx, move, other, descriptors, vaults, read)
    if (!lane && Extension.fromTx(tx).getAssetPacket()?.groups.length === 2) {
      return liquidity(client, descriptors, vaults, tx, read, readCoin, before, after)
    }
    const row = await independent(descriptors[lane], before, { ...after, source: tx }, read)
    if (after.carry !== (row.kind === 'renewal' ? before.carry : undefined)) {
      throw new PoolReportMismatch('Unverified game carry state')
    }
    if (row.kind !== 'renewal') checkGame(vaults[lane], descriptors[lane], tx, move, row)
    after.event = row
  }))
  const failed = checks.find(result => result.status === 'rejected')
  if (failed) throw failed.reason
  const locked = end.reduce((sum, entry) => sum + entry.point.lockedStakeSats, 0n)
  // A cache hit already rechecked every tip. Replay of new moves needs a fresh
  // index view. A retired pool instead proves the common spend of all five tips.
  let latest: VirtualCoin[] | undefined
  if (retired) {
    const burn = end[0].coin.arkTxId
    if (!burn || locked || end.some(entry => entry.coin.arkTxId !== burn)) throw new PoolReportMismatch('Missing atomic retirement')
    const [tx] = await read.requireAll([burn])
    await liquidity(client, descriptors, vaults, tx, read, readCoin, end[0], undefined, end.slice(1))
  } else {
    latest = tails && !ids.size ? tails.map(last) : await rereadHeads(indexer, end.map(entry => entry.coin))
    if (latest.some(isVtxoSpent)) throw new PoolHeadChanged('A vault moved during history verification')
  }
  const position = elasticEquity({ outpoint: bank.coin, ...bank.point },
    slots.map(({ coin, point }) => ({ outpoint: coin, navSats: point.navSats })), descriptors.length - 1, latest)
  if (!position) throw new PoolHeadChanged('Incomplete or inconsistent elastic vault heads')
  const { navSats: equity, supply } = position
  const events = [event(descriptor.bootstrapTxid, 'seed', initial)]
  let deposits = 0n, withdrawals = 0n, fees = 0n, staked = 0n, paid = 0n
  for (const [move] of steps) {
    const row = move.after.event
    if (!row) continue
    events.push(row)
    if (row.kind === 'deposit') deposits += BigInt(row.amountSats)
    if (row.kind === 'withdrawal') withdrawals += BigInt(row.amountSats)
    if (row.kind === 'settlement') { staked += BigInt(row.stakeSats); paid += BigInt(row.payoutSats) }
    fees += BigInt(row.feeSats)
  }
  if (equity !== initial + deposits - withdrawals + staked - paid) throw new PoolReportMismatch('Elastic pool equity does not reconcile')
  if (!retired) verified.set(indexer, { policy, lanes })
  const selected = eventTxids ? events.filter(row => eventTxids.has(row.txid)) : events.slice(-60)
  return {
    report: {
      head: end[0].coin.txid, gameHeads: end.slice(1).map(slot => slot.coin.txid), equitySats: String(equity),
      initialSupply: String(initialSupply), supply: String(supply), initialSats: String(initial),
      depositsSats: String(deposits), withdrawalsSats: String(withdrawals), feesSats: String(fees),
      stakedSats: String(staked), paidSats: String(paid), gamePnlSats: String(staked - paid), lockedStakeSats: String(locked),
      events: selected.reverse().map(row => ({ ...row })),
    },
    games: lanes.slice(1).map(entries => entries.map(entry => entry.point)),
    points: lanes[local].map(entry => entry.point), chain: chains[local], read,
  }
}
