import { elasticDescriptors } from 'arkade-coinflip/dist/pool-protocol.js'
import type { PoolGameDescriptor, PoolGameSnapshot } from 'arkade-coinflip/dist/pool-game-vault.js'
import type { PoolEvidence } from './poolCheck'

type Head = PoolGameSnapshot | null | undefined

/** Split/merge uses output 1. Only activation may use the original group index. */
export function elasticHead(descriptor: PoolGameDescriptor, snapshot: Head): snapshot is PoolGameSnapshot {
  const point = snapshot?.outpoint
  if (!point || !/^[0-9a-f]{64}$/.test(point.txid) || !/^[1-9]\d{0,12}$/.test(snapshot.supply) ||
      Number(snapshot.supply) > 1_000_000_000_000 || !/^(0|[1-9]\d{0,6})$/.test(snapshot.navSats)) return false
  try {
    const index = elasticDescriptors(descriptor).findIndex(d => d.controlAssetId === descriptor.controlAssetId)
    const nav = Number(snapshot.navSats), active = snapshot.activeCount
    if (index === 0) return point.vout === 0 && snapshot.phase === 'idle' && nav > 0 && nav <= 5_000_000 &&
      active !== undefined && Number.isInteger(active) && active >= 0 && active <= 4
    if (index < 1 || nav > 1_000_000 || (snapshot.phase !== 'idle' && (snapshot.phase !== 'funded' || !nav))) return false
    return point.vout === 0 || (snapshot.phase === 'idle' &&
      (point.vout === 1 || point.txid === descriptor.bootstrapTxid && point.vout === index + 1))
  } catch { return false }
}

/** The treasury alone records current supply. Game supplies can predate an LP transfer. */
export function elasticEvidence(descriptor: PoolGameDescriptor, bank: Head, games: readonly Head[]): PoolEvidence | undefined {
  if (!elasticHead(descriptor, bank) || games.length !== 4) return
  const [treasury, ...gamesInPool] = elasticDescriptors(descriptor)
  if (descriptor.controlAssetId !== treasury.controlAssetId) return
  const points = new Set([bank.outpoint.txid + ':0'])
  const gameSnapshots: PoolGameSnapshot[] = []
  for (const [i, game] of games.entries()) {
    if (!elasticHead(gamesInPool[i], game)) return
    const id = game.outpoint.txid + ':' + game.outpoint.vout
    if (points.has(id)) return
    points.add(id)
    gameSnapshots.push(game)
  }
  if (bank.activeCount !== gameSnapshots.filter(s => s.navSats !== '0').length) return
  return { descriptor, snapshot: bank, gameSnapshots }
}
