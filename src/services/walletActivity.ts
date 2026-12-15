import { arkade, Extension, TxType, type Activity, type ArkTransaction, type Transaction, type Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { createBeaconReceiptReader, beaconOrderContract, followBeaconRenewals } from 'arkade-coinflip/beacon-vault'
import { decodeArcadeTicket } from 'arkade-coinflip/beacon-receipt'
import { gameForBet, ticketVariant, type ArcadeGame } from 'arkade-coinflip/beacon-market'
import { liquidityOrderContract, recoverLiquidityOutcome } from 'arkade-coinflip/liquidity-input'
import { decodeLiquidityOrder, LIQUIDITY_ORDER_PACKET } from 'arkade-coinflip/liquidity-order'
import { readPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import { elasticDescriptors, pairedDescriptors } from 'arkade-coinflip/dist/pool-protocol.js'
import { createPoolGameVault, createPoolTransactionReader, readPoolSnapshot, readPoolBootstrapSources, type PoolGameDescriptor,
  type PoolGameSnapshot } from 'arkade-coinflip/dist/pool-game-vault.js'
import { games } from '@/components/arcade/games'
import { ownedPayoutScripts } from './payoutScripts'
import { readWalletPools } from './walletPools'
import { displayOperatorInfo } from './displayOperator'

export interface WalletActivityDetails {
  kind: 'wager' | 'payout' | 'pool-deposit' | 'pool-withdrawal' | 'refund'
  label: string
  poolId: string
  game?: ArcadeGame
  outcome?: 'won' | 'lost' | 'pending' | 'refunded'
  amountSats?: number
  fundingTxid?: string
}

type Client = arkade.Arkade
type IndexedPool = {
  id: string
  descriptor: PoolGameDescriptor
  snapshot: PoolGameSnapshot | null
  wager: string
  liquidity?: string
  vault: ReturnType<typeof createPoolGameVault>
}
type WalletTx = { direction: TxType; amount: number }
type Match = WalletTx & { details: WalletActivityDetails }
type Matches = Map<string, Match[]>
type VerifiedGame = { stake: number; detail: WalletActivityDetails; txid: string; payout: number }
const BEACON_ORDER_PACKET = 44
const txid = /^[a-f0-9]{64}$/

function memberDirection(tx: ArkTransaction) {
  // The SDK marks spend-with-change as SENT even when change exceeds the spend.
  return tx.type === TxType.TxSent && tx.amount < 0 ? TxType.TxReceived : tx.type
}

function effectiveMembers(activity: Activity) {
  const spends = new Set(activity.txs.filter(tx => tx.type === TxType.TxSent).map(tx => tx.key.arkTxid))
  return activity.txs.filter(tx => tx.type === TxType.TxSent || !spends.has(tx.key.arkTxid))
}

function walletTransactions(history: readonly Activity[]) {
  const members = new Map<string, WalletTx[]>()
  for (const activity of history) {
    for (const tx of effectiveMembers(activity)) {
      const id = tx.key.arkTxid
      if (!txid.test(id) || !Number.isSafeInteger(tx.amount)) continue
      const direction = memberDirection(tx), amount = Math.abs(tx.amount)
      const entries = members.get(id) ?? []
      if (!entries.some(t => t.direction === direction && t.amount === amount)) {
        members.set(id, [...entries, { direction, amount }])
      }
    }
  }
  return members
}

function rowDetails(history: readonly Activity[], matches: Matches) {
  const result = new Map<string, WalletActivityDetails>()
  for (const activity of history) {
    const memberMatches = effectiveMembers(activity).map(tx => {
      const qualified = matches.get(tx.key.arkTxid)?.filter(match => match.direction === memberDirection(tx) && match.amount === Math.abs(tx.amount))
      if (qualified?.length === 1) return qualified[0].details
    })
    const first = memberMatches[0]
    if (first && memberMatches.every(item => item === first)) result.set(activity.id, first)
  }
  return result
}

async function indexedPools(client: Client, signal?: AbortSignal) {
  const states = await readWalletPools(client.network.name, signal)
  return states.flatMap((state): IndexedPool[] => {
    const { descriptor } = state
    try {
      const lanes = descriptor.beacon.elasticDirect === 1 ? elasticDescriptors(descriptor)
        : descriptor.beacon.pairedDirect === 1 ? pairedDescriptors(descriptor) : [descriptor]
      return lanes.map((lane, i) => ({
        id: state.id, descriptor: lane, snapshot: i === 0 ? state.snapshot : null,
        vault: createPoolGameVault(client, lane),
        wager: hex.encode(beaconOrderContract(client, lane).pkScript),
        liquidity: i === 0 && lane.beacon.atomicLiquidity === 1
          ? hex.encode(liquidityOrderContract(client, lane).pkScript) : undefined,
      }))
    } catch { return [] }
  })
}

function packet(source: Transaction, type: number) {
  return Extension.fromTx(source).getPacketByType(type)?.serialize()
}

function addMatch(matches: Matches, id: string, direction: TxType, amount: number, details: WalletActivityDetails) {
  const found = matches.get(id) ?? []
  found.push({ direction, amount, details })
  matches.set(id, found)
}

// Only completed, verified wagers survive reopening Activity. Re-match both
// sides against the current wallet rows, including direction and amount.
const verifiedByWallet = new WeakMap<Wallet, Map<string, VerifiedGame>>()
export function activityPages(wallet: Wallet, history: readonly Activity[]) {
  const games = verifiedByWallet.get(wallet) ?? new Map<string, VerifiedGame>()
  verifiedByWallet.set(wallet, games)
  return (limit: number, signal?: AbortSignal) => readWalletActivity(wallet, history.slice(0, limit), signal, games)
}

export async function readWalletActivity(wallet: Wallet, history: readonly Activity[], signal?: AbortSignal,
  verified = new Map<string, VerifiedGame>()):
  Promise<ReadonlyMap<string, WalletActivityDetails>> {
  const members = walletTransactions(history)
  const matches: Matches = new Map()
  if (!members.size) return new Map()
  signal?.throwIfAborted()
  function addPayout({ txid, payout, detail }: VerifiedGame) {
    if (payout > 0 && detail.game) addMatch(matches, txid, TxType.TxReceived, payout,
      { ...detail, kind: 'payout', label: games[detail.game].label + ' payout' })
  }
  const entries = [...members].filter(([id, txs]) => {
    const game = verified.get(id)
    if (!game || !txs.some(tx => tx.direction === TxType.TxSent && tx.amount === game.stake)) return true
    addMatch(matches, id, TxType.TxSent, game.stake, game.detail)
    addPayout(game)
    return false
  })
  if (!entries.length) return rowDetails(history, matches)
  const client = await arkade.Arkade.connect({
    arkade: { getInfo: () => displayOperatorInfo(wallet) }, indexer: wallet.indexerProvider, network: wallet.network,
  })
  try {
    const [pools, scripts] = await Promise.all([indexedPools(client, signal), ownedPayoutScripts(wallet)])
    signal?.throwIfAborted()
    if (!pools.length) return rowDetails(history, matches)
    const read = createPoolTransactionReader(wallet.indexerProvider)
    const receipt = createBeaconReceiptReader(client, scripts, { batchInputs: true })
    const bootstraps = new Map<IndexedPool, Promise<unknown>>()
    const poolReports = new Map<IndexedPool, ReturnType<typeof readPoolActivity>>()
    const verify = (pool: IndexedPool) => {
      const existing = bootstraps.get(pool)
      if (existing) return existing
      const next = readPoolBootstrapSources(pool.vault, pool.descriptor, read)
      bootstraps.set(pool, next)
      return next
    }

    const wager = async (pool: IndexedPool, source: Transaction, sent: WalletTx, direct = false) => {
      const bytes = packet(source, BEACON_ORDER_PACKET)
      if (!bytes) return
      const { script, code, stakeSats } = decodeArcadeTicket(bytes)
      if (sent.amount !== stakeSats || (!direct && source.getOutput(0).amount !== BigInt(stakeSats)) ||
          !scripts.has(hex.encode(script))) return
      await verify(pool)
      const game = ticketVariant(code, bytes)?.game ?? gameForBet(code)
      const detail: WalletActivityDetails = { kind: 'wager', label: games[game].label + ' wager', poolId: pool.id, game, outcome: 'pending' }
      if (!direct) addMatch(matches, source.id, TxType.TxSent, stakeSats, detail)
      let verifiedAdmission = false
      const result = await receipt(pool.descriptor, source.id, undefined, direct ? evidence => {
        verifiedAdmission = evidence.admissionTxid === source.id && evidence.orderTxid === source.id &&
          evidence.slot === 0 && evidence.stakeSats === stakeSats && evidence.code === code
      } : undefined)
      if (direct) {
        if (!verifiedAdmission || result === 'refunded') return
        addMatch(matches, source.id, TxType.TxSent, stakeSats, detail)
      }
      if (!result) return
      detail.outcome = result === 'refunded' ? 'refunded'
        : result.payoutSats > stakeSats ? 'won' : result.payoutSats === 0 ? 'lost' : undefined
      if (result === 'refunded') {
        const original = await wallet.indexerProvider.getVtxos({ outpoints: [{ txid: source.id, vout: 0 }], spendableOnly: false })
        const first = original.vtxos.find(coin => coin.txid === source.id && coin.vout === 0)
        if (!first) return
        const funding = first.settledBy && !first.arkTxId
          ? await followBeaconRenewals(client, first, hex.decode(pool.wager), [BEACON_ORDER_PACKET]) : first
        if (funding.arkTxId) addMatch(matches, funding.arkTxId, TxType.TxReceived, stakeSats,
          { ...detail, kind: 'refund', label: games[game].label + ' refund' })
        return
      }
      const settled = { stake: stakeSats, detail, txid: result.txid, payout: result.payoutSats }
      if (!signal?.aborted) {
        verified.set(source.id, settled)
        if (verified.size > 128) verified.delete(verified.keys().next().value!)
      }
      addPayout(settled)
    }

    const liquidity = async (pool: IndexedPool, source: Transaction, sent: WalletTx) => {
      const bytes = packet(source, LIQUIDITY_ORDER_PACKET)
      if (!bytes) return
      const terms = decodeLiquidityOrder(bytes), isDeposit = terms.kind === 'deposit'
      if (!scripts.has('5120' + hex.encode(terms.payout))) return
      const amount = source.getOutput(0).amount
      if (amount === undefined || BigInt(sent.amount) !== amount) return
      await verify(pool)
      const detail: WalletActivityDetails = {
        kind: isDeposit ? 'pool-deposit' : 'pool-withdrawal',
        label: isDeposit ? 'Pool deposit' : terms.cashOnly ? 'Shares sent for cash-only withdrawal' : 'Shares sent for withdrawal',
        poolId: pool.id, outcome: 'pending',
      }
      addMatch(matches, source.id, TxType.TxSent, sent.amount, detail)
      const result = await recoverLiquidityOutcome(client, pool.descriptor, source.id)
      if (!result) return
      detail.outcome = result.refunded ? 'refunded' : undefined
      addMatch(matches, result.txid, TxType.TxReceived, Number(result.memberSats), {
        ...detail, kind: result.refunded ? 'refund' : detail.kind,
        label: result.refunded ? 'Pool transfer refund' : isDeposit ? 'Pool shares issued'
          : terms.cashOnly ? 'Cash-only withdrawal' : 'Pool withdrawal',
        fundingTxid: source.id,
      })
    }

    const direct = async (pool: IndexedPool, source: Transaction) => {
      const { id, descriptor, snapshot } = pool
      const member = source.getOutput(1)
      if (!member.script || !scripts.has(hex.encode(member.script))) return
      const asset = Extension.fromTx(source).getAssetPacket()
      if (!asset?.groups.some(group => group.assetId?.toString() === descriptor.shareAssetId)) return
      // An LP-only batch can look exactly like a direct staged transfer. Its
      // funding order is already verified by liquidity() above. Counting that
      // proof twice would make both wallet rows ambiguous.
      const liquidityVin = descriptor.beacon.pairedDirect === 1 ? 1 : source.inputsLength - 1
      const input = source.inputsLength >= 2 ? source.getInput(liquidityVin) : undefined
      const checkpoint = input?.txid && input.index === 0 ? await read(hex.encode(input.txid)) : undefined
      const staged = checkpoint?.inputsLength === 1 ? checkpoint.getInput(0) : undefined
      if (pool.liquidity && staged?.witnessUtxo?.script && hex.encode(staged.witnessUtxo.script) === pool.liquidity) return
      let report = poolReports.get(pool)
      if (!report) {
        report = (async () => {
          await verify(pool)
          const current = snapshot ?? await readPoolSnapshot(pool.vault, descriptor, wallet.indexerProvider)
          if (!current) throw new Error('Pool history is not yet indexed')
          return readPoolActivity(client, descriptor, current, { eventTxids: new Set(members.keys()) })
        })()
        poolReports.set(pool, report)
      }
      const event = (await report).events.find(value => value.txid === source.id)
      if (event?.kind !== 'deposit' && event?.kind !== 'withdrawal') return
      // The SDK reports the wallet coin staged for the vault and the change returned
      // by the vault as separate transfers. Trace the second input through its
      // checkpoint. Only join both sides when the wallet delta matches the pool.
      if (source.inputsLength === 2 && member.amount !== undefined) {
        if (staged?.txid && staged.index === 0 && staged.witnessUtxo) {
          const fundingTxid = hex.encode(staged.txid)
          const spent = staged.witnessUtxo.amount
          const amount = BigInt(event.amountSats)
          const deposit = event.kind === 'deposit'
          if (member.amount - spent === (deposit ? -amount : amount)) {
            const kind = deposit ? 'pool-deposit' : 'pool-withdrawal'
            addMatch(matches, fundingTxid, TxType.TxSent, Number(spent), {
              kind, poolId: id, label: deposit ? 'Deposit funding' : 'Shares sent for withdrawal',
            })
            addMatch(matches, source.id, TxType.TxReceived, Number(member.amount), {
              kind, poolId: id, label: deposit ? 'Pool shares issued' : 'Withdrawal proceeds', fundingTxid,
            })
            return
          }
        }
      }
      if (event?.kind === 'deposit') {
        const amount = Number(event.amountSats)
        addMatch(matches, source.id, TxType.TxSent, amount, { kind: 'pool-deposit', label: 'Pool deposit', poolId: id })
      } else if (event?.kind === 'withdrawal') {
        const amount = Number(event.amountSats)
        addMatch(matches, source.id, TxType.TxReceived, amount,
          { kind: 'pool-withdrawal', label: 'Pool withdrawal', poolId: id, amountSats: amount })
      }
    }

    const uniquePools = [...new Map(pools.map(pool => [pool.descriptor.controlAssetId, pool])).values()]
    const byWager = new Map(uniquePools.map(pool => [pool.wager, pool]))
    const byLiquidity = new Map(uniquePools.flatMap(pool => pool.liquidity ? [[pool.liquidity, pool] as const] : []))
    const byVault = new Map(uniquePools.map(pool => [hex.encode(pool.vault.pkScript), pool]))
    for (let i = 0; i < entries.length; i += 24) {
      signal?.throwIfAborted()
      await Promise.allSettled(entries.slice(i, i + 24).map(async ([id, txs]) => {
        const source = await read(id), output = source?.getOutput(0).script
        if (!source || !output || signal?.aborted) return
        const script = hex.encode(output)
        const sent = txs.find(tx => tx.direction === TxType.TxSent)
        const vault = byVault.get(script)
        if (sent) {
          const wagerPool = byWager.get(script), liquidityPool = byLiquidity.get(script)
          if (wagerPool) return wager(wagerPool, source, sent)
          if (liquidityPool) return liquidity(liquidityPool, source, sent)
          if (vault?.descriptor.beacon.directAdmission === 1 && packet(source, BEACON_ORDER_PACKET)) {
            return wager(vault, source, sent, true)
          }
        }
        if (vault) await direct(vault, source)
      }))
    }
    signal?.throwIfAborted()
    return rowDetails(history, matches)
  } finally { client.dispose() }
}
