import { Module } from 'vuex'
import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { bech32 } from 'bech32'
import {
  generateMnemonicPhrase,
  deriveKeyFromMnemonic,
  isMnemonic,
  normalizeMnemonic,
} from '@/utils/mnemonic'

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

function getPublicKey(privateKeyHex: string): string {
  return hex.encode(schnorr.getPublicKey(hex.decode(privateKeyHex)))
}

function nsecEncode(privateKeyHex: string): string {
  const words = bech32.toWords(Array.from(hex.decode(privateKeyHex)))
  return bech32.encode('nsec', words, 1023)
}

function nsecDecode(nsec: string): string {
  const { prefix, words } = bech32.decode(nsec, 1023)
  if (prefix !== 'nsec') throw new Error('Invalid nsec key')
  return hex.encode(new Uint8Array(bech32.fromWords(words)))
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
    createNewWallet({ commit }) {
      const mnemonic = generateMnemonicPhrase()
      const privateKey = deriveKeyFromMnemonic(mnemonic)
      const publicKey = getPublicKey(privateKey)

      localStorage.setItem('wallet_privkey', privateKey)
      localStorage.setItem('wallet_pubkey', publicKey)
      localStorage.setItem('wallet_mnemonic', mnemonic)

      commit('SET_WALLET', { privateKey, publicKey, mnemonic })
    },

    restoreWallet({ commit }, input: string) {
      let privateKey: string
      let mnemonic: string | null = null
      let publicKey: string
      try {
        if (isMnemonic(input)) {
          // BIP39 recovery phrase -> the same key any BIP86 wallet derives.
          mnemonic = normalizeMnemonic(input)
          privateKey = deriveKeyFromMnemonic(input)
        } else if (input.startsWith('nsec')) {
          privateKey = nsecDecode(input)
        } else {
          if (input.length !== 64) throw new Error('Invalid key length')
          privateKey = input
        }
        // Fail closed: derive the pubkey INSIDE the guard so a bad scalar (any
        // path) throws here and we never persist a half-broken wallet.
        publicKey = getPublicKey(privateKey)
      } catch (err) {
        throw new Error('Invalid recovery phrase or key', { cause: err })
      }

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
