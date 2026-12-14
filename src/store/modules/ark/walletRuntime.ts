import type { ActionContext } from 'vuex'
import { ref } from 'vue'
import { hex } from '@scure/base'
import type { State as RootState } from '@/store'
import type { SettlementEvent, Wallet } from '@arkade-os/sdk'
import { initSwaps, destroySwaps } from '@/services/swaps'
import { singleFlight } from '@/utils/singleFlight'
import { isSyncConfirmed, type SyncSnapshot } from './balanceReady'
import { withTimeout, TIMEOUTS } from '@/utils/withTimeout'
import type { ArkServerInfo, ArkState } from './arkTypes'
import { getWalletNetwork, rememberWalletNetwork } from '@/services/walletNetwork'
import { readRateLimit } from '@/services/guestRequest'

type ArkCtx = ActionContext<ArkState, RootState>

export function regtestHost(): string {
  if (typeof window === 'undefined') return 'localhost'
  return window.location.hostname || 'localhost'
}

// SDK wallet instance (kept outside Vuex state to avoid reactivity issues with complex objects)
let sdkWallet: Wallet | null = null
let operations: typeof import('@/services/beaconTable') | undefined

// Load the signing path alongside the SDK. Once connected, user actions can
// begin synchronously, including the first click after a saved-wager recovery.
export function walletTable(connected: Wallet) {
  if (sdkWallet !== connected || !operations) throw new Error('Wallet no longer connected')
  return operations
}

let walletGeneration = 0
export const activityRevision = ref(0)
let historyRead: { revision: number; promise: Promise<void> } | undefined
// Share one boarding settlement between balance refreshes and manual requests.
const settleOnce = singleFlight(async (eventCallback?: (event: SettlementEvent) => void): Promise<string> => {
  const w = sdkWallet
  if (!w) throw new Error('Wallet not connected')
  try {
    await withTimeout(
      (async () => {
        const vm = await w.getVtxoManager()
        await vm.migrateDeprecatedSignerVtxos()
      })(),
      TIMEOUTS.submit,
      'signer migration',
    )
  } catch (e) {
    console.warn('pre-settle deprecated-signer migration failed (continuing):', e)
  }
  if (sdkWallet !== w) throw new Error('Wallet changed while preparing settlement')
  return withTimeout(w.settle(undefined, eventCallback), TIMEOUTS.settle, 'settle')
})
// Auto-reconnect backoff: a failed connect (slow load, arkd blip, reconnect
// after a redeploy) schedules a retry with capped exponential backoff so the
// client heals itself instead of stranding the user on "not connected".
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let reconnectAttempts = 0
let startupReadTimer: ReturnType<typeof setTimeout> | undefined
let stopJournalWatch: (() => void) | undefined
let incomingFundsStop: (() => void) | null = null
// Coalesce indexer events from one settlement into at most one trailing refresh.
const REFRESH_QUIET_MS = 1200
const REFRESH_MAX_WAIT_MS = 2500
let refreshTrailing: ReturnType<typeof setTimeout> | null = null
let refreshMaxWait: ReturnType<typeof setTimeout> | null = null
let refreshQuiet = true
function scheduleRefresh(dispatch: (type: string, payload?: unknown) => Promise<unknown>): void {
  const refresh = () => dispatch('refreshBalance').catch(() => { /* transient */ })
  const flush = () => {
    if (refreshTrailing) { clearTimeout(refreshTrailing); refreshTrailing = null }
    if (refreshMaxWait) { clearTimeout(refreshMaxWait); refreshMaxWait = null }
    refreshQuiet = true
    // A replacement output can change activity without changing a single balance.
    const generation = walletGeneration, before = activityRevision.value
    void refresh().then(() => {
      if (generation === walletGeneration && activityRevision.value === before) activityRevision.value++
    })
  }
  if (refreshQuiet) { refreshQuiet = false; refresh() } // leading edge — immediate
  if (refreshTrailing) clearTimeout(refreshTrailing)
  refreshTrailing = setTimeout(flush, REFRESH_QUIET_MS) // trailing once the burst goes quiet
  if (!refreshMaxWait) refreshMaxWait = setTimeout(flush, REFRESH_MAX_WAIT_MS) // cap for long bursts
}

async function releaseWallet(): Promise<void> {
  historyRead = undefined
  clearTimeout(startupReadTimer)
  startupReadTimer = undefined
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
  if (refreshTrailing) { clearTimeout(refreshTrailing); refreshTrailing = null }
  if (refreshMaxWait) { clearTimeout(refreshMaxWait); refreshMaxWait = null }
  refreshQuiet = true
  stopJournalWatch?.()
  stopJournalWatch = undefined
  const stop = incomingFundsStop
  const wallet = sdkWallet
  incomingFundsStop = null
  sdkWallet = null
  operations = undefined
  try {
    stop?.()
    await destroySwaps()
  } finally {
    await wallet?.dispose()
  }
}

