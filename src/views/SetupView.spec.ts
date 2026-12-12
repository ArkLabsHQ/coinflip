import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createStore } from 'vuex'
import wallet from '@/store/modules/wallet'
import SetupView from './SetupView.vue'

vi.mock('@/utils/credentialBackup', () => ({
  isCredentialBackupSupported: () => false,
  saveWalletToBrowser: vi.fn(),
  importWalletFromBrowser: vi.fn(),
}))

const cleanups = new Set<() => void>()
afterEach(() => {
  cleanups.forEach(cleanup => cleanup())
  cleanups.clear()
  localStorage.clear()
})

const phrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const privateKey = '41f41d69260df4cf277826a9b65a3717e4eeddbeedf637f212ca096576479361'
const publicKey = 'cc8a4bc64d897bddc5fbc2f670f7a8ba0b386779106cf1223c6fc5d7cd6fc115'
const nsec = 'nsec1g86p66fxph6v7fmcy65mvk3hzljwahd7ahmr0usjegyk2aj8jdssxcrwds'

async function mountSetup(returnTo?: string | string[], game?: string) {
  const store = createStore({
    modules: {
      wallet: { ...wallet, state: { privateKey: null, publicKey: null, mnemonic: null, isInitialized: false } },
    },
  })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/setup', component: SetupView },
      { path: '/', component: { render: () => h('div', 'Normal play') } },
      { path: '/pool', component: { render: () => h('div', 'Liquidity pool') } },
      { path: '/how-it-works', component: { render: () => h('div') } },
    ],
  })
  await router.push({ path: '/setup', query: { ...(returnTo === undefined ? {} : { returnTo }), ...(game === undefined ? {} : { game }) } })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(SetupView).use(router).use(store)
  app.mount(host)
  await router.isReady()
  await nextTick()
  cleanups.add(() => { app.unmount(); host.remove() })
  const click = async (label: string) => {
    const button = Array.from(host.querySelectorAll('button')).find(candidate => candidate.textContent?.trim() === label)
    expect(button, `Missing button ${label}`).toBeDefined()
    button!.click()
    await Promise.resolve()
    await nextTick()
  }
  const restoreKey = async (inputKey = phrase) => {
    await click('I already have a key')
    const input = host.querySelector<HTMLInputElement>('input[type="text"]')!
    input.value = inputKey
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    await click('Restore')
  }
  return { host, router, store, click, restoreKey }
}

describe('SetupView return destination', () => {
  it('returns a new wallet to Liquidity only after the recovery backup is confirmed', async () => {
    const { host, router, store, click } = await mountSetup('/pool')
    await click('Create wallet for the pool')
    await click('Generate Wallet')
    const backup = [...host.querySelectorAll('.mnemonic-word')].map(word => word.textContent).join(' ')
    expect(backup.split(' ')).toHaveLength(12)
    expect(backup).toBe(store.getters.walletMnemonic)
    expect(localStorage.getItem('wallet_mnemonic')).toBe(backup)
    expect(store.getters.isWalletInitialized).toBe(true)
    expect(router.currentRoute.value.path).toBe('/setup')
    expect(host.querySelector<HTMLButtonElement>('.overlay button.btn-gold')?.disabled).toBe(true)
    const checkbox = host.querySelector<HTMLInputElement>('.overlay input[type="checkbox"]')!
    checkbox.checked = true
    checkbox.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    await click('Continue')
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/pool'))
  })

  it('returns a restored wallet to the selected game', async () => {
    const { router, store, restoreKey } = await mountSetup(undefined, 'wheel')
    await restoreKey()
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/?game=wheel'))
    expect(store.getters.walletPublicKey).toBe(publicKey)
    expect(store.getters.walletPrivateKeyEncoded).toBe(nsec)
    expect(localStorage.getItem('wallet_privkey')).toBe(privateKey)
    expect(localStorage.getItem('wallet_pubkey')).toBe(publicKey)
    expect(localStorage.getItem('wallet_mnemonic')).toBe(phrase)
  })

  it.each([privateKey, nsec])('restores raw and nsec keys and clears stale mnemonic storage', async input => {
    const { router, store, restoreKey } = await mountSetup('/pool')
    localStorage.setItem('wallet_mnemonic', phrase)
    await restoreKey(input)
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/pool'))
    expect(localStorage.getItem('wallet_privkey')).toBe(privateKey)
    expect(store.getters.walletPublicKey).toBe(publicKey)
    expect(store.getters.walletPrivateKeyEncoded).toBe(nsec)
    expect(store.getters.walletMnemonic).toBeNull()
    expect(localStorage.getItem('wallet_mnemonic')).toBeNull()
  })

  it.each(['00'.repeat(32), 'nsec1invalid', phrase.replace(/about$/, 'abandon')])('rejects invalid recovery input without saving it', async input => {
    const { host, router, store, restoreKey } = await mountSetup()
    await restoreKey(input)
    expect(host.querySelector('.error-msg')?.textContent).toBe('Invalid recovery phrase or key')
    expect(router.currentRoute.value.path).toBe('/setup')
    expect(store.getters.isWalletInitialized).toBe(false)
    expect(localStorage.getItem('wallet_privkey')).toBeNull()
    expect(localStorage.getItem('wallet_pubkey')).toBeNull()
  })

  it('retains the pool destination when restoring from Liquidity', async () => {
    const { host, router, restoreKey } = await mountSetup('/pool')
    expect(host.textContent).toContain('Create wallet for the pool')
    expect(host.querySelector('.splash-footer a')?.getAttribute('href')).toBe('/pool')
    await restoreKey()
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/pool'))
  })

  it.each([
    ['an external destination', 'https://example.invalid/'],
    ['multiple destinations', ['/pool', '/']],
    ['an unrelated local destination', '/other'],
  ] as const)('falls back to normal play for %s', async (_label, destination) => {
    const { router, restoreKey } = await mountSetup(typeof destination === 'string' ? destination : [...destination])
    await restoreKey()
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/'))
  })

  it('keeps normal setup navigation as the default', async () => {
    const { router, restoreKey } = await mountSetup()
    await restoreKey()
    await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/'))
  })

  it('keeps the normal play setup wording and describes recovery without absolute guarantees', async () => {
    const { host } = await mountSetup()
    expect(Array.from(host.querySelectorAll('button')).some(button => button.textContent?.trim() === 'Create wallet to play')).toBe(true)
    expect(host.querySelector('.splash-tagline')?.textContent).toContain('recovery paths')
    expect(host.textContent).not.toMatch(/can.t cheat you|can.t stall you out|no trust required/i)
  })
})
