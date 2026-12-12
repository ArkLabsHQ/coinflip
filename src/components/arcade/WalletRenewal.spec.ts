import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { arkade, type Wallet } from '@arkade-os/sdk'
import WalletRenewal from './WalletRenewal.vue'
import { createFundedPoolInputRenewal } from '@/services/fundedPoolInputRenewal'

vi.mock('@/services/fundedPoolInputRenewal', () => ({ createFundedPoolInputRenewal: vi.fn() }))
const createRenewal = vi.mocked(createFundedPoolInputRenewal)
const quote = {
  id: 'renewal', expiresAt: 0, network: 'regtest', operatorUrl: 'http://operator.invalid',
  inputs: [{ outpoint: { txid: 'coin', vout: 0 }, valueSats: '1200', expiresAt: null, assets: [] }],
  inputTotalSats: '1200', estimatedFeeSats: '8', estimatedOutputSats: '1192', feeEstimateOnly: false as const,
}
const wallet = {
  arkProvider: { serverUrl: 'http://operator.invalid/' },
  identity: { xOnlyPublicKey: async () => new Uint8Array(32) },
  network: { name: 'regtest' },
} as unknown as Wallet
let clean = () => {}

const dialogMethods = ['showModal', 'close'] as const
const originals = dialogMethods.map(name => Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name))
beforeAll(() => {
  for (const name of dialogMethods) Object.defineProperty(HTMLDialogElement.prototype, name, {
    configurable: true, value(this: HTMLDialogElement) { this.toggleAttribute('open', name === 'showModal') },
  })
})
afterAll(() => dialogMethods.forEach((name, index) => {
  const descriptor = originals[index]
  if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
  else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
}))

beforeEach(() => {
  vi.spyOn(arkade.Arkade, 'connect').mockResolvedValue({
    serverExitDelay: 512n, dispose: vi.fn(),
  } as unknown as arkade.Arkade)
})
afterEach(() => {
  clean()
  clean = () => {}
  vi.restoreAllMocks()
})

function mount(pending = false, shares = false) {
  const model = {
    prepare: vi.fn().mockResolvedValue(quote), confirm: vi.fn().mockResolvedValue(undefined),
    recover: vi.fn(), refresh: vi.fn(), dispose: vi.fn(),
  }
  createRenewal.mockImplementation(options => {
    model.refresh.mockImplementation(async () => {
      if (pending) options.onState({ status: 'recovery', error: 'Saved intent.', intentId: 'old' })
    })
    model.recover.mockImplementation(async () => { options.onState({ status: 'idle', error: null, intentId: null }) })
    return model
  })
  const busy = vi.fn(), renewed = vi.fn()
  const view = document.createElement('main')
  document.body.appendChild(view)
  const app = createApp({ render: () => h(WalletRenewal, { wallet, minimumSats: 1150, needed: !pending, onBusy: busy, onRenewed: renewed,
    ...(shares ? { shareAssetId: 'vault-shares', renewShares: 25_500_000n } : {}), }) })
  app.mount(view)
  clean = () => { app.unmount(); view.remove() }
  async function click(label: string) {
    const find = () => Array.from(view.querySelectorAll('button')).find(node => node.textContent?.trim() === label)
    await vi.waitFor(() => expect(find()?.disabled).toBe(false))
    find()?.click()
    await nextTick()
  }
  return { view, click, busy, renewed, model }
}

describe('Wallet renewal', () => {
  it('displays the exact fee and return before signing the reviewed plan', async () => {
    const { view, click, busy, renewed, model } = mount()
    await click('Review wallet renewal')
    await vi.waitFor(() => expect(view.querySelector('dialog')?.textContent).toContain('1,192 sats'))
    expect(view.querySelector('dialog')?.textContent).toContain('8 sats')
    expect(model.prepare).toHaveBeenCalledWith({ kind: 'plain', amount: 1150n })
    expect(createRenewal.mock.lastCall?.[0].shareAssetId).toBeUndefined()
    expect(model.confirm).not.toHaveBeenCalled()
    await click('Sign wallet renewal')
    await vi.waitFor(() => expect(renewed).toHaveBeenCalledOnce())
    expect(model.confirm).toHaveBeenCalledWith(quote)
    expect(busy.mock.calls).toEqual([[true], [false]])
  })

  it('reviews a specific vault share lot separately from the sats on its carrier', async () => {
    const { click, view, model } = mount(false, true)
    model.prepare.mockResolvedValue({
      ...quote,
      inputs: [{ ...quote.inputs[0], assets: [{ assetId: 'vault-shares', amount: '25500000' }] }],
    })
    await click('Review share renewal')
    await vi.waitFor(() => expect(view.querySelector('dialog')?.textContent).toContain('25,500,000 share units'))
    expect(createRenewal.mock.lastCall?.[0].shareAssetId).toBe('vault-shares')
    expect(model.prepare).toHaveBeenCalledWith({ kind: 'shares', amount: 25_500_000n })
    await click('Cancel')
    expect(model.confirm).not.toHaveBeenCalled()
  })

  it('offers the saved intent while the renewal prompt is hidden and resumes only on click', async () => {
    const { view, click, renewed, model } = mount(true)
    await vi.waitFor(() => expect(view.textContent).toContain('Resume wallet renewal'))
    expect(model.recover).not.toHaveBeenCalled()
    expect(view.textContent).not.toContain('Review wallet renewal')
    await click('Resume wallet renewal')
    await vi.waitFor(() => expect(renewed).toHaveBeenCalledOnce())
    expect(model.recover).toHaveBeenCalledOnce()
    expect(model.confirm).not.toHaveBeenCalled()
  })
})