export async function disconnect(): Promise<void> {
  walletGeneration++
  reconnectAttempts = 0
  await releaseWallet()
}

export function getSDKWallet(): Wallet | null {
  return sdkWallet
}

export const checkConnection = singleFlight(connectWallet)

async function connectWallet(ctx: ArkCtx) {
  const { commit, state, rootState, dispatch } = ctx
  const privateKey = rootState.wallet.privateKey
  const publicKey = rootState.wallet.publicKey || ''
  if (!privateKey) return null
  const generation = ++walletGeneration
  const current = () => generation === walletGeneration && rootState.wallet.privateKey === privateKey
  let candidate: Wallet | undefined
  try {
    commit('SET_STATUS', 'connecting')
    commit('SET_BALANCE_SYNCED', false)
    await releaseWallet()
    const [config, { Wallet, SingleKey, RestArkProvider, ESPLORA_URL }, { PoolIndexer }, { WalletExplorer }, table] = await Promise.all([
      getWalletNetwork(publicKey, state.server),
      import('@arkade-os/sdk'),
      import('arkade-coinflip/dist/pool-indexer.js'),
      import('@/services/walletExplorer'),
      import('@/services/beaconTable'),
    ])
    if (!current()) return null
    const { operatorUrl, network } = config
    const esploraUrl = config.esploraUrl || (network === 'regtest' ? 'http://' + regtestHost() + ':3000/api' : '')
    const wallet = await Wallet.create({
      identity: SingleKey.fromHex(privateKey),
      operatorProvider: new RestArkProvider(operatorUrl),
      indexerProvider: new PoolIndexer(operatorUrl),
      onchainProvider: name => new WalletExplorer(esploraUrl || ESPLORA_URL[name]),
      // Only confirmed boarding outputs are auto-settled by the app.
      settlementConfig: false,
      concurrentSpending: true,
    })
    candidate = wallet
    if (!current()) return null

    const operatorInfo = await wallet.getArkadeInfo()
    if (operatorInfo.network !== network) throw new Error('Wallet operator does not match the game network')
    const { restorePoolHolds, reconcilePoolHolds } = await import('@/services/fundedPoolJournal')
    await restorePoolHolds(wallet, { publicKey: hex.encode(await wallet.identity.xOnlyPublicKey()), network, operatorUrl })
    if (!current()) return null

    const syncCtx = publicKey + '@' + operatorUrl
    if (syncCtx !== localStorage.getItem('ark_last_sync_ctx')) {
      await wallet.clearSyncCursor()
      if (!current()) return null
      localStorage.setItem('ark_last_sync_ctx', syncCtx)
    }

    const [arkAddress, boardingAddress] = await Promise.all([wallet.getAddress(), wallet.getBoardingAddress()])
    if (!current()) return null
    const info: ArkServerInfo = {
      pubkey: operatorInfo.signerPubkey,
      network,
      dust: String(operatorInfo.dust),
      unilateralExitDelay: String(operatorInfo.unilateralExitDelay),
      boardingExitDelay: String(operatorInfo.boardingExitDelay),
      sessionDuration: String(operatorInfo.sessionDuration),
    }
    rememberWalletNetwork(publicKey, config)
    // Close the address-lookup gap and re-read storage on every notification.
    // A queued storage event can describe a request that has already changed.
    reconcilePoolHolds(wallet)
    const sync = () => {
      if (!current()) return
      try { reconcilePoolHolds(wallet) }
      catch { /* Keep reservations on a failed read. The next table read retries. */ }
    }
    const changed = (event: StorageEvent) => {
      if (event.key?.startsWith('coinflip:beacon-order:v1:') ||
          event.key?.startsWith('coinflip:beacon-liquidity:v1:')) sync()
    }
    window.addEventListener('storage', changed)
    document.addEventListener('visibilitychange', sync)
    stopJournalWatch = () => {
      window.removeEventListener('storage', changed)
      document.removeEventListener('visibilitychange', sync)
    }
    sdkWallet = wallet
    operations = table
    candidate = undefined
    reconnectAttempts = 0
    commit('SET_NETWORK_PRESET', network)
    commit('SET_SERVER', operatorUrl)
    commit('SET_INFO', info)
    commit('SET_ARK_ADDRESS', arkAddress)
    commit('SET_BOARDING_ADDRESS', boardingAddress)
    commit('SET_STATUS', 'connected')
    commit('SET_ERROR', null)

    void wallet.notifyIncomingFunds(() => {
      if (current()) scheduleRefresh(dispatch)
    }).then(stop => {
      if (current()) incomingFundsStop = stop
      else stop()
    }).catch(error => console.warn('Wallet fund notifications unavailable:', error))
    void initSwaps(wallet).catch(error => {
      if (current()) console.warn('Swap service unavailable:', error)
    })
    await dispatch('refreshBalance')
    // Connecting can succeed while the indexer is unavailable. An idle wallet
    // may never get another notification, so retry only the initial read.
    const needed = () => current() && state.status === 'connected' && !state.balanceSynced
    const retry = (delay: number) => {
      if (!needed() || delay > 8000) return
      startupReadTimer = setTimeout(async () => {
        if (!needed()) return
        await updateBalance(ctx, needed)
        retry(delay * 2)
      }, delay)
    }
    retry(2000)
    return current() ? info : null
  } catch (error) {
    if (!current()) return null
    console.error('Failed to connect to Ark server:', error)
    await releaseWallet().catch(() => undefined)
    if (!current()) return null
    commit('SET_STATUS', 'error')
    commit('SET_ERROR', new Error('Failed to connect: ' + (error instanceof Error ? error.message : String(error))))
    commit('SET_INFO', null)
    commit('SET_ARK_ADDRESS', null)
    commit('SET_BOARDING_ADDRESS', null)
    reconnectAttempts = Math.min(reconnectAttempts + 1, 6)
    const backoff = Math.min(2000 * 2 ** (reconnectAttempts - 1), 30000)
    const retryAt = readRateLimit(error)?.retryAt ?? 0
    const delay = Math.min(2_147_483_647, Math.max(backoff, retryAt - Date.now()))
    reconnectTimer = setTimeout(() => { void dispatch('checkConnection') }, delay)
    return null
  } finally {
    await candidate?.dispose().catch(() => undefined)
  }
}

