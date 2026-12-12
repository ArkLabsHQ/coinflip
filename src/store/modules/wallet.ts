import type { Module } from 'vuex'
import { hex } from '@scure/base'
import { bech32 } from 'bech32'
import type { WalletKeys } from '@/utils/walletKeys'

export type { WalletState }

interface WalletState {
  privateKey: string | null
  publicKey: string | null
  mnemonic: string | null
  isInitialized: boolean
}

interface RootState {
  wallet: WalletState
}

function nsecEncode(privateKeyHex: string): string {
  const words = bech32.toWords(Array.from(hex.decode(privateKeyHex)))
  return bech32.encode('nsec', words, 1023)
}

const wallet: Module<WalletState, RootState> = {
  state: {
    privateKey: localStorage.getItem('wallet_privkey'),
    publicKey: localStorage.getItem('wallet_pubkey'),
    mnemonic: localStorage.getItem('wallet_mnemonic'),
    isInitialized: !!localStorage.getItem('wallet_privkey')
  },

  getters: {
    isWalletInitialized: (state: WalletState) => state.isInitialized,
    walletPrivateKeyEncoded: (state: WalletState) => state.privateKey ? nsecEncode(state.privateKey) : false,
    walletPublicKey: (state: WalletState) => state.publicKey,
    walletMnemonic: (state: WalletState) => state.mnemonic
  },

  mutations: {
    SET_WALLET(state: WalletState, { privateKey, publicKey, mnemonic }: { privateKey: string | null, publicKey: string | null, mnemonic?: string | null }) {
      state.privateKey = privateKey
      state.publicKey = publicKey
      state.mnemonic = mnemonic ?? null
      state.isInitialized = !!privateKey
    }
  },

  actions: {
    saveWallet({ commit }, { privateKey, publicKey, mnemonic }: WalletKeys) {
      localStorage.setItem('wallet_privkey', privateKey)
      localStorage.setItem('wallet_pubkey', publicKey)
      if (mnemonic) localStorage.setItem('wallet_mnemonic', mnemonic)
      else localStorage.removeItem('wallet_mnemonic')

      commit('SET_WALLET', { privateKey, publicKey, mnemonic })
    },

    async clearWallet({ commit, dispatch }) {
      // Remove the key even if purging the SDK cache fails.
      localStorage.removeItem('wallet_privkey')
      localStorage.removeItem('wallet_pubkey')
      localStorage.removeItem('wallet_mnemonic')
      commit('SET_WALLET', { privateKey: null, publicKey: null, mnemonic: null })

      try {
        await dispatch('ark/purgeLocalData', null, { root: true })
      } catch (e) {
        console.warn('[clearWallet] local-data purge failed (wallet key already cleared):', e)
      }
    }
  }
}

export default wallet
