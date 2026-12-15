import { onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue'
import { arkade, type Wallet } from '@arkade-os/sdk'
import { quoteVaultPosition } from '@arkade-os/spellbook/token-vault'
import { hostedArcade, poolDisplayName, poolLink } from '@/services/arcadeLane'
import { shareAssets } from '@/services/mutinynet.json'
import { discoverWalletPools, readWalletPool, rememberHistoryVault } from '@/services/walletPools'
import { displayOperatorInfo } from '@/services/displayOperator'
import { elasticEvidence } from '@/services/elasticPool'
import { requestPositionCosts, type PoolEvidence, type PositionCosts } from '@/services/poolCheck'
import type { TableStatus } from '@/services/beaconMarket'
import { totalShareLotSats } from '@/utils/shareLotSats'
import { withTimeout } from '@/utils/withTimeout'

export interface WalletPoolPosition {
  id: string
  name: string
  href: string
  state: 'held' | 'empty' | 'unavailable' | 'pending'
  withdrawOnly?: boolean
  shareUnits?: bigint
  heldSats?: bigint
  netSats?: bigint
  costSats?: bigint
  pnlSats?: bigint
  returnStatus?: 'checking' | 'known' | 'unknown'
}

type WalletPositionsStatus = 'idle' | 'loading' | 'ready' | 'error'
const POSITION_READ_TIMEOUT_MS = 8_000
function rowFor(id: string): WalletPoolPosition {
  return { id, name: poolDisplayName(id), href: poolLink(id, '/pool'), state: 'unavailable' }
}

function operatorEndpoint(value: unknown) {
  if (typeof value !== 'string') return
  const url = new URL(value)
  if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) {
    return url.href.replace(/\/$/, '')
  }
}

function loadPositionModules() {
  return Promise.all([import('arkade-coinflip/dist/pool-game-vault.js'), import('@/services/beaconLiquidity')])
}

async function loadPoolPosition(wallet: Wallet, id: string, modules: () => ReturnType<typeof loadPositionModules>,
  connect: () => Promise<arkade.Arkade>, readCoins: () => ReturnType<Wallet['getSpendableVtxos']>, signal: AbortSignal) {
  const state = await readWalletPool(id, wallet.network.name, signal)
  signal.throwIfAborted()
  const descriptor = state?.descriptor
  const endpoint = operatorEndpoint(descriptor?.operatorUrl)
  if (!descriptor || !endpoint || !('serverUrl' in wallet.arkProvider) ||
      hostedArcade && descriptor.shareAssetId !== (id === 'paired' ? shareAssets.paired : shareAssets.elastic) ||
      endpoint !== operatorEndpoint(wallet.arkProvider.serverUrl)) {
    throw new Error('Pool does not match the connected wallet')
  }
  const [vault, liquidity] = await modules()
  signal.throwIfAborted()
  const client = await connect()
  signal.throwIfAborted()
  const contract = vault.createPoolGameVault(client, descriptor)
  const [coins] = await Promise.all([
    liquidity.vaultLiquidityCoins(wallet, client, descriptor, readCoins),
    vault.verifyPoolBootstrap(contract, descriptor, wallet.indexerProvider),
  ])
  rememberHistoryVault(id, descriptor)
  // Use the same redemption order as the LP page, with renewable lots last.
  const lots: TableStatus['shareLots'] = []
  for (const [group, ready] of [[coins.shareCoins, true], [coins.agingShareCoins, false]] as const) {
    for (const { txid, vout, assets, value } of group) lots.push({ txid, vout, shares: assets![0].amount, ready, value })
  }
  let evidence: PoolEvidence | undefined
  if (lots.length) {
    signal.throwIfAborted()
    if (descriptor.beacon.elasticDirect === 1) {
      const [bank, ...games] = await vault.readElasticPoolSnapshots(client, descriptor, wallet.indexerProvider)
      return { lots, evidence: elasticEvidence(descriptor, bank, games) }
    }
    const paired = descriptor.beacon.pairedDirect === 1
    const [snapshot, peerSnapshot] = paired
      ? await vault.readPairedPoolSnapshots(client, descriptor, wallet.indexerProvider)
      : [await vault.readPoolSnapshot(contract, descriptor, wallet.indexerProvider).catch(() => undefined)]
    if (snapshot && (!paired || peerSnapshot && snapshot.supply === peerSnapshot.supply)) {
      evidence = { descriptor, snapshot, ...(peerSnapshot && { peerSnapshot }) }
    }
  }
  return { lots, evidence }
}

function quote(evidence: PoolEvidence | undefined, lots: TableStatus['shareLots'], costs?: PositionCosts) {
  if (!evidence) return
  const { descriptor, snapshot, peerSnapshot } = evidence
  try {
    const equity = BigInt(snapshot.navSats) + BigInt(peerSnapshot?.navSats ?? 0) +
      (evidence.gameSnapshots ?? []).reduce((total, game) => total + BigInt(game.navSats), 0n)
    return quoteVaultPosition(equity, BigInt(snapshot.supply), lots.map(({ shares }, index) => ({
      shares, costSats: Array.isArray(costs) ? costs[index] : undefined,
    })), descriptor.beacon.withdrawalFeeBps)
  } catch { /* Indexed share lots can catch up before the head. Wait for a matching read. */ }
}

