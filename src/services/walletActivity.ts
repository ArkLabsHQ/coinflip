import { arkade, Extension, TxType, type Activity, type ArkTransaction, type Transaction, type Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { createBeaconReceiptReader } from 'arkade-coinflip/beacon-vault'
import { decodeArcadeTicket } from 'arkade-coinflip/beacon-receipt'
import { gameForBet, ticketVariant, type ArcadeGame } from 'arkade-coinflip/beacon-market'
import { liquidityOrderContract, recoverLiquidityOutcome } from 'arkade-coinflip/liquidity-input'
import { decodeLiquidityOrder, LIQUIDITY_ORDER_PACKET } from 'arkade-coinflip/liquidity-order'
import { elasticDescriptors } from 'arkade-coinflip/dist/pool-protocol.js'
import { createPoolGameVault, createPoolTransactionReader, readPoolBootstrapSources, type PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'
import { games } from '@/components/arcade/games'
import { ownedPayoutScripts } from './payoutScripts'
import { readHistoryVault } from './walletPools'
import { displayOperatorInfo } from './displayOperator'

export interface WalletActivityDetails {
  kind: 'wager' | 'payout' | 'pool-deposit' | 'pool-withdrawal' | 'refund'
  label: string
  game?: ArcadeGame
  outcome?: 'won' | 'lost' | 'pending' | 'refunded'
  fundingTxid?: string
  partial?: { burnShares: bigint; returnedShares: bigint }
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

function walletSpends(history: readonly Activity[]) {
  const members = new Map<string, number>()
  for (const activity of history) {
    for (const tx of activity.txs) {
      const id = tx.key.arkTxid
      if (txid.test(id) && Number.isSafeInteger(tx.amount) && memberDirection(tx) === TxType.TxSent) {
        members.set(id, tx.amount)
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
  const members = walletSpends(history)
  const matches: Matches = new Map()
  if (!members.size) return new Map()
  signal?.throwIfAborted()
  function addPayout({ txid, payout, detail }: VerifiedGame) {
    if (payout > 0 && detail.game) addMatch(matches, txid, TxType.TxReceived, payout,
      { ...detail, kind: 'payout', label: games[detail.game].label + ' payout' })
  }
  const entries = [...members].filter(([id, sent]) => {
    const game = verified.get(id)
    if (!game || sent !== game.stake) return true
    addMatch(matches, id, TxType.TxSent, game.stake, game.detail)
    addPayout(game)
    return false
  })
  if (!entries.length) return rowDetails(history, matches)
  const client = await arkade.Arkade.connect({
    arkade: { getInfo: () => displayOperatorInfo(wallet) }, indexer: wallet.indexerProvider, network: wallet.network,
  })
  try {
    const [bank, scripts] = await Promise.all([readHistoryVault(client.network.name, signal), ownedPayoutScripts(wallet)])
    signal?.throwIfAborted()
    if (!bank) return rowDetails(history, matches)
    const read = createPoolTransactionReader(wallet.indexerProvider)
    const receipt = createBeaconReceiptReader(client, scripts, { batchInputs: true })
    const indexedVault = (descriptor: PoolGameDescriptor) => {
      const vault = createPoolGameVault(client, descriptor)
      let proof: ReturnType<typeof readPoolBootstrapSources> | undefined
      return { descriptor, script: hex.encode(vault.pkScript), verify: () => proof ??= readPoolBootstrapSources(vault, descriptor, read) }
    }
    const [treasury, ...gameVaults] = elasticDescriptors(bank).map(indexedVault)
    const byGame = new Map(gameVaults.map(vault => [vault.script, vault]))
    const liquidityScript = hex.encode(liquidityOrderContract(client, bank).pkScript)

    const wager = async (vault: ReturnType<typeof indexedVault>, source: Transaction, sent: number) => {
      const bytes = packet(source, BEACON_ORDER_PACKET)
      if (!bytes) return
      const { script, code, stakeSats } = decodeArcadeTicket(bytes)
      if (sent !== stakeSats || !scripts.has(hex.encode(script))) return
      await vault.verify()
      let verifiedAdmission = false
      const result = await receipt(vault.descriptor, source.id, undefined, evidence => {
        verifiedAdmission = evidence.admissionTxid === source.id && evidence.orderTxid === source.id &&
          evidence.slot === 0 && evidence.stakeSats === stakeSats && evidence.code === code
      })
      if (!verifiedAdmission || result === 'refunded') return
      const game = ticketVariant(code, bytes)?.game ?? gameForBet(code)
      const detail: WalletActivityDetails = { kind: 'wager', label: games[game].label + ' wager', game, outcome: 'pending' }
      addMatch(matches, source.id, TxType.TxSent, stakeSats, detail)
      if (!result) return
      detail.outcome = result.payoutSats > stakeSats ? 'won' : result.payoutSats === 0 ? 'lost' : undefined
      const settled = { stake: stakeSats, detail, txid: result.txid, payout: result.payoutSats }
      if (!signal?.aborted) {
        verified.set(source.id, settled)
        if (verified.size > 128) verified.delete(verified.keys().next().value!)
      }
      addPayout(settled)
    }

    const liquidity = async (source: Transaction, sent: number) => {
      const bytes = packet(source, LIQUIDITY_ORDER_PACKET)
      if (!bytes) return
      const terms = decodeLiquidityOrder(bytes), isDeposit = terms.kind === 'deposit'
      if (!scripts.has('5120' + hex.encode(terms.payout))) return
      const amount = source.getOutput(0).amount
      if (amount === undefined || BigInt(sent) !== amount) return
      await treasury.verify()
      const detail: WalletActivityDetails = {
        kind: isDeposit ? 'pool-deposit' : 'pool-withdrawal',
        label: isDeposit ? 'Pool deposit' : terms.partialFill ? 'Shares sent for partial withdrawal'
          : terms.cashOnly ? 'Shares sent for cash-only withdrawal' : 'Shares sent for withdrawal',
        outcome: 'pending',
      }
      addMatch(matches, source.id, TxType.TxSent, sent, detail)
      const result = await recoverLiquidityOutcome(client, bank, source.id)
      if (!result) return
      detail.outcome = result.refunded ? 'refunded' : undefined
      addMatch(matches, result.txid, TxType.TxReceived, Number(result.memberSats), {
        ...detail, kind: result.refunded ? 'refund' : detail.kind,
        label: result.refunded ? 'Pool transfer refund' : isDeposit ? 'Pool shares issued'
          : terms.partialFill ? 'Partial withdrawal' : terms.cashOnly ? 'Cash-only withdrawal' : 'Pool withdrawal',
        ...(!result.refunded && terms.partialFill && result.burnShares !== undefined &&
          { partial: { burnShares: result.burnShares, returnedShares: result.memberShares } }),
        fundingTxid: source.id,
      })
    }

    for (let i = 0; i < entries.length; i += 24) {
      signal?.throwIfAborted()
      await Promise.allSettled(entries.slice(i, i + 24).map(async ([id, sent]) => {
        const source = await read(id), output = source?.getOutput(0).script
        if (!source || !output || signal?.aborted) return
        const script = hex.encode(output)
        if (script === liquidityScript) return liquidity(source, sent)
        const vault = byGame.get(script)
        if (vault) await wager(vault, source, sent)
      }))
    }
    signal?.throwIfAborted()
    return rowDetails(history, matches)
  } finally { client.dispose() }
}
