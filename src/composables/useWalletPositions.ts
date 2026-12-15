import { onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue'
import { arkade, type Wallet } from '@arkade-os/sdk'
import { quoteVaultPosition } from '@arkade-os/spellbook/token-vault'
import { hostedArcade } from '@/services/arcadeLane'
import { shareAssets } from '@/services/mutinynet.json'
import { readWalletPool, rememberHistoryVault } from '@/services/walletPools'
import { endpoint } from '@/services/walletNetwork'
import { displayOperatorInfo } from '@/services/displayOperator'
import { elasticEvidence } from '@/services/elasticPool'
import { requestPositionCosts, type PoolEvidence, type PositionCosts } from '@/services/poolCheck'
import type { TableStatus } from '@/services/beaconMarket'
import { totalShareLotSats } from '@/utils/shareLotSats'
import { withTimeout } from '@/utils/withTimeout'

interface WalletPoolPosition {
  shareUnits: bigint
  heldSats?: bigint
  netSats?: bigint
  costSats?: bigint
  pnlSats?: bigint
  returnStatus?: 'checking' | 'known' | 'unknown'
}

type WalletPositionsStatus = 'idle' | 'loading' | 'ready' | 'error'
const POSITION_READ_TIMEOUT_MS = 8_000

async function loadPoolPosition(wallet: Wallet, signal: AbortSignal) {
  if (hostedArcade && wallet.network.name !== 'mutinynet') throw new Error('Unexpected wallet network')
  const liquidity = await import('@/services/beaconLiquidity')
  signal.throwIfAborted()
  const spendable = await liquidity.spendablePoolCoins(wallet)
  signal.throwIfAborted()
  const lots: TableStatus['shareLots'] = []
  const assets = new Set(spendable.flatMap(coin => coin.assets?.map(asset => asset.assetId) ?? []))
  if (!assets.size || wallet.network.name === 'mutinynet' && !assets.has(shareAssets.elastic)) return { lots }

  const descriptor = await readWalletPool(wallet.network.name, signal)
  if (!descriptor || !('serverUrl' in wallet.arkProvider) || typeof wallet.arkProvider.serverUrl !== 'string' ||
      endpoint(descriptor.operatorUrl) !== endpoint(wallet.arkProvider.serverUrl)) {
    throw new Error('Pool does not match the connected wallet')
  }
  if (!assets.has(descriptor.shareAssetId)) return { lots }
  const vault = await import('arkade-coinflip/dist/pool-game-vault.js')
  signal.throwIfAborted()
  const client = await arkade.Arkade.connect({
    arkade: { getInfo: () => displayOperatorInfo(wallet) }, indexer: wallet.indexerProvider, network: wallet.network,
  })
  try {
    signal.throwIfAborted()
    const contract = vault.createPoolGameVault(client, descriptor)
    const [coins] = await Promise.all([
      liquidity.vaultLiquidityCoins(wallet, client, descriptor, async () => spendable),
      vault.verifyPoolBootstrap(contract, descriptor, wallet.indexerProvider),
    ])
    signal.throwIfAborted()
    rememberHistoryVault(descriptor)
    // Match the LP page's redemption order, with renewable lots last.
    for (const [group, ready] of [[coins.shareCoins, true], [coins.agingShareCoins, false]] as const) {
      for (const { txid, vout, assets, value } of group) lots.push({ txid, vout, shares: assets![0].amount, ready, value })
    }
    if (!lots.length) throw new Error('No verified share lots')
    const [bank, ...games] = await vault.readElasticPoolSnapshots(client, descriptor, wallet.indexerProvider).catch(() => [])
    return { lots, evidence: elasticEvidence(descriptor, bank, games) }
  } finally { client.dispose() }
}

function quote(evidence: PoolEvidence | undefined, lots: TableStatus['shareLots'], costs?: PositionCosts) {
  if (!evidence) return
  const { descriptor, snapshot } = evidence
  try {
    const equity = BigInt(snapshot.navSats) +
      (evidence.gameSnapshots ?? []).reduce((total, game) => total + BigInt(game.navSats), 0n)
    return quoteVaultPosition(equity, BigInt(snapshot.supply), lots.map(({ shares }, index) => ({
      shares, costSats: Array.isArray(costs) ? costs[index] : undefined,
    })), descriptor.beacon.withdrawalFeeBps)
  } catch { /* Indexed share lots can catch up before the head. Wait for a matching read. */ }
}

export function useWalletPositions(wallet: Readonly<Ref<Wallet | null>>) {
  const position = shallowRef<WalletPoolPosition>()
  const status = ref<WalletPositionsStatus>('idle')
  let reading: AbortController | undefined

  function stop() {
    reading?.abort()
    reading = undefined
    position.value = undefined
    status.value = 'idle'
  }

  async function refresh() {
    stop()
    const account = wallet.value
    if (!account) return
    reading = new AbortController()
    const { signal } = reading
    status.value = 'loading'
    try {
      const { lots, evidence } = await withTimeout(loadPoolPosition(account, signal), POSITION_READ_TIMEOUT_MS, 'Read wallet pool position')
      if (signal.aborted) return
      status.value = 'ready'
      if (!lots.length) return
      const held: WalletPoolPosition = {
        shareUnits: lots.reduce((total, lot) => total + lot.shares, 0n),
        heldSats: totalShareLotSats(lots),
        netSats: quote(evidence, lots)?.payoutSats, returnStatus: evidence ? 'checking' : 'unknown',
      }
      position.value = held
      if (!evidence) return
      const cancel = requestPositionCosts(evidence, lots, costs => {
        if (signal.aborted) return
        const checked = quote(evidence, lots, costs)
        position.value = {
          ...held, netSats: costs === 'changed' ? undefined : held.netSats,
          costSats: checked?.costSats, pnlSats: checked?.pnlSats,
          returnStatus: checked?.pnlSats === undefined ? 'unknown' : 'known',
        }
      })
      signal.addEventListener('abort', cancel, { once: true })
    } catch {
      if (!signal.aborted) {
        reading?.abort()
        status.value = 'error'
      }
    }
  }

  watch(wallet, () => { void refresh() }, { immediate: true, flush: 'sync' })
  onScopeDispose(stop)
  return { position, status, refresh }
}
