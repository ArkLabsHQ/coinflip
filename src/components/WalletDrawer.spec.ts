import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { createStore } from 'vuex'
import { createMemoryHistory, createRouter } from 'vue-router'
import WalletDrawer from './WalletDrawer.vue'
import { activityRevision } from '@/store/modules/ark/walletRuntime'

const mocks = vi.hoisted(() => ({ receive: vi.fn(), copy: vi.fn(async () => true), wallet: {} }))
vi.mock('@/services/walletReceive', () => ({ receiveLightningAddress: mocks.receive }))
vi.mock('@/store/modules/ark/walletRuntime', () => ({ getSDKWallet: () => mocks.wallet, activityRevision: ref(0) }))
vi.mock('@/utils/clipboard', () => ({ copyToClipboard: mocks.copy }))
vi.mock('@/services/swaps', () => ({ createLnDeposit: vi.fn(), waitForDeposit: vi.fn(), sendPayment: vi.fn() }))

const cleanups = new Set<() => void>()
beforeEach(() => vi.clearAllMocks())
afterEach(() => { cleanups.forEach(cleanup => cleanup()); cleanups.clear() })

async function mountDrawer(options: { status?: string; synced?: boolean; formatted?: string | null; mutiny?: boolean } = {}) {
  const actions = { refresh: vi.fn(async () => {}), history: vi.fn(async () => {}), reconnect: vi.fn(async () => {}), send: vi.fn(async () => {}) }
  const store = createStore({
    state: {
      formatted: options.formatted === undefined ? '0' : options.formatted,
      wallet: { privateKey: null },
      ark: { status: options.status ?? 'connected', balanceSynced: options.synced ?? false,
        info: options.mutiny ? { network: 'mutinynet' } : null,
        server: options.mutiny ? 'https://mutinynet.arkade.sh' : 'http://localhost:37770', lastError: null, walletBalance: null },
    },
    getters: {
      'ark/formattedBalance': state => state.formatted,
      'ark/balance': () => 0n,
      'ark/address': () => options.mutiny ? 'tark1example' : null,
      'ark/boardingAddress': () => options.mutiny ? 'tb1example' : null,
      'ark/boardingBalance': () => 0n,
      'ark/activityHistory': () => [],
      'ark/activityStatus': () => 'idle',
    },
    actions: {
      'ark/refreshBalance': actions.refresh, 'ark/checkConnection': actions.reconnect,
      'ark/sendBitcoin': actions.send, 'ark/refreshHistory': actions.history,
    },
  })
  const router = createRouter({ history: createMemoryHistory(),
    routes: ['/', '/setup'].map(path => ({ path, component: { render: () => h('div') } })) })
  await router.push('/')
  const open = ref(true)
  const updates = vi.fn((value: boolean) => { open.value = value })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render: () => h(WalletDrawer, {
    open: open.value, 'onUpdate:open': updates,
  }) }).use(store).use(router)
  app.mount(host)
  await router.isReady()
  await nextTick()
  cleanups.add(() => { app.unmount(); host.remove() })
  const header = () => host.querySelector<HTMLElement>('.balance-amount')!
  const tab = (name: string) => Array.from(host.querySelectorAll<HTMLButtonElement>('.drawer-tabs button'))
    .find(button => button.textContent === name)!
  return { host, header, store, router, updates, open, actions, tab }
}

describe('WalletDrawer balance freshness', () => {
  it('refreshes only visible activity on wallet events and allows manual refresh', async () => {
    const { host, actions, tab, open } = await mountDrawer({ synced: true })
    activityRevision.value++
    await nextTick()
    expect(actions.history).not.toHaveBeenCalled()
    tab('Activity').click()
    await nextTick()
    expect(actions.history).toHaveBeenCalledOnce()
    activityRevision.value++
    await nextTick()
    expect(actions.history).toHaveBeenCalledTimes(2)
    click(host, 'Refresh')
    expect(actions.history).toHaveBeenCalledTimes(3)
    open.value = false
    await nextTick()
    activityRevision.value++
    await nextTick()
    expect(actions.history).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['disconnected', 1, 0],
    ['connecting', 0, 0],
    ['connected', 0, 1],
  ] as const)('handles the first open while %s', async (status, attempts, refreshes) => {
    const { actions } = await mountDrawer({ status })
    expect(actions.reconnect).toHaveBeenCalledTimes(attempts)
    expect(actions.refresh).toHaveBeenCalledTimes(refreshes)
  })

  it.each([
    { status: 'disconnected', synced: true, formatted: '52,000' },
    { status: 'connecting', synced: false, formatted: '0' },
    { status: 'connected', synced: false, formatted: '52,000' },
    { status: 'connected', synced: true, formatted: null },
  ])('shows unknown instead of a stale or unverified balance: %j', async options => {
    const { header } = await mountDrawer(options)
    expect(header().textContent?.trim()).toBe('— sats')
    expect(header().getAttribute('aria-label')).toContain('unknown')
    expect(header().title).toContain('synchronized')
  })

  it('shows real zero after sync, updates a known amount, and clears it on disconnect', async () => {
    const { header, store } = await mountDrawer()
    expect(header().textContent?.trim()).toBe('— sats')
    store.state.ark.balanceSynced = true
    await nextTick()
    expect(header().textContent?.trim()).toBe('0 sats')
    expect(header().getAttribute('aria-label')).toBe('0 sats available')
    store.state.formatted = '12,345'
    await nextTick()
    expect(header().textContent?.trim()).toBe('12,345 sats')
    store.state.ark.status = 'disconnected'
    await nextTick()
    expect(header().textContent?.trim()).toBe('— sats')
  })
})

