import { createStore } from 'vuex'
import wallet, { type WalletState } from './modules/wallet'
import ark from './modules/ark/ark'
import type { ArkState } from './modules/ark/arkTypes'

export interface State {
  wallet: WalletState
  ark: ArkState
}

export default createStore<State>({ modules: { wallet, ark } })
