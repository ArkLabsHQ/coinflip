import { Module } from 'vuex'
import type { State as RootState } from '@/store'
import type { WalletBalance, Activity, SettlementEvent } from '@arkade-os/sdk'
import * as walletRuntime from './walletRuntime'
import type {
  ArkServerInfo, ArkState,
} from './arkTypes'

const ark: Module<ArkState, RootState> = {
  namespaced: true,

  state: {
    server: localStorage.getItem('ark_server') || `http://${walletRuntime.regtestHost()}:7070`,
    networkPreset: localStorage.getItem('ark_network_preset') || 'regtest',
    status: 'disconnected',
    lastError: null,
    info: null,
    walletBalance: null,
    balanceSynced: false,
    arkAddress: null,
    boardingAddress: null,
    activityHistory: [],
    activityStatus: 'idle',
  },

  mutations: {
    SET_SERVER(state, server: string) {
      state.server = server
      localStorage.setItem('ark_server', server)
    },
    SET_NETWORK_PRESET(state, preset: string) {
      state.networkPreset = preset
      localStorage.setItem('ark_network_preset', preset)
    },
    SET_STATUS(state, status: ArkState['status']) {
      state.status = status
    },
    SET_ERROR(state, error: Error | null) {
      state.lastError = error
    },
    SET_INFO(state, info: ArkServerInfo | null) {
      state.info = info
    },
    SET_WALLET_BALANCE(state, balance: WalletBalance | null) {
      state.walletBalance = balance
    },
    SET_BALANCE_SYNCED(state, synced: boolean) {
      state.balanceSynced = synced
    },
    SET_ARK_ADDRESS(state, address: string | null) {
      state.arkAddress = address
    },
    SET_BOARDING_ADDRESS(state, address: string | null) {
      state.boardingAddress = address
    },
    SET_ACTIVITY_HISTORY(state, activities: Activity[]) {
      state.activityHistory = activities
    },
    SET_ACTIVITY_STATUS(state, status: ArkState['activityStatus']) {
      state.activityStatus = status
    },
  },

  actions: {
    checkConnection(ctx) {
      return walletRuntime.checkConnection(ctx)
    },

    async purgeLocalData({ commit }) {
      await walletRuntime.disconnect()
      commit('SET_STATUS', 'disconnected')
      commit('SET_WALLET_BALANCE', null)
      commit('SET_BALANCE_SYNCED', false)
      commit('SET_ARK_ADDRESS', null)
      commit('SET_ACTIVITY_HISTORY', [])
      commit('SET_ACTIVITY_STATUS', 'idle')
      commit('SET_BOARDING_ADDRESS', null)
      localStorage.removeItem('ark_last_sync_ctx')
      localStorage.removeItem('ark_server_info')
      const DB_NAME = 'arkade-service-worker'
      try {
        await new Promise<void>((resolve) => {
          const req = indexedDB.open(DB_NAME)
          req.onerror = () => resolve()
          req.onsuccess = () => {
            const db = req.result
            const names = Array.from(db.objectStoreNames)
            if (names.length === 0) { db.close(); resolve(); return }
            const tx = db.transaction(names, 'readwrite')
            const finish = () => { db.close(); resolve() }
            tx.oncomplete = finish
            tx.onerror = finish
            tx.onabort = finish
            for (const n of names) tx.objectStore(n).clear()
          }
        })
      } catch (e) {
        console.warn('purgeLocalData: failed to clear local wallet store:', e)
      }
    },

    async resyncWallet({ dispatch }) {
      await dispatch('purgeLocalData')
      await dispatch('checkConnection')
    },

    refreshBalance(ctx) {
      return walletRuntime.refreshBalance(ctx)
    },

    refreshHistory(ctx) {
      return walletRuntime.refreshHistory(ctx)
    },

    sendBitcoin(ctx, payload: { address: string; amount: number }) {
      return walletRuntime.sendBitcoin(ctx, payload)
    },

    settle(ctx, params?: { eventCallback?: (event: SettlementEvent) => void }) {
      return walletRuntime.settle(ctx, params)
    },
  },

  getters: {
    address: (state) => state.arkAddress,
    boardingAddress: (state) => state.boardingAddress,
    balance: (state) => BigInt(state.walletBalance?.available ?? 0),
    formattedBalance: (_state, getters): string => {
      const balance = getters.balance
      if (!balance) return '0'
      return Number(balance).toLocaleString()
    },
    boardingBalance: (state) => BigInt(state.walletBalance?.boarding.total ?? 0),
    activityHistory: (state) => state.activityHistory,
    activityStatus: (state) => state.activityStatus,
  }
}

export default ark