export function useWalletPositions(wallet: Readonly<Ref<Wallet | null>>, enabled: Readonly<Ref<boolean>>) {
  const positions = shallowRef<WalletPoolPosition[]>([])
  const status = ref<WalletPositionsStatus>('idle')
  let reading: AbortController | undefined

  function stop() {
    reading?.abort()
    reading = undefined
    positions.value = []
    status.value = 'idle'
  }

  async function refresh() {
    stop()
    const account = wallet.value
    if (!account || !enabled.value) return
    const controller = new AbortController()
    const { signal } = controller
    reading = controller
    // Both are scoped to this wallet refresh. Each pool still independently
    // verifies its contract and head. A new refresh starts its own reads.
    let client: Promise<arkade.Arkade> | undefined
    let readsFinished = false
    const connect = () => {
      if (readsFinished) throw new Error('Pool position read has ended')
      return client ??= arkade.Arkade.connect({
        arkade: { getInfo: () => displayOperatorInfo(account) }, indexer: account.indexerProvider, network: account.network,
      })
    }
    let coins: ReturnType<Wallet['getSpendableVtxos']> | undefined
    const current = () => reading === controller && !signal.aborted && wallet.value === account && enabled.value
    const publish = (row: WalletPoolPosition) => {
      if (current()) positions.value = positions.value.map(prior => prior.id === row.id ? row : prior)
    }
    status.value = 'loading'
    try {
      const { ids, complete } = await discoverWalletPools(signal)
      if (!current()) return
      const rows = ids.map(rowFor)
      positions.value = rows
      let modules: ReturnType<typeof loadPositionModules> | undefined
      const loadModules = () => modules ??= loadPositionModules()
      const readCoins = () => coins ??= loadModules().then(([, liquidity]) => liquidity.spendablePoolCoins(account))
      const spendable = await withTimeout(readCoins(), POSITION_READ_TIMEOUT_MS, 'Read wallet assets')
      if (!current()) return
      const assets = new Set(spendable.flatMap(coin => coin.assets?.map(asset => asset.assetId) ?? []))
      if (hostedArcade) {
        if (account.network.name !== 'mutinynet') throw new Error('Unexpected wallet network')
        const paired = { ...rowFor('paired'), withdrawOnly: true }
        if (assets.has(shareAssets.paired)) positions.value = [...rows, paired]
        else {
          const [, liquidity] = await loadModules()
          const pending = await withTimeout(liquidity.pendingVaultLiquidity(account, {
            network: 'mutinynet', controlAssetId: shareAssets.paired.slice(0, 64) + '0000',
          }), POSITION_READ_TIMEOUT_MS, 'Read saved transfer')
          if (!current()) return
          if (pending) positions.value = [...rows, { ...paired, state: 'pending' }]
        }
      }
      await Promise.all(positions.value.map(async row => {
        if (row.state === 'pending') return
        if (!assets.size || hostedArcade && !row.withdrawOnly && !assets.has(shareAssets.elastic)) {
          return publish({ ...row, state: 'empty', shareUnits: 0n })
        }
        try {
          const { lots, evidence } = await withTimeout(loadPoolPosition(account, row.id, loadModules, connect, readCoins, signal), POSITION_READ_TIMEOUT_MS,
            'Read wallet pool position')
          if (!current()) return
          if (!lots.length) return publish(hostedArcade ? row : { ...row, state: 'empty', shareUnits: 0n })
          const estimate = quote(evidence, lots)
          const held: WalletPoolPosition = {
            ...row, state: 'held', shareUnits: lots.reduce((total, lot) => total + lot.shares, 0n),
            heldSats: totalShareLotSats(lots),
            netSats: estimate?.payoutSats, returnStatus: evidence ? 'checking' : 'unknown',
          }
          publish(held)
          if (!evidence) return
          // Public snapshots and wallet-local metadata do not establish acquisition costs.
          const cancel = requestPositionCosts(evidence, lots, costs => {
            const checked = quote(evidence, lots, costs)
            publish({
              ...held, netSats: costs === 'changed' ? undefined : held.netSats,
              costSats: checked?.costSats, pnlSats: checked?.pnlSats,
              returnStatus: checked?.pnlSats === undefined ? 'unknown' : 'known',
            })
          })
          signal.addEventListener('abort', cancel, { once: true })
        } catch { publish(row) }
      }))
      if (current()) status.value = complete ? 'ready' : 'error'
    } catch { if (current()) status.value = 'error' }
    finally {
      readsFinished = true
      void client?.then(connected => connected.dispose()).catch(() => undefined)
    }
  }

  watch([wallet, enabled], () => { void refresh() }, { immediate: true, flush: 'sync' })
  onScopeDispose(stop)
  return { positions, status, refresh }
}
