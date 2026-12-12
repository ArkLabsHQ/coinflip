import { asset, Extension, getAllNormalizedVtxos, Transaction, type arkade, type VirtualCoin } from '@arkade-os/sdk'
import { summarizeVaultActivity } from '@arkade-os/spellbook/token-vault'
import { base64, hex } from '@scure/base'
import {
  createPoolGameVault, POOL_RESERVE_SATS, poolGamePositionFromSource, verifyPoolBootstrap,
  type PoolGameDescriptor, type PoolGameSnapshot, type PoolGameState,
} from './pool-game-vault'

// Keep only decoded states, never the PSBTs. A client reading a new vault or a
// different lineage must rebuild the history before replacing this prefix.
type Point = PoolGameState & { txid: string; lockedStakeSats: bigint }
const verified = new WeakMap<arkade.Arkade, { policy: string; points: Point[] }>()

function lineage(coins: VirtualCoin[], seed: string, head: string) {
  const byId = new Map(coins.map(coin => [coin.txid, coin]))
  const seen = new Set<string>()
  const chain: VirtualCoin[] = []
  let current = byId.get(seed)
  while (current && !seen.has(current.txid)) {
    chain.push(current)
    seen.add(current.txid)
    if (current.txid === head) return chain
    if (current.arkTxId) current = byId.get(current.arkTxId)
    else {
      const prior = current
      const next = coins.filter(c => !c.isPreconfirmed && prior.settledBy &&
        c.commitmentTxIds?.includes(prior.settledBy) && c.value === prior.value && !seen.has(c.txid))
      if (next.length !== 1) break
      current = next[0]
    }
  }
  throw new Error('Pool history is incomplete or ambiguous')
}

export async function readPoolActivity(client: arkade.Arkade, descriptor: PoolGameDescriptor, snapshot: PoolGameSnapshot) {
  const indexer = client.indexer
  if (!indexer || snapshot.outpoint.vout !== 0) throw new Error('Missing pool index')
  const vault = createPoolGameVault(client, descriptor)
  const script = hex.encode(vault.pkScript)
  const [bootstrap, coins] = await Promise.all([
    verifyPoolBootstrap(vault, descriptor, indexer),
    getAllNormalizedVtxos(indexer, [script], { spendableOnly: false }),
  ])
  const head = snapshot.outpoint.txid
  const chain = lineage(coins.filter(c => c.vout === 0 && c.script === script && c.assets?.length === 1 &&
    c.assets[0].assetId === descriptor.controlAssetId && c.assets[0].amount === 1n), descriptor.bootstrapTxid, head)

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
    throw new Error('Pool history does not reconcile to the current snapshot')
  }

  const summary = summarizeVaultActivity(points, descriptor.beacon)
  const checks: { id: string; previous: VirtualCoin }[] = []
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