it('keeps balance and account controls in the wallet drawer', async () => {
  const { host, tab } = await mountDrawer({ synced: true })
  expect(host.querySelector('[aria-label="Wallet sections"]')).not.toBeNull()
  expect(Array.from(host.querySelectorAll('.drawer-tabs button')).map(button => button.textContent))
    .toEqual(['Receive', 'Send', 'Activity', 'Pools'])
  expect(tab('Receive').getAttribute('aria-pressed')).toBe('true')
  tab('Activity').click()
  await nextTick()
  expect(tab('Activity').getAttribute('aria-pressed')).toBe('true')
  expect(tab('Receive').getAttribute('aria-pressed')).toBe('false')
  expect(host.querySelector('.activity-section')?.textContent).toContain('No activity yet')
  tab('Pools').click()
  await nextTick()
  expect(host.querySelector('.wallet-positions')?.textContent).toContain('Pool positions')
  host.querySelector<HTMLButtonElement>('[aria-label="Settings"]')!.click()
  await nextTick()
  expect(host.querySelector('.settings-section')?.textContent).toContain('Back Up Wallet')
  expect(mocks.receive).not.toHaveBeenCalled()
})

const address = 'silvermaple@lnurl.mutinynet.arkade.sh'
const lnurl = 'LNURL1PAYLOAD'
const click = (host: HTMLElement, label: string) => Array.from(host.querySelectorAll('button'))
  .find(el => el.textContent?.trim() === label)!.click()

it('defaults to the reusable address, copies the name and opens the LNURL', async () => {
  mocks.receive.mockResolvedValueOnce({ address, lnurl })
  const { host, store } = await mountDrawer({ mutiny: true })
  await vi.waitFor(() => expect(host.querySelector('.receive-address')?.textContent).toBe(address))
  expect(host.querySelector('.qr-actions a')?.getAttribute('href')).toBe('lightning:' + lnurl)
  expect(host.textContent).not.toMatch(/faucet/i)
  click(host, 'Copy address')
  expect(mocks.copy).toHaveBeenCalledWith(address)
  store.state.ark.status = 'disconnected'
  await nextTick()
  expect(host.querySelector('.qr-frame')).toBeNull()
  expect(host.textContent).not.toContain(address)
})

it('keeps direct deposits available on lookup failure and restores the name on retry', async () => {
  mocks.receive.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ address, lnurl })
  const { host } = await mountDrawer({ mutiny: true })
  await vi.waitFor(() => expect(host.textContent).toContain('Lightning address unavailable'))
  expect(host.querySelector('.qr-actions a')?.getAttribute('href')).toContain('bitcoin:tb1example')
  click(host, 'Retry')
  await vi.waitFor(() => expect(host.textContent).toContain(address))
})

it('does not replace a manually selected address when a slow registration finishes', async () => {
  const request = Promise.withResolvers<{ address: string; lnurl: string }>()
  mocks.receive.mockReturnValueOnce(request.promise)
  const { host } = await mountDrawer({ mutiny: true })
  await vi.waitFor(() => expect(mocks.receive).toHaveBeenCalledOnce())
  click(host, 'Change method')
  await nextTick()
  click(host, 'Arkade address')
  request.resolve({ address, lnurl })
  await nextTick()
  await nextTick()
  expect(host.querySelector('.receive-short')?.textContent).toBe('tark1example')
  click(host, 'Copy address')
  expect(mocks.copy).toHaveBeenCalledWith('tark1example')
})

it('cancels provisioning when the drawer closes and ignores its late answer', async () => {
  const request = Promise.withResolvers<{ address: string; lnurl: string }>()
  mocks.receive.mockReturnValueOnce(request.promise)
  const { host, open } = await mountDrawer({ mutiny: true })
  await vi.waitFor(() => expect(mocks.receive).toHaveBeenCalledOnce())
  open.value = false
  await nextTick()
  expect(mocks.receive.mock.calls[0][1].aborted).toBe(true)
  request.resolve({ address, lnurl })
  await nextTick()
  expect(host.textContent).not.toContain(address)
})
