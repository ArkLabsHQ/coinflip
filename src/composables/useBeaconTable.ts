import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useStore } from 'vuex'
import type { State } from '@/store'
import type { ArkState } from '@/store/modules/ark/arkTypes'
import { getSDKWallet, walletTable } from '@/store/modules/ark/walletRuntime'
import { copyToClipboard } from '@/utils/clipboard'
import type { FlipReceipt } from 'arkade-coinflip/beacon-market'
import { readGuestTable, type TableStatus } from '@/services/beaconMarket'
import type { Wallet } from '@arkade-os/sdk'

type WalletOperations = typeof import('@/services/beaconTable')
export type TableAction<T> = (connected: Wallet, operations: WalletOperations) => Promise<T>

const pending = ref(false)
const progress = ref('')
const receipt = shallowRef<{ owner: string | null; value: FlipReceipt }>()
const change = shallowRef<{ view: symbol; refreshed: boolean }>()
const numberFormat = new Intl.NumberFormat()

export function formatAmount(value: number | bigint) {
  return numberFormat.format(value)
}

export function parseSats(value: string) {
  if (!/^\d+$/.test(value.trim())) return undefined
  const sats = Number(value)
  return Number.isSafeInteger(sats) && sats > 0 ? sats : undefined
}

export function percentage(bps: number) {
  return new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 2 }).format(bps / 10_000)
}

export function needsCoinRenewal(funding: TableStatus['funding'], amount: number | undefined, exact = false) {
  if (!funding || !amount) return false
  const covers = (value: number) => value >= amount + 330 || (exact && value === amount)
  if (funding.fresh.some(covers)) return false
  return covers(funding.renewable.reduce((total, value) => total + value, 0))
}

export function useBeaconTable() {
  const view = Symbol()
  const store = useStore<State>()
  const ark = computed(() => store.state.ark as ArkState)
  const owner = computed(() => store.state.wallet.publicKey)
  const initialized = computed(() => store.state.wallet.isInitialized)
  const wallet = computed(() => ark.value.status === 'connected' && initialized.value ? getSDKWallet() : null)
  const balance = computed(() => ark.value.balanceSynced && wallet.value ? Number(store.getters['ark/balance'] ?? 0) : null)
  const status = shallowRef<TableStatus>()
  const statusError = ref('')
  const actionError = ref('')
  const copied = ref('')
  let reading = 0
  let requested = 0
  let published = 0
  let disposed = false
  let timer: ReturnType<typeof setInterval>

  async function refresh(force = false) {
    if (disposed || (reading > 0 && !force)) return
    const request = ++requested
    reading += 1
    const walletAtStart = wallet.value
    const ownerAtStart = owner.value
    const isCurrent = () => !disposed && request === requested && request > published && wallet.value === walletAtStart && owner.value === ownerAtStart
    try {
      const current = walletAtStart
        ? await walletTable(walletAtStart).readTable(walletAtStart, saved => {
          if (!isCurrent() || status.value) return
          status.value = saved
          statusError.value = ''
        })
        : await readGuestTable()
      if (isCurrent()) {
        published = request
        status.value = current
        statusError.value = ''
      }
    } catch (error) {
      if (isCurrent()) {
        published = request
        if (force) status.value = undefined
        statusError.value = error instanceof Error ? error.message : 'The table could not be reached.'
      }
    } finally {
      reading -= 1
    }
  }

  watch([wallet, owner], () => {
    status.value = undefined
    statusError.value = ''
    actionError.value = ''
    void refresh(true)
  })
  watch(change, update => {
    if (update?.view !== view || !update.refreshed) void refresh(true)
  })
  onMounted(() => {
    void refresh()
    timer = setInterval(() => {
      if (!document.hidden && !pending.value) void refresh()
    }, 6_000)
  })
  onUnmounted(() => {
    disposed = true
    clearInterval(timer)
  })

  async function perform<T>(action: TableAction<T>, initialProgress: string, refreshBeforeCompletion = false) {
    if (pending.value || !wallet.value) return undefined
    pending.value = true
    progress.value = initialProgress
    actionError.value = ''
    try {
      const connected = wallet.value
      return await action(connected, walletTable(connected))
    } catch (error) {
      actionError.value = error instanceof Error ? error.message : 'The transaction could not be completed.'
      return undefined
    } finally {
      if (refreshBeforeCompletion && !disposed) {
        progress.value = 'Updating pool position…'
        await refresh(true)
      }
      pending.value = false
      progress.value = ''
      change.value = { view, refreshed: refreshBeforeCompletion }
      void store.dispatch('ark/refreshBalance').catch(() => undefined)
    }
  }

  async function afterRenewal() {
    actionError.value = ''
    await refresh(true)
    await store.dispatch('ark/refreshBalance').catch(() => undefined)
  }

  async function copy(value: string, label: string) {
    copied.value = await copyToClipboard(value) ? `${label} copied.` : 'Copy unavailable. Select and copy the value.'
  }

  function storeReceipt(value: FlipReceipt, receiptOwner: string | null) {
    receipt.value = { owner: receiptOwner, value }
  }

  function clearSavedWager(orderTxid: string) {
    published = ++requested
    if (status.value?.pending === orderTxid) status.value = { ...status.value, pending: undefined }
    void store.dispatch('ark/refreshBalance').catch(() => undefined)
  }

  return {
    initialized, wallet, balance, owner, status, statusError, actionError, pending, progress,
    network: computed(() => ark.value.info?.network ?? ark.value.networkPreset),
    lastReceipt: computed(() => receipt.value?.owner === owner.value ? receipt.value?.value : undefined),
    connect: () => store.dispatch('ark/checkConnection'),
    refresh: () => refresh(true), afterRenewal, perform, copied, copy, storeReceipt, clearSavedWager,
  }
}
