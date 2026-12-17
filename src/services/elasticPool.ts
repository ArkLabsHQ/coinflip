import { elasticEquity, ELASTIC_VAULT_LIMITS as limits } from '@arkade-os/spellbook/elastic-vault'
import { elasticDescriptors } from 'arkade-coinflip/dist/pool-protocol.js'
import type { PoolGameDescriptor, PoolGameSnapshot } from 'arkade-coinflip/dist/pool-game-vault.js'

type Head = PoolGameSnapshot | null | undefined

/** A partial withdrawal carries each game at its own control index, including funded games. */
export function elasticHead(descriptor: PoolGameDescriptor, snapshot: Head): snapshot is PoolGameSnapshot {
  const point = snapshot?.outpoint
  if (!point || !/^[0-9a-f]{64}$/.test(point.txid) || !/^[1-9]\d{0,12}$/.test(snapshot.supply) ||
      BigInt(snapshot.supply) > limits.maxSupply || !/^(0|[1-9]\d{0,6})$/.test(snapshot.navSats)) return false
  try {
    const index = elasticDescriptors(descriptor).findIndex(d => d.controlAssetId === descriptor.controlAssetId)
    const nav = BigInt(snapshot.navSats), active = snapshot.activeCount
    if (index === 0) return point.vout === 0 && snapshot.phase === 'idle' && nav > 0n && nav <= limits.maxTreasury &&
      active !== undefined && Number.isInteger(active) && active >= 0 && active <= limits.slotCount
    if (index < 1 || nav > limits.maxSlotNav || (snapshot.phase !== 'idle' && (snapshot.phase !== 'funded' || !nav))) return false
    if (point.vout === index + 1) return point.txid === descriptor.bootstrapTxid
      ? snapshot.phase === 'idle' : descriptor.beacon.partialFill === 1
    return point.vout === 0 || (snapshot.phase === 'idle' && point.vout === 1)
  } catch { return false }
}

/** The treasury alone records current supply. Game supplies can predate an LP transfer. */
export function elasticEvidence(descriptor: PoolGameDescriptor, bank: Head, games: readonly Head[]) {
  if (!elasticHead(descriptor, bank)) return
  const [treasury, ...gamesInPool] = elasticDescriptors(descriptor)
  if (descriptor.controlAssetId !== treasury.controlAssetId || games.length !== limits.slotCount) return
  const gameSnapshots: PoolGameSnapshot[] = []
  for (const [i, game] of games.entries()) {
    if (!elasticHead(gamesInPool[i], game)) return
    gameSnapshots.push(game)
  }
  const equity = elasticEquity({
    outpoint: bank.outpoint, navSats: BigInt(bank.navSats), supply: BigInt(bank.supply), activeCount: bank.activeCount,
  }, gameSnapshots.map(game => ({ outpoint: game.outpoint, navSats: BigInt(game.navSats) })), limits.slotCount)
  if (equity) return { evidence: { descriptor, snapshot: bank, gameSnapshots }, equity }
}