async function readSyncState(wallet: Wallet): Promise<SyncSnapshot | null> {
  try {
    const manager = await wallet.getContractManager()
    return manager.getSyncState()
  } catch {
    return null
  }
}

export function refreshBalance(ctx: ArkCtx) {
  return updateBalance(ctx)
}

function balanceKey(balance: ArkState['walletBalance']) {
  return JSON.stringify(balance, (_, value) => typeof value === 'bigint' ? value.toString() : value)
}

async function updateBalance({ commit, state, dispatch }: ArkCtx, startupRead?: () => boolean) {
  const wallet = sdkWallet
  if (!wallet || state.status !== 'connected') return

  try {
    const balance = await wallet.getBalance()
    if (wallet !== sdkWallet || (startupRead && !startupRead())) return
    const synced = isSyncConfirmed(await readSyncState(wallet))
    if (wallet !== sdkWallet || (startupRead && !startupRead())) return
    if (synced) {
      clearTimeout(startupReadTimer)
      startupReadTimer = undefined
    }
    if (refreshQuiet && balanceKey(state.walletBalance) !== balanceKey(balance)) activityRevision.value++
    commit('SET_WALLET_BALANCE', balance)
    commit('SET_BALANCE_SYNCED', synced)

    if (!startupRead && balance.boarding.confirmed > 0 && !settleOnce.active) {
      settleOnce()
        .then(() => dispatch('refreshBalance'))
        .catch((e) => console.warn('boarding settle failed:', e))
    }

  } catch (error) {
    console.error('Failed to refresh balance:', error)
  }
}

export async function refreshHistory({ state, commit }: ArkCtx) {
  const wallet = sdkWallet
  if (!wallet || state.status !== 'connected') return
  if (historyRead) {
    historyRead.revision = activityRevision.value
    return historyRead.promise
  }
  const request = { revision: activityRevision.value, promise: Promise.resolve() }
  historyRead = request
  request.promise = (async () => {
    try {
      commit('SET_ACTIVITY_STATUS', state.activityHistory.length ? 'ready' : 'loading')
      while (request === historyRead) {
        const revision = request.revision
        try {
          const activities = await withTimeout(wallet.getActivityHistory(), TIMEOUTS.api, 'load activity')
          if (request !== historyRead || revision !== request.revision) continue
          commit('SET_ACTIVITY_HISTORY', activities)
          commit('SET_ACTIVITY_STATUS', 'ready')
        } catch (error) {
          if (request !== historyRead || revision !== request.revision) continue
          console.error('Failed to refresh history:', error)
          commit('SET_ACTIVITY_STATUS', 'error')
        }
        break
      }
    } finally {
      if (request === historyRead) historyRead = undefined
    }
  })()
  return request.promise
}

export async function sendBitcoin(_ctx: ArkCtx, { address, amount }: { address: string; amount: number }) {
  if (!sdkWallet) throw new Error('Wallet not connected')

  const txid = await withTimeout(sdkWallet.send({ address, amount }), TIMEOUTS.submit, 'send')

  // Refresh balance after send
  await _ctx.dispatch('refreshBalance')

  return txid
}

export async function settle(_ctx: ArkCtx, params?: { eventCallback?: (event: SettlementEvent) => void }) {
  if (!sdkWallet) throw new Error('Wallet not connected')

  // Reuse an in-flight auto-settle instead of racing it (overlapping rounds hang).
  const txid = await settleOnce(params?.eventCallback)

  await _ctx.dispatch('refreshBalance')

  return txid
}
