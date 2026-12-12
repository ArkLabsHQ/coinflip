import { describe, it, expect, vi, beforeEach } from 'vitest'
import wallet from './wallet'

type Ctx = { commit: ReturnType<typeof vi.fn>; dispatch: ReturnType<typeof vi.fn> }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const callClear = (ctx: Ctx): Promise<unknown> => (wallet.actions!.clearWallet as any)(ctx)

const seedWallet = () => {
  localStorage.setItem('wallet_privkey', 'aa'.repeat(32))
  localStorage.setItem('wallet_pubkey', 'bb'.repeat(32))
  localStorage.setItem('wallet_mnemonic', 'field mixed match picnic raw pink gorilla outdoor claim meat luxury crop')
}

describe('clearWallet — the wallet key is always removed', () => {
  beforeEach(seedWallet)

  it('clears the keys even when ark/purgeLocalData rejects', async () => {
    const commit = vi.fn()
    const dispatch = vi.fn((action: string) =>
      action === 'ark/purgeLocalData' ? Promise.reject(new Error('boom')) : Promise.resolve(),
    )
    await callClear({ commit, dispatch })
    expect(localStorage.getItem('wallet_privkey')).toBeNull()
    expect(localStorage.getItem('wallet_mnemonic')).toBeNull()
    expect(commit).toHaveBeenCalledWith('SET_WALLET', { privateKey: null, publicKey: null, mnemonic: null })
  })

  it('clears the key and asks the SDK to clear its cached data', async () => {
    const commit = vi.fn()
    const dispatch = vi.fn(() => Promise.resolve())
    await callClear({ commit, dispatch })
    expect(dispatch).toHaveBeenCalledWith('ark/purgeLocalData', null, { root: true })
    expect(localStorage.getItem('wallet_privkey')).toBeNull()
  })
})
