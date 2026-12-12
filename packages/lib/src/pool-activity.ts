import { asset, Extension, getAllNormalizedVtxos, isVtxoSpent, Transaction, type arkade } from '@arkade-os/sdk'
import { summarizeVaultActivity, traceVaultLineage } from '@arkade-os/spellbook/token-vault'
import { base64, hex } from '@scure/base'
import {
  createPoolGameVault, POOL_RESERVE_SATS, poolGamePositionFromSource, verifyPoolBootstrap,
  type PoolGameDescriptor, type PoolGameSnapshot, type PoolGameState,
} from './pool-game-vault'

// Keep only decoded states, never the PSBTs. A client reading a new vault or a
// different lineage must rebuild the history before replacing this prefix.
type Point = PoolGameState & { txid: string; lockedStakeSats: bigint }
const verified = new WeakMap<arkade.Arkade, { policy: string; points: Point[] }>()

export class PoolHeadChanged extends Error {}
export class PoolReportMismatch extends Error {}

export async function readPoolActivity(client: arkade.Arkade, descriptor: PoolGameDescriptor, snapshot: PoolGameSnapshot,
  options: { requireCurrent?: boolean } = {}) {
  const indexer = client.indexer
  if (!indexer || snapshot.outpoint.vout !== 0) throw new Error('Missing pool index')
  const vault = createPoolGameVault(client, descriptor)
  const script = hex.encode(vault.pkScript)
  const [bootstrap, coins] = await Promise.all([
    verifyPoolBootstrap(vault, descriptor, indexer),
    getAllNormalizedVtxos(indexer, [script], { spendableOnly: false }),
  ])
  const head = snapshot.outpoint.txid
  const outputs = coins.filter(c => c.vout === 0 && c.script === script && c.assets?.length === 1 &&
    c.assets[0].assetId === descriptor.controlAssetId && c.assets[0].amount === 1n)
  if (options.requireCurrent) {
    const current = outputs.filter(c => !isVtxoSpent(c))
    if (current.length !== 1) throw new Error('No unique unspent vault output')
    if (current[0].txid !== head) throw new PoolHeadChanged('The indexed vault has moved')
  }
  const chain = traceVaultLineage(outputs, descriptor.bootstrapTxid, head)

  async function load(ids: string[]) {
    const found = new Map<string, Transaction>()
    for (let i = 0; i < ids.length; i += 24) {
      const group = ids.slice(i, i + 24)
      const { txs } = await indexer!.getVirtualTxs(group)
      for (const encoded of txs) {
        const tx = Transaction.fromPSBT(base64.decode(encoded))
        if (found.has(tx.id) || !group.includes(tx.id)) throw new Error('Unexpected pool history transaction')
        found.set(tx.id, tx)
      }
    }
    return ids.map(id => {
      const tx = found.get(id)
      if (!tx) throw new Error('Missing pool history transaction')
      return tx
    })
  }
  const cached = verified.get(client), policy = JSON.stringify(descriptor)
  const prefix = cached?.policy === policy && cached.points.every((p, i) =>
    chain[i]?.txid === p.txid && BigInt(chain[i].value) === POOL_RESERVE_SATS + p.navSats + p.lockedStakeSats)
    ? cached.points : []
  const sources = await load(chain.slice(prefix.length).map(c => c.txid))
  const points = prefix.concat(sources.map((tx, i) => {
    const coin = chain[prefix.length + i]
    const { state } = poolGamePositionFromSource(vault, descriptor, coin, tx, coin)
    if (BigInt(coin.value) !== tx.getOutput(0).amount) throw new Error('Pool history amount mismatch')
    return { ...state, txid: tx.id, lockedStakeSats: BigInt(coin.value) - POOL_RESERVE_SATS - state.navSats }
  }))
  const tip = points[points.length - 1]
  if (points[0].navSats !== bootstrap.navSats || points[0].supply !== bootstrap.supply ||
      tip.navSats.toString() !== snapshot.navSats || tip.supply.toString() !== snapshot.supply ||
      tip.phase !== snapshot.phase || tip.batch?.round !== snapshot.batch?.round ||
      tip.batch?.ticketsHex !== snapshot.batch?.ticketsHex || String(chain[chain.length - 1].value) !== snapshot.valueSats) {
    throw new PoolReportMismatch('Pool history does not reconcile to the current snapshot')
  }

  const summary = summarizeVaultActivity(points, descriptor.beacon)
  const checks: { id: string; previous: typeof chain[number] }[] = []
  for (const { index, kind } of summary.events.slice(Math.max(1, prefix.length))) {
    const previous = chain[index - 1], tx = sources[index - prefix.length]
    const proof = Extension.fromTx(tx).getAssetPacket()?.groups.find(g =>
      g.assetId?.toString() === descriptor.controlAssetId)?.inputs[0]?.input.type === asset.AssetInputType.Proof
    if (kind === 'renewal') {
      if (!proof || previous.arkTxId || points[index].batch?.round !== points[index - 1].batch?.round ||
        points[index].batch?.ticketsHex !== points[index - 1].batch?.ticketsHex) throw new Error('Invalid pool renewal')
    } else {
      const input = tx.getInput(0)
      if (proof || previous.arkTxId !== tx.id || !input.txid || input.index !== 0) throw new Error('Invalid vault continuation')
      checks.push({ id: hex.encode(input.txid), previous })
    }
  }
  const checkpoints = await load(checks.map(c => c.id))
  checkpoints.forEach((tx, i) => {
    const input = tx.getInput(0), { previous } = checks[i]
    if (tx.inputsLength !== 1 || !input.txid || hex.encode(input.txid) !== previous.txid || input.index !== previous.vout ||
        input.witnessUtxo?.amount !== BigInt(previous.value) || hex.encode(input.witnessUtxo.script) !== script) {
      throw new Error('Pool history checkpoint does not match the previous vault')
    }
  })
  verified.set(client, { policy, points })
  const { events, ...totals } = summary
  return {
    head, initialSupply: bootstrap.supply.toString(), supply: tip.supply.toString(),
    ...Object.fromEntries(Object.entries(totals).map(([field, amount]) => [field, amount.toString()])) as {
      [K in keyof typeof totals]: string
    },
    events: events.slice(-60).reverse().map(({ index, kind, amountSats, feeSats, stakeSats, payoutSats }) => ({
      txid: chain[index].txid, kind, amountSats: amountSats.toString(), feeSats: feeSats.toString(),
      stakeSats: stakeSats.toString(), payoutSats: payoutSats.toString(),
      round: (points[index].batch ?? points[index - 1]?.batch)?.round,
    })),
  }
}

export type PoolActivityReport = Awaited<ReturnType<typeof readPoolActivity>>

/** Compare the complete public report, including event order. JSON key order is irrelevant. */
export function matchesPoolActivity(indexed: PoolActivityReport, reported: PoolActivityReport) {
  function sameFields<T extends object>(actual: T, claim: T) {
    return Object.keys(actual).every(key => actual[key as keyof T] === claim[key as keyof T])
  }
  const { events, ...totals } = indexed
  return sameFields(totals, reported) && events.length === reported.events.length &&
    events.every((row, i) => !!reported.events[i] && sameFields(row, reported.events[i]))
}
