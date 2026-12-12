import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createStore } from 'vuex'
import App from './App.vue'

vi.mock('@/components/WalletDrawer.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      props: { open: Boolean },
      emits: ['update:open'],
      setup(props, { emit }) {
        return () => h('aside', { 'data-open': String(props.open) }, [
          h('button', { 'data-test': 'close-wallet', onClick: () => emit('update:open', false) }, 'Close wallet'),
        ])
      },
    }),
  }
})

const cleanups = new Set<() => void>()
afterEach(() => {
  cleanups.forEach(cleanup => cleanup())
  cleanups.clear()
})

async function mountShell(path: string, options: { initialized?: boolean; synced?: boolean; balance?: number; status?: string } = {}) {
  const connect = vi.fn()
  const store = createStore({
    state: () => ({
      wallet: { isInitialized: options.initialized ?? true, publicKey: 'key' },
      balance: options.balance ?? 0,
      ark: { status: options.status ?? 'connected', balanceSynced: options.synced ?? false },
    }),
    getters: { 'ark/balance': state => state.balance },
    actions: { 'ark/checkConnection': connect },
  })
  const page = (path: string) => defineComponent({
    emits: ['open-wallet'],
    setup(_props, { emit }) {
      return () => h('button', { 'data-test': 'page-wallet', 'data-page': path, onClick: () => emit('open-wallet') }, 'Fund wallet')
    },
  })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ['/', '/pool', '/how-it-works', '/setup'].map(path => ({ path, component: page(path) })),
  })
  await router.push(path)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(App).use(router).use(store)
  app.mount(host)
  await vi.dynamicImportSettled()
  await nextTick()
  cleanups.add(() => { app.unmount(); host.remove() })
  const drawerOpen = () => host.querySelector('aside')?.getAttribute('data-open')
  const wallet = () => host.querySelector<HTMLButtonElement>('.casino-wallet-button')!
  return { host, router, store, drawerOpen, wallet, connect }
}

describe('Arcade wallet in the site header', () => {
  it.each(['/', '/pool'])('connects an existing wallet on %s and keeps the drawer closed', async path => {
    const { connect, drawerOpen } = await mountShell(path, { status: 'disconnected' })
    expect(connect).toHaveBeenCalledOnce()
    expect(drawerOpen()).toBe('false')
  })

  it('lets guests read the rules and open setup from the header', async () => {
    const { host, connect, drawerOpen } = await mountShell('/how-it-works', { initialized: false, status: 'disconnected' })
    expect(connect).not.toHaveBeenCalled()
    expect(drawerOpen()).toBeUndefined()
    expect(host.querySelector('.casino-wallet-button')?.getAttribute('href')).toBe('/setup')
    expect(Array.from(host.querySelectorAll('nav a'), link => link.getAttribute('href'))).toEqual(['/', '/pool', '/how-it-works'])
  })

  it('returns a guest to Liquidity after setup', async () => {
    const { host } = await mountShell('/pool', { initialized: false, status: 'disconnected' })
    expect(host.querySelector('.casino-wallet-button')?.getAttribute('href')).toBe('/setup?returnTo=/pool')
  })

  it('retains the selected game when a guest opens wallet setup', async () => {
    const { host } = await mountShell('/?game=wheel', { initialized: false, status: 'disconnected' })
    expect(host.querySelector('.casino-wallet-button')?.getAttribute('href')).toBe('/setup?game=wheel')
  })

  it('keeps the drawer optional when balance is zero', async () => {
    const { drawerOpen, wallet, host } = await mountShell('/', { synced: true })
    expect(drawerOpen()).toBe('false')
    expect(wallet().textContent?.trim()).toBe('0 sats')
    wallet().click()
    await nextTick()
    expect(drawerOpen()).toBe('true')
    host.querySelector<HTMLButtonElement>('[data-test="close-wallet"]')!.click()
    await nextTick()
    expect(drawerOpen()).toBe('false')
  })

  it('shows only a synced balance and clears it on disconnect', async () => {
    const { wallet, store } = await mountShell('/', { balance: 12_000 })
    expect(wallet().textContent?.trim()).toBe('Wallet')
    store.state.ark.balanceSynced = true
    await nextTick()
    expect(wallet().textContent).toContain('12,000')
    store.state.ark.status = 'disconnected'
    await nextTick()
    expect(wallet().textContent?.trim()).toBe('Wallet')
  })

  it('opens the wallet from a deep link and clears only its query on close', async () => {
    const { host, drawerOpen, router } = await mountShell('/?game=wheel&wallet=open')
    expect(drawerOpen()).toBe('true')
    host.querySelector<HTMLButtonElement>('[data-test="close-wallet"]')!.click()
    await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ game: 'wheel' }))
    expect(drawerOpen()).toBe('false')
  })

  it('honors a wallet deep link after setup without mounting the drawer for a guest', async () => {
    const { drawerOpen, store } = await mountShell('/?wallet=open', { initialized: false })
    expect(drawerOpen()).toBeUndefined()
    store.state.wallet.isInitialized = true
    await vi.waitFor(() => expect(drawerOpen()).toBe('true'))
  })

  it('honors wallet requests from the active page', async () => {
    const { host, drawerOpen } = await mountShell('/pool')
    host.querySelector<HTMLButtonElement>('[data-test="page-wallet"]')!.click()
    await nextTick()
    expect(drawerOpen()).toBe('true')
  })

  it('mounts the next page immediately and removes the outgoing page', async () => {
    const { host, router } = await mountShell('/', { initialized: false })
    expect(host.querySelector('[data-page="/"]')).not.toBeNull()
    await router.push('/pool')
    await nextTick()
    expect(host.querySelector('[data-page="/"]')).toBeNull()
    expect(host.querySelector('[data-page="/pool"]')).not.toBeNull()
  })
})
