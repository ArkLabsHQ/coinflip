import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, shallowReactive } from 'vue'
import { EVMNET, timeOfRound } from '@arkade-os/spellbook/evmnet-clock'
import { encodeTicket, verifyTableReceipt } from 'arkade-coinflip/beacon-receipt'
import { variantTicketId, type ArcadeVariant } from 'arkade-coinflip/beacon-market'
import { hex } from '@scure/base'
import type { CheckedPlays, ReceiptCheck } from '@/services/recentPlays.worker'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createStore } from 'vuex'
import BeaconTableView from './BeaconTableView.vue'
import BeaconPoolView from './BeaconPoolView.vue'
import { observePoolOperator, otherPoolsKey, type OtherPools } from '@/services/otherPools'
import type { TableStatus } from '@/services/beaconTable'
import { PublicReadRateLimit } from '@/services/guestRequest'
import mutinynet from '@/services/mutinynet.json'

const api = vi.hoisted(() => ({
  readTable: vi.fn(),
  checkSavedWager: vi.fn(),
  savedWagerIds: vi.fn(),
  readWagerPage: vi.fn(),
  playTable: vi.fn(),
  resumeTable: vi.fn(),
  indexedTableReceipt: vi.fn(),
  depositTable: vi.fn(),
  withdrawTable: vi.fn(),
  checkLiquidity: vi.fn(),
  resumeLiquidity: vi.fn(),
}))
const retirementCheck = vi.hoisted(() => vi.fn())
const settlementCheck = vi.hoisted(() => vi.fn())
vi.mock('@/services/poolCheck', async importOriginal => ({
  ...await importOriginal<typeof import('@/services/poolCheck')>(), requestRetiredPoolCheck: retirementCheck,
  requestSettlementCheck: settlementCheck,
}))
const retiredPool = {
  initialSupply: '100000000000', initialSats: '100000', depositsSats: '0', withdrawalsSats: '99510', feesSats: '0',
  stakedSats: '500', paidSats: '990', gamePnlSats: '-490', lockedStakeSats: '0', equitySats: '0', supply: '0',
  sharesBurned: '100000000000', finalWithdrawalSats: '99510', lastIdleTxid: 'c'.repeat(64), burnTxid: 'd'.repeat(64),
}
const requestProof = vi.hoisted(() => vi.fn())
vi.mock('@/services/roundProof', () => ({ requestRoundProof: requestProof }))
const connected = vi.hoisted(() => ({ wallet: vi.fn() }))
vi.mock('@/services/beaconTable', () => api)
vi.mock('@/services/beaconMarket', () => ({ readGuestTable: api.readTable }))
vi.mock('@/store/modules/ark/walletRuntime', () => ({ getSDKWallet: connected.wallet, walletTable: () => api }))

const wallet = { name: 'test wallet' }
const largestLot = { txid: 'a'.repeat(64), vout: 1, shares: 25_000_000_000n, ready: true }
const ready = {
  available: true, navSats: 500_000, supply: 500_000_000_000n, shareLots: [largestLot],
  maxStakeSats: 25_000, minStakeSats: 500, edgeBps: 100, depositFeeBps: 50, withdrawalFeeBps: 75,
  busy: false, shareAssetId: 'share-asset', recent: [],
} satisfies TableStatus
const arcade = { ...ready, maxStakeBps: 2000 } satisfies TableStatus
const verifiedDraw = {
  result: 'heads', side: 'tails', code: 1, roll: 34, stakeSats: 1000, payoutSats: 0, slot: 0, edgeBps: 100, round: 34740468,
  ticketHex: '0ac7bd9e1b9eb861ce57ec8d911d91142db33b2e7abc1d3e1933a7c3e8ca916ee803000001256c1c6b0086db974319aae26057295fea485ba31d',
  orderTxid: 'f4153ef0a1b1ba7e675d0ea6b40dad933828cdda6c690aad93d223e9b858d9f7',
  txid: 'cf8fed796ab9d1756d9bab26f5ea4c41a15376c0aedaec990cf9bdac99cff529',
  signature: '8479b599b87c4313dce6768e8a04a84710a0f15091ef6f452790f39d43427cf3a088217f15c7a8dec98cd675747ccc35',
  randomness: '45b4da8373d1efa946021d6d501f6896e3f0f0b16e8e098f7e70fbeae6824d7b',
}
function guestPool(id: string, navSats = 100_000, operatorUrl = 'http://operator.test') {
  const shareAssetId = id + '-shares'
  return {
    ...arcade, navSats, shareAssetId, shareLots: [],
    receiptVault: {
      version: 1, name: id, network: 'regtest', operatorUrl,
      controlAssetId: id + '-control', shareAssetId,
      operatorPubkey: 'operator', operatorPayoutPkScript: 'script', operatorFeeBps: 0,
      minHouseEdgeBps: 100, maxStakeBps: 2000, bootstrapTxid: 'bootstrap', checkpointPsbts: ['', ''],
      beacon: { games: 2, admissionProof: 1, depositFeeBps: 50, withdrawalFeeBps: 75 },
    },
  } satisfies TableStatus
}
const offlineReceiptVault = {
  ...guestPool('primary').receiptVault, network: 'mutinynet', operatorUrl: mutinynet.operator,
  bootstrapTxid: mutinynet.activations.primary, operatorPubkey: 'e'.repeat(64),
  operatorPayoutPkScript: '5120' + 'f'.repeat(64), controlAssetId: 'aa'.repeat(32) + '0000',
  shareAssetId: 'aa'.repeat(32) + '0100', checkpointPsbts: ['cHNidP8=', 'cHNidP9='],
}
function atomicPool(busy = false): TableStatus {
  const market = guestPool('atomic', ready.navSats)
  return { ...market, busy, shareLots: ready.shareLots,
    receiptVault: { ...market.receiptVault, beacon: { ...market.receiptVault.beacon, atomicLiquidity: 1 } } }
}
function queuedTransfer(kind: 'deposit' | 'withdraw' = 'deposit', seconds = 120) {
  return {
    queued: true as const, kind, revision: 'shown-revision', confirmed: true, orderTxid: 'b'.repeat(64), expires: Math.floor(Date.now() / 1000) + seconds,
    amount: kind === 'deposit' ? '10000' : '10000000000', minimum: kind === 'deposit' ? '9950000000' : '9925',
  }
}
let ownerId = 0
let cleanups: (() => void)[] = []

beforeEach(() => {
  vi.resetAllMocks()
  api.readTable.mockResolvedValue(ready)
  requestProof.mockImplementation((_round, done) => {
    done('b0'.repeat(32))
    return vi.fn()
  })
  api.checkSavedWager.mockResolvedValue('none')
  connected.wallet.mockReturnValue(wallet)
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
})
afterEach(() => {
  cleanups.forEach(cleanup => cleanup())
  cleanups = []
  vi.unstubAllGlobals()
})

async function mount(component: typeof BeaconPoolView | typeof BeaconTableView, initialized = true, location = '/', pools: OtherPools = {}) {
  const view = document.createElement('main')
  document.body.appendChild(view)
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ['/', '/pool', '/setup', '/how-it-works'].map(path => ({ path, component: { render: () => null } })),
  })
  const store = createStore({
    state: () => ({
      wallet: { isInitialized: initialized, publicKey: initialized ? `owner-${++ownerId}` : null },
      ark: { status: initialized ? 'connected' : 'disconnected', balanceSynced: initialized },
    }),
    getters: { 'ark/balance': () => 100_000 },
    actions: { 'ark/refreshBalance': vi.fn() },
  })
  await router.push(location)
  const app = createApp(component).use(store).use(router)
  app.provide(otherPoolsKey, pools)
  app.mount(view)
  const cleanup = () => { app.unmount(); view.remove() }
  cleanups.push(cleanup)
  function unmount() {
    cleanups = cleanups.filter(item => item !== cleanup)
    cleanup()
  }
  const text = () => view.textContent
  const button = (label: string) => Array.from(view.querySelectorAll('button')).find(node =>
    node.getAttribute('aria-label') === label || node.textContent?.trim() === label)
  function amount(id: string, value: string) {
    const input = view.querySelector<HTMLInputElement>(`#${id}`)!
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  async function submit(label: string) {
    await vi.waitFor(() => expect(button(label)?.disabled).toBe(false))
    button(label)!.click()
    await nextTick()
  }
  return { view, text, button, amount, submit, router, store, unmount }
}

type TableView = Awaited<ReturnType<typeof mount>>

describe('Beacon casino', () => {
  it('polls an idle paired table less often and honors Retry-After while healing', async () => {
    vi.useFakeTimers()
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    const pool = guestPool('paired')
    const market = { ...pool, receiptVault: { ...pool.receiptVault, beacon: { ...pool.receiptVault.beacon, pairedDirect: 1 } } }
    api.readTable.mockResolvedValue(market)
    try {
      const table = await mount(BeaconTableView)
      await vi.advanceTimersByTimeAsync(0)
      expect(api.readTable).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(6_000)
      expect(api.readTable).toHaveBeenCalledOnce()
      api.readTable.mockImplementationOnce(async () => { throw new PublicReadRateLimit('17') })
      await vi.advanceTimersByTimeAsync(6_000)
      expect(api.readTable).toHaveBeenCalledTimes(2)
      expect(table.text()).toContain('Live table unavailable')
      await vi.advanceTimersByTimeAsync(12_000)
      expect(api.readTable).toHaveBeenCalledTimes(2)
      api.readTable.mockResolvedValueOnce({ ...market, liquidityBusy: true })
      await vi.advanceTimersByTimeAsync(6_000)
      expect(api.readTable).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(6_000)
      expect(api.readTable).toHaveBeenCalledTimes(4)
    } finally {
      visibility.mockRestore()
      vi.useRealTimers()
    }
  })
  it('lets a wallet-free visitor play without sending a wager', async () => {
    const table = await mount(BeaconTableView, false)
    await table.submit('Coinflip')
    table.view.querySelector<HTMLInputElement>('input[value="tails"]')!.click()
    await table.submit('Flip practice coin')
    const result = table.view.querySelector('.casino-result strong')
    expect(result?.textContent).toMatch(/^(Heads|Tails)$/)
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('offers a bounded practice run inline and never starts when a field is edited or the stake form submits', async () => {
    // The previous practice play already used the current draw in this tab.
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
    cleanups.push(() => time.mockRestore())
    const table = await mount(BeaconTableView, false, '/?game=coin')
    await table.submit('Autoplay')
    const inline = table.view.querySelector('.game-wager .auto-inline')!
    expect(inline.textContent).toContain('Max staked 2,500 sats')
    expect(table.view.querySelector('dialog')).toBeNull()
    table.amount('auto-rounds', '101')
    await nextTick()
    expect(table.button('Start practice autoplay')?.disabled).toBe(true)
    table.amount('auto-rounds', '1')
    table.amount('beacon-wager', '700')
    await nextTick()
    expect(inline.textContent).toContain('Max staked 700 sats')
    table.view.querySelector('.casino-form')!.dispatchEvent(new Event('submit', { cancelable: true }))
    expect(requestProof).not.toHaveBeenCalled()
    await table.submit('Start practice autoplay')
    await vi.waitFor(() => expect(table.text()).toContain('All rounds complete.'))
    expect(requestProof).toHaveBeenCalledOnce()
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('requires a fresh confirmation after switching modes and blocks an unfundable run', async () => {
    const table = await mount(BeaconTableView, true, '/?game=coin')
    await table.submit('Autoplay')
    table.amount('auto-loss', '700')
    await table.submit('Live')
    expect(table.button('Start live autoplay')).toBeUndefined()
    await table.submit('Autoplay')
    expect(table.view.querySelector<HTMLInputElement>('#auto-loss')?.value).toBe('')
    table.amount('beacon-wager', '26000')
    await nextTick()
    expect(table.button('Start live autoplay')?.disabled).toBe(true)
    await table.submit('Close autoplay')
    expect(table.button('Autoplay')).toBe(document.activeElement)
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('shares all limits between the inline setup and advanced dialog without starting a wager', async () => {
    const table = await mount(BeaconTableView, true, '/?game=coin')
    for (const name of ['showModal', 'close'] as const) {
      if (name in HTMLDialogElement.prototype) continue
      Object.defineProperty(HTMLDialogElement.prototype, name, {
        configurable: true, value(this: HTMLDialogElement) { this.toggleAttribute('open', name === 'showModal') },
      })
      cleanups.push(() => Reflect.deleteProperty(HTMLDialogElement.prototype, name))
    }
    await table.submit('Autoplay')
    table.amount('auto-rounds', '9')
    table.amount('auto-loss', '750')
    await table.submit('Advanced')
    expect(table.view.querySelector<HTMLInputElement>('dialog[open] #auto-rounds')?.value).toBe('9')
    expect(table.view.querySelector<HTMLInputElement>('#auto-loss')?.value).toBe('750')
    await table.submit('10')
    table.amount('auto-loss', '1500')
    table.amount('auto-profit', '2000')
    table.amount('auto-wins', '3')
    await table.submit('Back to quick settings')
    expect(table.view.querySelector<HTMLInputElement>('#auto-rounds')?.value).toBe('10')
    expect(table.view.querySelector<HTMLInputElement>('#auto-loss')?.value).toBe('1500')
    expect(table.text()).toContain('Profit +2,000 sats · 3 wins in a row')
    table.amount('auto-rounds', '2')
    await nextTick()
    expect(table.button('Start practice autoplay')?.disabled).toBe(true)
    await table.submit('Advanced')
    expect(table.view.querySelector<HTMLInputElement>('#auto-wins')?.value).toBe('3')
    expect(requestProof).not.toHaveBeenCalled()
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('requires a separate live confirmation and accounts for the settled loss before stopping', async () => {
    const table = await mount(BeaconTableView, true, '/?game=coin')
    await table.submit('Live')
    table.view.querySelector<HTMLInputElement>('input[value="tails"]')!.click()
    table.amount('beacon-wager', '1000')
    await table.submit('Autoplay')
    expect(api.playTable).not.toHaveBeenCalled()
    expect(table.view.querySelector('.mode-badge')?.textContent).toBe('Live')
    const loss = table.view.querySelector<HTMLInputElement>('.auto-inline #auto-loss')!
    loss.value = '999'
    loss.dispatchEvent(new Event('input'))
    await nextTick()
    expect(table.button('Start live autoplay')?.disabled).toBe(true)
    loss.value = '1000'
    loss.dispatchEvent(new Event('input'))
    const settled = Promise.withResolvers<typeof verifiedDraw>()
    api.playTable.mockReturnValueOnce(settled.promise)
    await table.submit('Start live autoplay')
    expect(api.playTable).toHaveBeenCalledOnce()
    expect(table.button('Practice')?.disabled).toBe(true)
    expect(table.view.querySelector('.session-bar')?.textContent).toContain('0 rounds')
    settled.resolve(verifiedDraw)
    await vi.waitFor(() => expect(table.text()).toContain('Loss limit reached.'))
    expect(table.view.querySelector('[data-result="loss"]')?.textContent).toContain('You lost 1,000 sats')
    expect(table.view.querySelector('.session-bar')?.textContent).toContain('−1,000 sats')
    expect(table.view.querySelector('.session-bar')?.textContent).toContain('1 loss')
    await table.submit('Practice')
    expect(table.view.querySelector('.mode-badge')?.textContent).toBe('Practice')
    await table.submit('Live')
    expect(table.view.querySelector('.session-bar')?.textContent).toContain('1 round')
    await table.submit('Reset live session')
    expect(table.view.querySelector('.session-bar')?.textContent).toContain('0 rounds')
  })

  it('locks a future draw, retries the same failed round and reveals only after verification', async () => {
    const table = await mount(BeaconTableView, false, '/?game=dice')
    requestProof.mockReturnValueOnce(vi.fn())
    const before = Date.now()
    await table.submit('Roll dice')
    const [round, failed, , drand] = requestProof.mock.calls[0]
    expect(drand).toBe('evmnet')
    expect(timeOfRound(round) * 1000).toBeGreaterThan(before)
    expect(table.view.querySelector('[data-practice-round]')?.getAttribute('data-practice-round')).toBe(String(round))
    expect(table.text()).not.toContain('Rolled ')
    expect(table.view.querySelector<HTMLInputElement>('#beacon-wager')!.disabled).toBe(true)
    failed()
    await nextTick()
    expect(table.text()).toContain('Couldn’t verify draw')
    expect(table.view.querySelector('[data-practice-verified]')).toBeNull()
    await table.submit('Retry same draw')
    expect(requestProof.mock.calls[1][0]).toBe(round)
    expect(table.text()).toContain('Rolled 49')
    const proof = table.view.querySelector<HTMLAnchorElement>('[data-practice-verified]')
    expect(proof?.href).toBe('https://api.drand.sh/' + EVMNET.chainHash + '/public/' + round)
    expect(table.view.querySelector('[data-practice-round]')).toBeNull()
    expect(table.view.querySelector('.casino-receipts details')).toBeNull()
    expect(api.playTable).not.toHaveBeenCalled()
    expect(api.resumeTable).not.toHaveBeenCalled()
    table.amount('beacon-wager', '700')
    await nextTick()
    expect(table.view.querySelector('[data-practice-verified]')).toBeNull()
  })

  it('starts Arcade guests in Slots practice and draws without placing a wager', async () => {
    api.readTable.mockResolvedValue(arcade)
    const table = await mount(BeaconTableView, false)
    await table.submit('Spin reels')
    expect(table.view.querySelector('h1')?.textContent).toBe('Triple Spin')
    expect(table.button('Practice')?.getAttribute('aria-pressed')).toBe('true')
    expect(table.view.querySelector('.casino-result strong')?.textContent).toMatch(/^(Three of a kind|No match)$/)
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('opens Slots and plays before the first table response, without replacing an active practice game', async () => {
    const offline = Promise.withResolvers<TableStatus>()
    api.readTable.mockReturnValue(offline.promise)
    const table = await mount(BeaconTableView, false)
    expect(table.button('Practice')?.getAttribute('aria-pressed')).toBe('true')
    await table.submit('Spin reels')
    await table.submit('Dice')
    await table.submit('Roll dice')
    const result = table.view.querySelector('.casino-result')?.textContent
    expect(result).toContain('Rolled')
    expect(table.button('Live')?.disabled).toBe(true)
    offline.resolve(ready)
    await vi.waitFor(() => expect(table.button('Live')?.disabled).toBe(false))
    expect(table.view.querySelector('.casino-result')?.textContent).toBe(result)
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('can interrupt a practice animation immediately without showing a stale result in another game', async () => {
    api.readTable.mockResolvedValue(arcade)
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    const terminate = vi.fn()
    requestProof.mockReturnValueOnce(terminate)
    const table = await mount(BeaconTableView, false)
    await table.submit('Rocket')
    vi.useFakeTimers()
    try {
      table.button('Launch rocket')!.click()
      await nextTick()
      expect(table.view.querySelector('.arcade-stage.is-drawing')).not.toBeNull()
      table.button('Slots')!.click()
      await nextTick()
      expect(table.button('Spin reels')?.disabled).toBe(false)
      expect(terminate).toHaveBeenCalledOnce()
      requestProof.mock.calls[0][1]('00'.repeat(32))
      await nextTick()
      expect(table.view.querySelector('[data-practice-verified]')).toBeNull()
      expect(table.view.querySelector('.casino-result')?.textContent).toContain('Match three symbols')
      expect(api.playTable).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })

  it('keeps returning wallets playable when a deployment has no Arcade vault', async () => {
    api.readTable.mockResolvedValue({ ...ready, available: false, shareAssetId: '', reason: 'No Arcade vault' })
    const table = await mount(BeaconTableView)
    await table.submit('Spin reels')
    expect(table.button('Practice')?.getAttribute('aria-pressed')).toBe('true')
    expect(table.button('Live')?.disabled).toBe(true)
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('preserves pending recovery even with no Arcade vault configured', async () => {
    api.readTable.mockResolvedValue({ ...ready, available: false, shareAssetId: '', pending: 'saved' })
    const table = await mount(BeaconTableView)
    await table.submit('Resume pending wager')
    expect(api.resumeTable).toHaveBeenCalledOnce()
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('keeps recovery and practice available while a delayed settlement blocks new live bets', async () => {
    api.readTable.mockResolvedValue({
      ...ready, available: false, settlementDelayed: true, admissionPause: 'recovery-only', busy: true, pending: 'saved',
      reason: 'Settlement is delayed.',
    })
    const table = await mount(BeaconTableView)
    await vi.waitFor(() => expect(table.view.querySelector('.draw-source')?.textContent).toContain('Delayed'))
    expect(table.text()).toContain('Settlement is delayed.')
    expect(table.button('Practice')?.disabled).toBe(false)
    expect(table.button('Wager in progress')?.disabled).toBe(true)
    await table.submit('Resume pending wager')
    expect(api.resumeTable).toHaveBeenCalledOnce()
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('reports a slow keeper separately from a proof rejection and reopens after a fresh scan', async () => {
    api.readTable.mockResolvedValue({ ...ready, admissionPause: 'keeper-delayed' })
    const table = await mount(BeaconTableView)
    await vi.waitFor(() => expect(table.text()).toContain('This pool is catching up.'))
    expect(table.text()).not.toContain('could not verify')
    expect(table.button('Live')?.disabled).toBe(true)
    api.readTable.mockResolvedValue(ready)
    table.button('Check again')!.click()
    await vi.waitFor(() => expect(table.button('Live')?.disabled).toBe(false))
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('pauses new wagers after a proof rejection while Practice stays open', async () => {
    api.readTable.mockResolvedValue({ ...ready, admissionPause: 'unsupported-proof' })
    const table = await mount(BeaconTableView)
    await vi.waitFor(() => expect(table.text()).toContain('The operator could not verify the Quicknet signature.'))
    expect(table.text()).toContain('Unadmitted orders can be refunded after their deadline.')
    expect(table.button('Live')?.disabled).toBe(true)
    await table.submit('Spin reels')
    expect(requestProof).toHaveBeenCalledOnce()
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('shows the paused Live view without funding and resumes when the table recovers', async () => {
    api.readTable.mockResolvedValue({
      ...ready, settlementDelayed: true, busy: true,
      draw: { round: 34_757_129, delayed: true, issue: 'unsupported-proof' },
      reason: 'The operator could not verify the draw signature.',
    })
    const table = await mount(BeaconTableView)
    await vi.waitFor(() => expect(table.view.querySelector('.live-pause')).not.toBeNull())
    const notice = table.view.querySelector('.live-pause')
    expect(notice?.textContent).toContain('Live wagers paused')
    expect(notice?.textContent).toContain('34,757,129')
    expect(notice?.querySelector('a')?.getAttribute('href')).toBe('/pool')
    expect(table.button('Practice')?.getAttribute('aria-pressed')).toBe('true')
    await table.submit('Live')
    expect(table.button('Live')?.getAttribute('aria-pressed')).toBe('true')
    expect(table.button('Wagers unavailable')?.disabled).toBe(true)
    table.view.querySelector('.game-wager form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await nextTick()
    expect(api.playTable).not.toHaveBeenCalled()

    api.readTable.mockResolvedValue(ready)
    await table.submit('Check again')
    await vi.waitFor(() => expect(table.view.querySelector('.live-pause')).toBeNull())
    expect(table.button('Live')?.getAttribute('aria-pressed')).toBe('true')
    expect(table.button('Spin reels · 500 sats')?.disabled).toBe(false)
  })

  it('offers only a separate idle pool with matching terms and capacity without moving a saved wager', async () => {
    const vault = { network: 'regtest', controlAssetId: 'original', shareAssetId: 'original-shares', operatorUrl: 'http://operator.test/', operatorPubkey: 'operator' }
    const draw = { round: 34_757_129, delayed: true, issue: 'proof-unavailable' }
    api.readTable.mockResolvedValue({
      ...arcade, available: false, pending: 'saved', receiptVault: vault, settlementDelayed: true, busy: true, draw,
    })
    const other = { ...vault, controlAssetId: 'independent', shareAssetId: 'other-shares', operatorUrl: 'http://operator.test', operatorPubkey: 'other-pool',
      beacon: { games: 2, admissionProof: 1 } } as TableStatus['receiptVault']
    const open = { ...arcade, navSats: 100_000, receiptVault: other }
    const pools = shallowReactive<OtherPools>({ east: open })
    const table = await mount(BeaconTableView, true, '/?game=coin', pools)
    const link = () => table.view.querySelector('.pool-alternative a')
    await vi.waitFor(() => expect(link()?.getAttribute('href')).toBe('/lanes/east/?game=coin'))
    expect(table.text()).toContain('Existing wagers stay here')
    for (const bad of [{ busy: true }, { settlementDelayed: true }, { admissionPause: 'recovery-only' },
      { available: false }, { edgeBps: 200 }, { rejectedBatch: { txid: 'ab'.repeat(32), round: draw.round } },
      { receiptVault: { ...other!, beacon: { games: 2 } } }, { receiptVault: vault }, { receiptVault: { ...other!, network: 'mutinynet' } }]) {
      pools.east = { ...open, ...bad } as TableStatus
      await nextTick()
      expect(link()).toBeNull()
    }
    pools.east = open
    await table.submit('Practice')
    await table.submit('Lottery')
    await nextTick()
    expect(link()).toBeNull() // 500 sats at 63.36x exceeds this pool's 20,000 sat exposure limit.
    await table.submit('Coinflip')
    await vi.waitFor(() => expect(link()).not.toBeNull())
    api.readTable.mockResolvedValue({ ...arcade, receiptVault: vault, settlementDelayed: true, busy: true,
      draw: { ...draw, issue: 'unsupported-proof' } })
    await table.submit('Check again')
    await vi.waitFor(() => expect(link()).toBeNull())
    pools.east = { ...open, receiptVault: { ...other!, operatorUrl: 'http://different.test' } }
    await nextTick()
    expect(link()).not.toBeNull()
    api.readTable.mockResolvedValue({ ...arcade, receiptVault: vault, admissionPause: 'unsupported-proof' })
    await table.submit('Check again')
    await vi.waitFor(() => expect(table.text()).toContain('The operator could not verify the Quicknet signature.'))
    expect(link()).not.toBeNull()
    pools.east = open
    await nextTick()
    expect(link()).toBeNull()
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('opens the linked game before the vault responds', async () => {
    const service = Promise.withResolvers<TableStatus>()
    api.readTable.mockReturnValue(service.promise)
    const table = await mount(BeaconTableView, true, '/?game=lottery')
    expect(table.view.querySelector('h1')?.textContent).toBe('Pick 64')
    await table.submit('Draw a ball')
    service.resolve(ready)
    await vi.waitFor(() => expect(table.button('Live')?.disabled).toBe(false))
    expect(table.view.querySelector('h1')?.textContent).toBe('Pick 64')
    await table.router.push('/')
    await nextTick()
    expect(table.view.querySelector('h1')?.textContent).toBe('Triple Spin')
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('lets an offline Main guest review a checked pool that can cover the current pick', async () => {
    api.readTable.mockRejectedValue(new Error('The beacon table is offline.'))
    const east = guestPool('east')
    const pools = shallowReactive<OtherPools>({
      old: { ...east, receiptVault: { ...east.receiptVault, beacon: { games: 2, depositFeeBps: 50, withdrawalFeeBps: 75 } } },
      busy: { ...east, busy: true },
      paused: { ...east, admissionPause: 'unsupported-proof' },
      east,
    })
    const table = await mount(BeaconTableView, false, '/?game=coin', pools)
    const link = () => table.view.querySelector<HTMLAnchorElement>('.live-pause a')
    await vi.waitFor(() => expect(link()?.getAttribute('href')).toBe('/lanes/east/?game=coin'))
    expect(table.text()).toContain('Live table unavailable')
    expect(table.text()).not.toContain('Same house edge')
    expect(table.button('Live')?.disabled).toBe(true)
    await table.submit('Lottery')
    expect(link()).toBeNull()
    pools.east = guestPool('east', 160_000)
    await vi.waitFor(() => expect(link()?.getAttribute('href')).toBe('/lanes/east/?game=lottery'))
    expect(table.router.currentRoute.value.fullPath).toBe('/?game=lottery')
    expect(api.playTable).not.toHaveBeenCalled()
    expect(api.resumeTable).not.toHaveBeenCalled()
  })

  it('keeps stale operator rejection out of new guest recommendations after Main goes offline', async () => {
    const main = guestPool('primary')
    api.readTable.mockResolvedValue({
      ...main, available: false, admissionPause: 'recovery-only', settlementDelayed: true, busy: true,
      draw: { round: 34_757_129, delayed: true, issue: 'unsupported-proof' },
    })
    const west = guestPool('west', 100_000, 'http://different.test')
    const pools = shallowReactive<OtherPools>({
      rejected: guestPool('rejected', 100_000, 'http://operator.test/shared'),
      edge: { ...west, edgeBps: 200 },
      'wrong-network': { ...west, receiptVault: { ...west.receiptVault, network: 'mutinynet' } },
      'same-vault': { ...west, receiptVault: { ...west.receiptVault, controlAssetId: main.receiptVault.controlAssetId } },
    })
    const table = await mount(BeaconTableView, false, '/?game=coin', pools)
    const link = () => table.view.querySelector('.live-pause a[href^="/lanes/"]')
    await vi.waitFor(() => expect(table.text()).toContain('Live wagers paused'))
    expect(link()).toBeNull()
    api.readTable.mockRejectedValue(new Error('The beacon table is offline.'))
    await table.submit('Check again')
    await vi.waitFor(() => expect(table.text()).toContain('Live table unavailable'))
    expect(link()).toBeNull()
    pools.west = west
    await vi.waitFor(() => expect(link()?.getAttribute('href')).toBe('/lanes/west/?game=coin'))
  })

  it.each(['offline', 'recovery-only'] as const)('links a guest to another pool’s share view when Main is %s', async state => {
    if (state === 'offline') api.readTable.mockRejectedValue(new Error('The beacon table is offline.'))
    else api.readTable.mockResolvedValue({
      ...guestPool('primary'), admissionPause: 'recovery-only', settlementDelayed: true, busy: true,
      draw: { round: 34_757_129, delayed: true, issue: 'unsupported-proof' },
    })
    const west = guestPool('west', 100_000, 'http://different.test')
    const pool = await mount(BeaconPoolView, false, '/pool', { west })
    const link = () => pool.view.querySelector<HTMLAnchorElement>('a[href="/lanes/west/pool"]')
    await vi.waitFor(() => expect(link()?.textContent?.trim()).toBe('Review west pool →'))
    expect(pool.router.currentRoute.value.fullPath).toBe('/pool')
    expect(api.depositTable).not.toHaveBeenCalled()
    expect(api.resumeLiquidity).not.toHaveBeenCalled()
  })

  it('keeps receipt links and a saved LP transfer on Main during recovery', async () => {
    api.readTable.mockResolvedValue({
      ...guestPool('primary'), admissionPause: 'recovery-only', liquidityPending: true,
    })
    const pools = { west: guestPool('west', 100_000, 'http://different.test') }
    const pool = await mount(BeaconPoolView, true, '/pool', pools)
    await vi.waitFor(() => expect(pool.button('Resume pool transfer')?.disabled).toBe(false))
    expect(pool.view.querySelector('a[href^="/lanes/"]')).toBeNull()

    api.readTable.mockRejectedValue(new Error('The beacon table is offline.'))
    const order = 'c'.repeat(64)
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'pending' })))
    const table = await mount(BeaconTableView, false, '/#receipt/' + order, pools)
    await vi.waitFor(() => expect(table.text()).toContain('Live table unavailable'))
    expect(table.view.querySelector('a[href^="/lanes/"]')).toBeNull()
    expect(table.router.currentRoute.value.hash).toBe('#receipt/' + order)
  })

  it('offers Live only when available and retains the game during wallet setup', async () => {
    const table = await mount(BeaconTableView, false, '/?game=rocket')
    await table.submit('Live')
    await table.submit('Set up wallet')
    await vi.waitFor(() => expect(table.router.currentRoute.value.fullPath).toBe('/setup?game=rocket'))
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it.each([
    { game: 'Slots', action: 'Spin reels', code: 2 },
    { game: 'Wheel', action: 'Spin wheel', code: 15, pick: (table: TableView) => table.submit('8') },
    { game: 'Dice', action: 'Roll dice', code: 65, pick: (table: TableView) => table.amount('win-steps', '1') },
    { game: 'Rocket', action: 'Launch rocket', code: 224, pick: (table: TableView) => table.amount('win-steps', '32') },
    { game: 'Lottery', action: 'Draw a ball', code: 191, pick: (table: TableView) => {
      const field = table.view.querySelector<HTMLSelectElement>('#lucky-ball')!
      field.value = '64'
      field.dispatchEvent(new Event('change', { bubbles: true }))
    } },
  ])('sends the committed numeric selection for $game', async ({ game, action, code, pick }) => {
    api.readTable.mockResolvedValue(arcade)
    const table = await mount(BeaconTableView)
    await table.submit('Live')
    expect(table.view.querySelector('h1')?.textContent).toBe('Triple Spin')
    await table.submit(game)
    await pick?.(table)
    await table.submit(action + ' · 500 sats')
    expect(api.playTable).toHaveBeenCalledExactlyOnceWith(wallet, 500, code, expect.any(Function))
  })

  it.each([
    ['Slots', 'Spin reels', 1, 16, 0, '25%', '3.96×', '1,980 sats'],
    ['Slots', 'Spin reels', 2, 40, 0, '62.5%', '1.584×', '792 sats'],
    ['Wheel', 'Spin wheel', 1, 16, 2, '25%', '3.96×', '1,980 sats'],
    ['Wheel', 'Spin wheel', 2, 32, 2, '50%', '1.98×', '990 sats'],
    ['Lottery', 'Draw a ball', 1, 4, 6, '6.25%', '15.84×', '7,920 sats'],
    ['Lottery', 'Draw a ball', 2, 8, 6, '12.5%', '7.92×', '3,960 sats'],
    ['Lottery', 'Draw a ball', 3, 16, 6, '25%', '3.96×', '1,980 sats'],
    ['Lottery', 'Draw a ball', 4, 32, 6, '50%', '1.98×', '990 sats'],
  ] as const)('quotes and signs the selected %s variant for %s preset %i', async (game, action, index, wins, start, chance, rate, payout) => {
    api.readTable.mockResolvedValue(arcade)
    const table = await mount(BeaconTableView)
    await table.submit('Live')
    await table.submit(game)
    const preset = table.view.querySelectorAll<HTMLButtonElement>('.coverage-options button')[index]
    preset.click()
    await nextTick()
    expect(preset.getAttribute('aria-pressed')).toBe('true')
    expect(Array.from(table.view.querySelectorAll('.wager-summary dd'), el => el.textContent?.trim())).toEqual([chance, rate, payout])
    await table.submit(action + ' · 500 sats')
    expect(api.playTable).toHaveBeenCalledExactlyOnceWith(wallet, 500, { game: game.toLowerCase(), wins, start }, expect.any(Function))
  })

  it('restores a wrapped Wheel selection from the signed receipt after playing identical odds in Practice', async () => {
    api.readTable.mockResolvedValue(arcade)
    const draw = Promise.withResolvers<unknown>()
    const layout: ArcadeVariant = { game: 'wheel', wins: 16, start: 7 }
    const script = hex.decode('5120' + verifiedDraw.ticketHex.slice(0, 64))
    const ticketHex = hex.encode(encodeTicket(script, 500, 80, 1797074751, variantTicketId(new Uint8Array(16), layout)))
    api.playTable.mockImplementation((_wallet, _stake, _code, report) => {
      report('Confirming ticket…')
      return draw.promise
    })
    const table = await mount(BeaconTableView)
    await table.submit('Live')
    await table.submit('Wheel')
    await table.submit('8')
    table.view.querySelectorAll<HTMLButtonElement>('.coverage-options button')[1].click()
    await table.submit('Spin wheel · 500 sats')
    await table.submit('Practice')
    await table.submit('Slots')
    table.view.querySelectorAll<HTMLButtonElement>('.coverage-options button')[1].click()
    await table.submit('Spin reels')
    expect(table.view.querySelector('.casino-result')?.textContent).toContain('No match on the first two reels')
    draw.resolve({ ...verifiedDraw, code: 80, roll: 9, stakeSats: 500, payoutSats: 1980, ticketHex })
    await vi.waitFor(() => expect(table.view.querySelector('.live-ticket')?.textContent).toContain('Pocket 1'))
    await table.submit('View result')
    expect(table.view.querySelector('h1')?.textContent).toBe('Lucky Wheel')
    expect(table.view.querySelector('.casino-result')?.textContent).toContain('Pocket 1')
    expect(table.view.querySelector('.pockets button[aria-pressed=true]')?.textContent).toBe('8')
    expect(table.view.querySelectorAll('.pockets .covered')).toHaveLength(2)
    await table.submit('1')
    expect(table.view.querySelector('.casino-result')?.textContent).not.toContain('You won')
    expect(api.playTable).toHaveBeenCalledOnce()
  })

  it('updates the displayed odds, payout and stake cap with the Dice slider', async () => {
    api.readTable.mockResolvedValue(arcade)
    const table = await mount(BeaconTableView)
    await table.submit('Live')
    await table.submit('Dice')
    const summary = () => Array.from(table.view.querySelectorAll('.wager-summary dd'), node => node.textContent?.trim())
    const stake = table.view.querySelector<HTMLInputElement>('#beacon-wager')!
    table.amount('win-steps', '1')
    await nextTick()
    expect(summary()).toEqual(['1.5625%', '63.36×', '31,680 sats'])
    await table.submit('Max')
    expect(stake.value).toBe('1603')
    table.amount('win-steps', '32')
    await nextTick()
    expect(summary()).toEqual(['50%', '1.98×', '3,173 sats'])
    await table.submit('Max')
    expect(stake.value).toBe('100000')
  })

  it('explains unavailable Lottery stakes and keeps the selected amount when pool equity grows', async () => {
    api.readTable.mockResolvedValue({ ...arcade, navSats: 100_000 })
    vi.useFakeTimers()
    try {
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
      const table = await mount(BeaconTableView, false, '/?game=lottery')
      const stake = table.view.querySelector<HTMLInputElement>('#beacon-wager')!
      table.amount('beacon-wager', '721')
      await vi.advanceTimersByTimeAsync(0)
      table.button('Live')!.click()
      await nextTick()
      expect(stake.value).toBe('721')
      expect(table.text()).toContain('The pool needs 55,900 sats more equity for a 500-sat stake')
      expect(table.view.querySelector('#wager-capacity + a')?.getAttribute('href')).toBe('/pool')
      expect(table.button('Above pool limit')?.disabled).toBe(true)
      expect(table.button('Set up wallet')).toBeUndefined()
      for (const label of ['½', '2×', 'Max']) {
        expect(table.button(label)?.disabled).toBe(true)
        table.button(label)?.click()
      }
      expect(stake.value).toBe('721')

      api.readTable.mockResolvedValue(arcade)
      await vi.advanceTimersByTimeAsync(6_000)
      expect(table.view.querySelector('#wager-capacity')).toBeNull()
      expect(stake.value).toBe('721')
      expect(table.button('Set up wallet')?.disabled).toBe(false)
      expect(api.playTable).not.toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
      vi.useRealTimers()
    }
  })

  it.each([
    { game: 'dice', action: 'Roll dice', code: 67 },
    { game: 'rocket', action: 'Launch rocket', code: 195 },
  ])('offers the closest playable $game payout at the entered stake', async ({ game, action, code }) => {
    api.readTable.mockResolvedValue({ ...arcade, navSats: 100_000 })
    const table = await mount(BeaconTableView, true, '/?game=' + game)
    await table.submit('Live')
    table.amount('beacon-wager', '750')
    table.amount('win-steps', '1')
    await nextTick()
    expect(table.button('Above pool limit')?.disabled).toBe(true)
    expect(table.view.querySelector<HTMLInputElement>('#win-steps')?.value).toBe('1')
    expect(table.text()).toContain('Choose a lower payout to keep your 750-sat stake.')
    await table.submit('Use 21.12×')
    expect(table.view.querySelector<HTMLInputElement>('#beacon-wager')?.value).toBe('750')
    expect(table.view.querySelector<HTMLInputElement>('#win-steps')?.value).toBe('3')
    expect(table.view.querySelector('#wager-capacity')).toBeNull()
    expect(api.playTable).not.toHaveBeenCalled()
    await table.submit(action + ' · 750 sats')
    expect(api.playTable).toHaveBeenCalledExactlyOnceWith(wallet, 750, code, expect.any(Function))
  })

  it.each([false, true])('offers a checked pool for a Lottery stake the current pool cannot cover (wallet connected %s)', async initialized => {
    api.readTable.mockResolvedValue(guestPool('primary', 40_000))
    const east = guestPool('east', 160_000)
    const pools = shallowReactive<OtherPools>({ east })
    const table = await mount(BeaconTableView, initialized, '/?game=lottery', pools)
    const link = () => table.view.querySelector<HTMLAnchorElement>('.stake-capacity a[href^="/lanes/"]')
    await table.submit('Live')
    expect(table.button('Above pool limit')?.disabled).toBe(true)
    expect(link()?.getAttribute('href')).toBe('/lanes/east/?game=lottery')

    table.amount('beacon-wager', '514')
    await nextTick()
    expect(link()).toBeNull()
    table.amount('beacon-wager', '499')
    await nextTick()
    expect(link()).toBeNull()
    table.amount('beacon-wager', '505')
    await nextTick()
    expect(link()?.textContent?.trim()).toBe('Review east pool →')
    expect(table.router.currentRoute.value.fullPath).toBe('/?game=lottery')
    expect(api.playTable).not.toHaveBeenCalled()
    expect(api.resumeTable).not.toHaveBeenCalled()
  })

  it('excludes unavailable, unchecked and incompatible pools from the Lottery capacity review', async () => {
    const main = guestPool('primary', 40_000)
    const east = guestPool('east', 160_000)
    api.readTable.mockResolvedValue(main)
    const pools = shallowReactive<OtherPools>({ east })
    const table = await mount(BeaconTableView, false, '/?game=lottery', pools)
    const link = () => table.view.querySelector('.stake-capacity a[href^="/lanes/"]')
    await table.submit('Live')
    expect(link()).not.toBeNull()
    for (const change of [
      { available: false }, { busy: true }, { admissionPause: 'unsupported-proof' }, { edgeBps: 200 },
      { receiptVault: { ...east.receiptVault, network: 'mutinynet' } },
      { receiptVault: { ...east.receiptVault, shareAssetId: main.receiptVault.controlAssetId } },
      { receiptVault: { ...east.receiptVault, beacon: { ...east.receiptVault.beacon, admissionProof: undefined } } },
    ] satisfies Partial<TableStatus>[]) {
      pools.east = { ...east, ...change }
      await nextTick()
      expect(link()).toBeNull()
    }
    pools.east = east
    observePoolOperator(pools, { ...east, admissionPause: 'unsupported-proof' })
    await nextTick()
    expect(link()).toBeNull()
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('shows when the vault has too little remaining capacity for the minimum Lottery stake', async () => {
    api.readTable.mockResolvedValue({ ...arcade, navSats: 999_700 })
    const table = await mount(BeaconTableView, false, '/?game=lottery')
    await table.submit('Live')
    expect(table.text()).toContain('The vault is too close to its equity cap for a 500-sat stake.')
    expect(table.text()).not.toContain('more equity')
    expect(table.view.querySelector('#wager-capacity + a')).toBeNull()
    expect(table.button('Above pool limit')?.disabled).toBe(true)
    expect(table.button('Set up wallet')).toBeUndefined()
  })

  it('keeps recovery ahead of an unavailable Lottery stake', async () => {
    api.readTable.mockResolvedValue({ ...guestPool('primary'), pending: 'saved' })
    const table = await mount(BeaconTableView, true, '/?game=lottery', { east: guestPool('east', 160_000) })
    await vi.waitFor(() => expect(table.button('Wager in progress')?.disabled).toBe(true))
    expect(table.view.querySelector('#wager-capacity')).toBeNull()
    await table.submit('Resume pending wager')
    expect(api.resumeTable).toHaveBeenCalledOnce()
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('keeps the first action in Practice after a live quote arrives for a connected wallet', async () => {
    const service = Promise.withResolvers<TableStatus>()
    api.readTable.mockReturnValue(service.promise)
    const table = await mount(BeaconTableView)
    const action = table.button('Spin reels')
    expect(action?.disabled).toBe(false)
    service.resolve({ ...arcade, edgeBps: 200 })
    await vi.waitFor(() => expect(table.button('Live')?.disabled).toBe(false))
    expect(table.button('Spin reels')).toBe(action)
    await table.submit('Spin reels')
    expect(table.button('Practice')?.getAttribute('aria-pressed')).toBe('true')
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('previews a gross payout and sends the selected side and stake', async () => {
    api.playTable.mockResolvedValue({
      round: 45, stakeSats: 1250, payoutSats: 2475, code: 1, roll: 23, side: 'tails', result: 'tails', txid: 'settlement',
      orderTxid: 'order', signature: 'signature', randomness: 'randomness', slot: 1, ticketHex: 'ticket', edgeBps: 100,
    })
    const table = await mount(BeaconTableView)
    await table.submit('Live')
    await table.submit('Coinflip')
    table.view.querySelector<HTMLInputElement>('input[value="tails"]')!.click()
    table.amount('beacon-wager', '1250')
    await vi.waitFor(() => expect(table.text()).toContain('2,475'))
    await table.submit('Place wager')
    expect(api.playTable).toHaveBeenCalledExactlyOnceWith(wallet, 1250, 'tails', expect.any(Function))
    await vi.waitFor(() => expect(table.text()).toContain('Wager ticket'))
  })

  it('opens a separate game only after durable funding, without sharing the order or unlocking it', async () => {
    const main = guestPool('primary')
    const open = guestPool('north')
    const pools = shallowReactive<OtherPools>({ north: open })
    api.readTable.mockResolvedValue(main)
    const payout = Promise.withResolvers<unknown>()
    const draw = { orderTxid: 'c'.repeat(64), round: 45, stakeSats: 500, code: 0, roll: 24, payoutSats: 990 }
    api.playTable.mockReturnValue(payout.promise)
    const table = await mount(BeaconTableView, true, '/?game=coin', pools)
    const link = () => table.view.querySelector<HTMLAnchorElement>('.wager-tracking a')
    await table.submit('Live')
    await table.submit('Place wager')
    try {
      const report = api.playTable.mock.calls[0][3]
      report('Submitting wager…')
      await nextTick()
      expect(link()).toBeNull()
      report('Confirming ticket…', undefined, { orderTxid: draw.orderTxid, controlAssetId: main.receiptVault.controlAssetId })
      await nextTick()
      expect(link()?.getAttribute('href')).toBe('/lanes/north/?game=coin')
      expect(link()?.target).toBe('_blank')
      expect(link()?.rel).toContain('noopener')
      expect(table.button('Copy wager ID')).toBeTruthy()
      expect(table.button('Live · 500 sats')?.disabled).toBe(true)
      for (const change of [{ busy: true }, { edgeBps: 200 }, { navSats: 100 }, { settlementDelayed: true }]) {
        pools.north = { ...open, ...change }
        await nextTick()
        expect(link()).toBeNull()
      }
      pools.north = open
      report('Confirming settlement…', { ...draw, orderTxid: 'b'.repeat(64) })
      await nextTick()
      expect(table.text()).not.toContain('990 sats pending')
      report('Confirming settlement…', draw)
      await nextTick()
      expect(table.view.querySelector('.casino-result')?.textContent).toContain('990 sats pending')
      expect(link()?.dataset.reviewPool).toBe('north')
      await table.submit('Practice')
      await table.submit('Dice')
      expect(link()).toBeNull()
      await table.submit('View live')
      expect(link()?.getAttribute('href')).toBe('/lanes/north/?game=coin')
      expect(api.playTable).toHaveBeenCalledOnce()
    } finally {
      payout.resolve({ ...draw, side: 'heads', result: 'heads', txid: 'settlement' })
    }
    await vi.waitFor(() => expect(table.text()).toContain('You won 490 sats'))
    expect(table.view.querySelector('.wager-tracking')).toBeNull()
  })

  it('offers the same game before queuing only while another pool can cover it', async () => {
    const tableState = { ...guestPool('primary', 400_000), busy: true }
    api.readTable.mockResolvedValue(tableState)
    const pools = shallowReactive<OtherPools>({ north: guestPool('north', 200_000) })
    const table = await mount(BeaconTableView, true, '/?game=lottery', pools)
    await table.submit('Live')
    const link = () => table.view.querySelector('.wager-tracking a')
    expect(link()?.getAttribute('href')).toBe('/lanes/north/?game=lottery')
    table.amount('beacon-wager', '900')
    await nextTick()
    expect(link()).toBeNull()
    table.amount('beacon-wager', '500')
    await nextTick()
    expect(link()).toBeTruthy()
    pools.north = { ...pools.north, busy: true }
    await nextTick()
    expect(link()).toBeNull()
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('reveals an indexed live draw while keeping the wager locked until settlement', async () => {
    const settlement = Promise.withResolvers<unknown>()
    const draw = { orderTxid: 'a'.repeat(64), round: 45, stakeSats: 500, code: 0, roll: 24, payoutSats: 990 }
    let report!: (text: string, preview?: typeof draw) => void
    api.playTable.mockImplementation((_wallet, _stake, _code, progress) => {
      report = progress
      return settlement.promise
    })
    const table = await mount(BeaconTableView, true, '/?game=coin')
    await table.submit('Live')
    await table.submit('Place wager')
    const stage = table.view.querySelector('.arcade-stage')!
    const result = () => table.view.querySelector('.casino-result')?.textContent
    try {
      expect(stage.classList.contains('is-drawing')).toBe(true)
      report('Waiting for draw…', { ...draw, code: 1 })
      await nextTick()
      expect(stage.classList.contains('is-drawing')).toBe(true)
      report('Draw verified', draw)
      report('Verifying payout…')
      await nextTick()
      expect(stage.classList.contains('is-drawing')).toBe(false)
      expect(stage.classList.contains('is-won')).toBe(false)
      expect(result()).toContain('Heads')
      expect(result()).toContain('990 sats pending')
      expect(result()).not.toContain('You won')
      expect(table.view.querySelector('.session-bar')?.textContent).toContain('0 rounds')
      expect(table.button('Live · 500 sats')?.disabled).toBe(true)
    } finally {
      settlement.resolve({
        ...draw, side: 'heads', result: 'heads', txid: 'settlement',
        signature: 'signature', randomness: 'randomness', slot: 0, ticketHex: 'ticket', edgeBps: 100,
      })
    }
    await vi.waitFor(() => expect(result()).toContain('You won 490 sats'))
    expect(table.view.querySelector('.session-bar')?.textContent).toContain('+490 sats')
  })

  it('uses combined wallet outputs for a wager and keeps dust change out of the stake', async () => {
    api.readTable.mockResolvedValue({ ...arcade, funding: { fresh: [700, 700], renewable: [] } })
    const table = await mount(BeaconTableView)
    await table.submit('Live')
    await table.submit('Coinflip')

    table.amount('beacon-wager', '1100')
    await nextTick()
    expect(table.button('Adjust stake')?.disabled).toBe(true)
    expect(api.playTable).not.toHaveBeenCalled()

    await table.submit('Max')
    expect(table.view.querySelector<HTMLInputElement>('#beacon-wager')?.value).toBe('1400')
    expect(table.button('Place wager')?.disabled).toBe(false)

    table.amount('beacon-wager', '1000')
    await table.submit('Place wager')
    expect(api.playTable).toHaveBeenCalledExactlyOnceWith(wallet, 1000, 'heads', expect.any(Function))
  })

  it('limits Direct wagers and their Max button to four wallet outputs', async () => {
    const direct = guestPool('direct')
    api.readTable.mockResolvedValue({
      ...direct,
      receiptVault: { ...direct.receiptVault, beacon: {
        ...direct.receiptVault.beacon, directAdmission: 1, atomicLiquidity: 1, drand: 'evmnet',
      } },
      funding: { fresh: [700, 700, 700, 700, 700], renewable: [] },
    })
    const table = await mount(BeaconTableView)
    await table.submit('Live')
    await table.submit('Coinflip')

    table.amount('beacon-wager', '3500')
    await nextTick()
    expect(table.button('Adjust stake')?.disabled).toBe(true)
    expect(api.playTable).not.toHaveBeenCalled()

    await table.submit('Max')
    expect(table.view.querySelector<HTMLInputElement>('#beacon-wager')?.value).toBe('2800')
    expect(table.button('Place wager')?.disabled).toBe(false)
  })

  it('checks only requested wallet pages, keeps verified rows on partial failure and retries missing orders', async () => {
    const ids = ['a', 'b', 'c', 'd'].map(char => char.repeat(64))
    const row = (orderTxid: string, round: number) => ({ orderTxid, result: {
      orderTxid, round, stakeSats: 1000, payoutSats: 0, code: 1, roll: 4, slot: 0, edgeBps: 100,
    } })
    api.savedWagerIds.mockResolvedValue({ storageKey: 'saved-ids', ids })
    api.readWagerPage
      .mockResolvedValueOnce([row(ids[0], 404), { orderTxid: ids[1] }, { orderTxid: ids[2], result: 'refunded' }])
      .mockResolvedValueOnce([row(ids[1], 403)]).mockResolvedValueOnce([row(ids[3], 401)])
    const table = await mount(BeaconTableView)
    expect(api.savedWagerIds).not.toHaveBeenCalled()
    await table.submit('Your wagers')
    await vi.waitFor(() => expect(table.text()).toContain('Some wagers couldn’t be verified'))
    expect(api.readWagerPage).toHaveBeenCalledExactlyOnceWith(wallet, ids.slice(0, 3))
    expect(table.text()).toContain('Stake returned')
    expect(table.view.querySelector('.casino-receipts details[open]')?.textContent).toContain(ids[0])
    await table.submit('Retry')
    await vi.waitFor(() => expect(table.text()).toContain('Round 403'))
    expect(api.readWagerPage).toHaveBeenLastCalledWith(wallet, [ids[1]])
    await table.submit('Show older wagers')
    await vi.waitFor(() => expect(table.text()).toContain('Round 401'))
    expect(api.readWagerPage).toHaveBeenLastCalledWith(wallet, [ids[3]])
    await table.submit('All plays')
    expect(table.text()).not.toContain('Round 404')
    expect(api.playTable).not.toHaveBeenCalled()
    expect(api.resumeTable).not.toHaveBeenCalled()
  })

  it('drops a late personal page after switching wallets and leaves practice available during a read', async () => {
    const page = Promise.withResolvers<unknown>()
    const id = 'a'.repeat(64)
    api.savedWagerIds.mockResolvedValue({ ids: [id], storageKey: 'history' })
    api.readWagerPage.mockReturnValue(page.promise)
    const table = await mount(BeaconTableView)
    await table.submit('Your wagers')
    await vi.waitFor(() => expect(table.text()).toContain('Checking indexed receipts'))
    await table.submit('Dice')
    await table.submit('Roll dice')
    expect(table.view.querySelector('.casino-result')?.textContent).toContain('Rolled')
    table.store.state.wallet.publicKey = 'another-owner'
    page.resolve([{ orderTxid: id, result: 'refunded' }])
    await nextTick()
    expect(table.text()).not.toContain('Stake returned')
    expect(table.button('All plays')?.getAttribute('aria-pressed')).toBe('true')
  })

  it('checks a public draw against the actual indexed settlement when connected', async () => {
    const receipt = verifiedDraw
    vi.stubGlobal('Worker', class {
      onmessage!: (event: { data: CheckedPlays }) => void
      postMessage({ revision, edgeBps, rows }: ReceiptCheck) {
        const accepted = rows.filter(row => verifyTableReceipt(row, edgeBps))
        this.onmessage({ data: { revision, accepted, done: true } })
      }
      terminate() {}
    })
    api.readTable.mockResolvedValue({ ...ready, recent: [
      { ...receipt, payoutSats: 9999 }, { ...receipt, edgeBps: 0 }, receipt,
    ] })
    api.indexedTableReceipt.mockResolvedValueOnce(receipt).mockResolvedValueOnce({ ...receipt, txid: 'a'.repeat(64) })
    const table = await mount(BeaconTableView)
    await table.submit('Verify settlement')
    await vi.waitFor(() => expect(table.text()).toContain('Verified the signature, ticket, draw and settlement outputs.'))
    expect(table.view.querySelectorAll('.casino-receipts details')).toHaveLength(1)
    expect(table.text()).not.toContain('9,999 sats')
    expect(api.indexedTableReceipt).toHaveBeenCalledWith(wallet, receipt.orderTxid, expect.any(Function), expect.any(Function))
    await table.submit('Verify settlement')
    await vi.waitFor(() => expect(table.text()).toContain('does not match an indexed settlement'))
  })

  it('keeps an indexed receipt through a missing, failed, conflicting and then matching guest refresh', async () => {
    api.readTable.mockRejectedValue(new Error('The beacon table is offline.'))
    const receipt = verifiedDraw
    const reply = () => Response.json({ status: 'settled', receipt, receiptVault: offlineReceiptVault })
    const pending = Promise.withResolvers<Response>()
    const read = vi.fn().mockResolvedValueOnce(reply()).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ status: 'settled', receipt: { ...receipt, txid: 'f'.repeat(64) } }))
      .mockResolvedValueOnce(reply())
    vi.stubGlobal('fetch', read)
    settlementCheck.mockReturnValue(vi.fn())
    const table = await mount(BeaconTableView, false, '/#receipt/' + receipt.orderTxid)
    const verified = 'Verified the signature, ticket, draw and settlement outputs.'
    await table.submit('Verify settlement')
    settlementCheck.mock.calls[0][2]({ orderTxid: receipt.orderTxid, settlementTxid: receipt.txid })
    await table.submit('Find receipt')
    expect(table.text()).toContain(verified)
    pending.resolve(Response.json({ status: 'pending' }))
    for (const reason of ['No newer settlement report', 'Receipt lookup is unavailable', 'conflicts with the earlier receipt']) {
      await vi.waitFor(() => expect(table.text()).toContain(reason))
      expect(table.text()).toContain(verified)
      expect(table.text()).toContain(receipt.txid)
      expect(table.text()).not.toContain('f'.repeat(64))
      await table.submit('Find receipt')
    }
    await vi.waitFor(() => expect(table.button('Find receipt')?.disabled).toBe(false))
    expect(table.text()).toContain(verified)
    expect(table.text()).not.toContain('conflicts with the earlier receipt')
    expect(settlementCheck).toHaveBeenCalledOnce()
    expect(read).toHaveBeenCalledTimes(5)
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('lets a guest switch IDs before a stuck lookup returns and discards the old response', async () => {
    const held = Promise.withResolvers<Response>()
    const fetch = vi.fn().mockReturnValueOnce(held.promise).mockResolvedValueOnce(Response.json({ status: 'refunded' }))
    vi.stubGlobal('fetch', fetch)
    const table = await mount(BeaconTableView, false, '/#receipt/' + verifiedDraw.orderTxid)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    expect(table.view.querySelector<HTMLInputElement>('#wager-lookup')?.disabled).toBe(false)
    table.amount('wager-lookup', 'a'.repeat(64))
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
    await table.submit('Find receipt')
    await vi.waitFor(() => expect(table.text()).toContain('A stake refund was reported'))
    held.resolve(Response.json({ status: 'settled', receipt: verifiedDraw }))
    await held.promise
    await nextTick()
    expect(table.text()).toContain('A stake refund was reported')
    expect(table.text()).not.toContain(verifiedDraw.txid)
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('lets a guest verify the exact saved receipt while the table is unavailable', async () => {
    api.readTable.mockRejectedValue(new Error('The beacon table is offline.'))
    const receipt = verifiedDraw
    const fetch = vi.fn(async () => Response.json({ status: 'settled', receipt, receiptVault: offlineReceiptVault }))
    vi.stubGlobal('fetch', fetch)
    settlementCheck.mockReturnValue(vi.fn())
    const table = await mount(BeaconTableView, false, '/#receipt/' + receipt.orderTxid)
    await vi.waitFor(() => expect(table.text()).toContain('Draw verified. Open the receipt to check settlement.'))
    expect(table.text()).toContain('Live table unavailable')
    expect(table.view.querySelector('.casino-receipt-payout small')?.textContent).toBe('Draw payout')
    expect(table.text()).not.toContain('Verified the signature, ticket, draw and settlement outputs.')
    await table.submit('Verify settlement')
    expect(settlementCheck).toHaveBeenCalledExactlyOnceWith(offlineReceiptVault, receipt, expect.any(Function))
    const done = settlementCheck.mock.calls[0][2]
    done({ orderTxid: receipt.orderTxid, settlementTxid: receipt.txid })
    await nextTick()
    expect(table.text()).toContain('Verified the signature, ticket, draw and settlement outputs.')
    expect(table.view.querySelector('.casino-receipt-payout small')?.textContent).toBe('Payout')
    await table.router.push('/#receipt/' + 'a'.repeat(64))
    await vi.waitFor(() => expect(table.text()).not.toContain('Verified the signature, ticket, draw and settlement outputs.'))
    done({ orderTxid: receipt.orderTxid, settlementTxid: receipt.txid })
    await nextTick()
    expect(table.text()).not.toContain('Verified the signature, ticket, draw and settlement outputs.')
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it.each([{ bootstrapTxid: 'd'.repeat(64) }, { operatorUrl: 'https://other.invalid' }, { minHouseEdgeBps: 0 }])(
    'keeps the draw when an offline receipt supplies incompatible vault metadata %j', async patch => {
      api.readTable.mockRejectedValue(new Error('The beacon table is offline.'))
      const receipt = verifiedDraw
      vi.stubGlobal('fetch', async () => Response.json({ status: 'settled', receipt, receiptVault: { ...offlineReceiptVault, ...patch } }))
      const table = await mount(BeaconTableView, false, '/#receipt/' + receipt.orderTxid)
      await vi.waitFor(() => expect(table.text()).toContain('Draw verified. Open the receipt to check settlement.'))
      await table.submit('Verify settlement')
      expect(settlementCheck).not.toHaveBeenCalled()
      expect(table.text()).toContain('Settlement verification is unavailable.')
    },
  )

  it('resumes a pending wager and keeps new purchases disabled until the order clears', async () => {
    api.readTable.mockResolvedValue({ ...ready, pending: 'waiting-order' })
    api.resumeTable.mockResolvedValue(undefined)
    const table = await mount(BeaconTableView)
    await vi.waitFor(() => expect(table.text()).toContain('Wager in progress'))
    await table.submit('Resume pending wager')
    expect(api.resumeTable).toHaveBeenCalledExactlyOnceWith(wallet, expect.any(Function), 'waiting-order')
    await vi.waitFor(() => expect(table.text()).toContain('Stake returned to your wallet.'))
  })

  it('keeps a saved deposit checkable while the wallet scan is still in progress', async () => {
    const stale = Promise.withResolvers<TableStatus>()
    const preview: TableStatus = { ...ready, available: false, liquidityPending: true,
      liquidityOrder: queuedTransfer(), missingSnapshot: 'recovering', admissionPause: 'recovery-only' }
    api.readTable.mockImplementationOnce((_wallet, publish) => { publish(preview); return stale.promise })
    const pool = await mount(BeaconPoolView)
    await vi.waitFor(() => expect(pool.text()).toContain('Deposit queued'))
    expect(pool.button('Check transfer')?.disabled).toBe(false)
    expect(pool.view.querySelector('form.casino-form')).toBeNull()
    expect(api.depositTable).not.toHaveBeenCalled()
    stale.resolve({ ...preview, missingSnapshot: 'offline' })
    await nextTick()
  })

  it('shows indexed admission on the saved wager without revealing an outcome', async () => {
    const admission = { orderTxid: 'a'.repeat(64), round: 34_757_129, slot: 0, code: 1, stakeSats: 500 }
    api.readTable.mockResolvedValue({ ...ready, pending: admission.orderTxid })
    api.checkSavedWager.mockImplementationOnce(async (_wallet, _publish, report) => {
      report(admission)
      return 'pending'
    })
    const visible = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    try {
      const table = await mount(BeaconTableView)
      const status = () => table.view.querySelector('.saved-wager [role="status"]')?.textContent
      await vi.waitFor(() => expect(status()).toContain('Coinflip · Pick Tails · 500 sats · Round 34,757,129'))
      expect(status()).toContain('Awaiting settlement')
      expect(table.view.querySelector('.arcade-stage')?.classList.contains('is-drawing')).toBe(false)
      expect(table.button('Resume pending wager')?.disabled).toBe(false)
      expect(table.button('View result')).toBeUndefined()
      api.indexedTableReceipt.mockImplementationOnce(async (_wallet, _order, onAdmission, observe) => {
        observe({ ...admission, settlementTxid: null, settledAt: null, headTxid: 'b'.repeat(64), orderedAt: 1797074742, admittedAt: 1797074746 })
        onAdmission(admission)
      })
      await table.submit('Check draw proof')
      await vi.waitFor(() => expect(table.view.querySelectorAll('.wager-timeline time')).toHaveLength(3))
      expect(table.view.querySelector<HTMLDetailsElement>('.casino-lookup')?.open).toBe(true)
      expect(api.playTable).not.toHaveBeenCalled()
      expect(api.resumeTable).not.toHaveBeenCalled()
      table.amount('wager-lookup', 'b'.repeat(64))
      await nextTick()
      expect(table.view.querySelector('.wager-timeline')).toBeNull()
    } finally { visible.mockRestore() }
  })

  it('upgrades an open receipt to indexed verification when the saved wallet connects', async () => {
    const id = 'a'.repeat(64)
    const fetch = vi.fn().mockResolvedValue(Response.json({ status: 'pending' }))
    vi.stubGlobal('fetch', fetch)
    connected.wallet.mockReturnValue(null)
    const table = await mount(BeaconTableView, true, '/#receipt/' + id)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    table.store.state.ark.status = 'connecting'
    await nextTick()
    connected.wallet.mockReturnValue(wallet)
    api.indexedTableReceipt.mockResolvedValueOnce('refunded')
    table.store.state.ark.status = 'connected'
    await vi.waitFor(() => expect(table.text()).toContain('A stake refund was reported'))
    expect(api.indexedTableReceipt).toHaveBeenCalledWith(wallet, id, expect.any(Function), expect.any(Function))
    table.store.state.wallet.publicKey = 'another-owner'
    await nextTick()
    expect(table.view.querySelector<HTMLInputElement>('#wager-lookup')?.value).toBe('')
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('opens a public receipt link without submitting or resuming a wager', async () => {
    const admission = { orderTxid: 'a'.repeat(64), round: 34_757_129, slot: 0, code: 1, stakeSats: 500 }
    const timeline = { headTxid: 'b'.repeat(64), orderedAt: 1797074742, admittedAt: 1797074746 }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ status: 'pending', admission, timeline })))
    const table = await mount(BeaconTableView, false, '/#receipt/' + admission.orderTxid)
    await vi.waitFor(() => expect(table.view.querySelectorAll('.wager-timeline time')).toHaveLength(3))
    expect(table.view.querySelector<HTMLDetailsElement>('.casino-lookup')?.open).toBe(true)
    expect(table.button('Copy receipt link')).toBeDefined()
    expect(api.playTable).not.toHaveBeenCalled()
    expect(api.resumeTable).not.toHaveBeenCalled()
  })

  it('distinguishes reported pending admission from a settled receipt in guest lookup', async () => {
    const admission = { orderTxid: 'a'.repeat(64), round: 34_757_129, slot: 0, code: 1, stakeSats: 500 }
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ status: 'pending', admission }))
      .mockResolvedValueOnce(Response.json({ status: 'pending' })))
    const table = await mount(BeaconTableView, false)
    table.view.querySelector<HTMLDetailsElement>('.casino-lookup')!.open = true
    table.amount('wager-lookup', admission.orderTxid.toUpperCase())
    await table.submit('Find receipt')
    const status = () => table.view.querySelector('.casino-lookup [role="status"]')?.textContent
    await vi.waitFor(() => expect(status()).toBe(
      'Awaiting settlement · Coinflip · Pick Tails · 500 sats · Round 34,757,129 (reported by the pool)',
    ))
    expect(table.view.querySelector('.casino-receipts details')).toBeNull()
    await table.submit('Find receipt')
    await vi.waitFor(() => expect(status()).toBe('No settled receipt is indexed for this ID yet.'))
  })

  it('rechecks once when the head moves during receipt lookup and retries only the admitted proof', async () => {
    const admission = { orderTxid: 'a'.repeat(64), round: 34_757_129, slot: 0, code: 1, stakeSats: 500 }
    const old = 'b'.repeat(64)
    const current = 'c'.repeat(64)
    const timeline = { headTxid: old, orderedAt: 1797074742, admittedAt: 1797074746 }
    const first = Promise.withResolvers<Response>()
    const pending = () => Response.json({ status: 'pending', admission, timeline })
    const fetch = vi.fn().mockReturnValueOnce(first.promise).mockImplementation(async () => pending())
    vi.stubGlobal('fetch', fetch)
    api.readTable.mockResolvedValue({ ...ready, poolHead: old,
      draw: { round: admission.round, delayed: true, issue: 'unsupported-proof', issueAt: 1797074760 } })
    requestProof.mockImplementationOnce((_round, done) => { done(); return vi.fn() })
    const visible = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'))
    try {
      const table = await mount(BeaconTableView, false, '/#receipt/' + admission.orderTxid)
      const panel = table.view.querySelector<HTMLDetailsElement>('.casino-lookup')!
      panel.dispatchEvent(new Event('toggle'))
      await vi.advanceTimersByTimeAsync(0)
      expect(fetch).toHaveBeenCalledTimes(1)
      api.readTable.mockResolvedValue({ ...ready, poolHead: current,
        draw: { round: admission.round, delayed: true, issue: 'unsupported-proof', issueAt: 1797074770 } })
      await vi.advanceTimersByTimeAsync(6_000)
      first.resolve(pending())
      await vi.advanceTimersByTimeAsync(0)
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(table.text()).toContain('The pool has moved since this receipt was checked.')
      expect(table.text()).not.toContain('Last failed attempt')
      expect(table.view.querySelector('.wager-timeline a')).toBeNull()
      table.button('Retry proof')!.click()
      await vi.advanceTimersByTimeAsync(0)
      expect(requestProof.mock.calls.map(([round]) => round)).toEqual([admission.round, admission.round])
      expect(table.view.querySelector('.wager-timeline a')?.getAttribute('href')).toContain('/public/34757129')
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(api.playTable).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      visible.mockRestore()
    }
  })

  it('keeps the verified draw and retry schedule across delayed responses and new pool heads', async () => {
    const { orderTxid, round, slot, stakeSats, code } = verifiedDraw
    const old = 'b'.repeat(64), current = 'c'.repeat(64)
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({
      status: 'pending', admission: { orderTxid, round, slot, stakeSats, code },
      timeline: { headTxid: old, orderedAt: 1797000000, admittedAt: 1797000003 },
    })).mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(Response.json({ status: 'pending' }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ status: 'settled', receipt: { ...verifiedDraw, payoutSats: 5 } }))
      .mockResolvedValueOnce(Response.json({ status: 'settled', receipt: verifiedDraw }))
    vi.stubGlobal('fetch', fetch)
    api.readTable.mockResolvedValue({ ...ready, poolHead: old, draw: { round, delayed: true } })
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-13T12:00:00Z'))
    try {
      const table = await mount(BeaconTableView, false, '/#receipt/' + orderTxid)
      table.view.querySelector('.casino-lookup')!.dispatchEvent(new Event('toggle'))
      await vi.advanceTimersByTimeAsync(0)
      expect(table.text()).toContain('Quicknet proof verified')
      api.readTable.mockResolvedValue({ ...ready, poolHead: current })
      await vi.advanceTimersByTimeAsync(6000)
      expect(table.text()).toContain('Receipt lookup is unavailable. Showing the last verified draw.')
      expect(table.text()).toContain('Quicknet proof verified')
      expect(table.text()).not.toContain('Check wager with Arkade')
      expect(fetch).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(500)
      expect(table.text()).toContain('The latest report has no wager details.')
      expect(table.text()).toContain('Quicknet proof verified')
      expect(table.text()).not.toContain('Draw verified. Open the receipt')
      api.readTable.mockResolvedValue({ ...ready, poolHead: 'd'.repeat(64) })
      await vi.advanceTimersByTimeAsync(1500)
      expect(fetch).toHaveBeenCalledTimes(4)
      await vi.advanceTimersByTimeAsync(4000)
      expect(fetch).toHaveBeenCalledTimes(5)
      expect(table.text()).toContain('The receipt could not be verified. Showing the last verified draw.')
      expect(table.view.querySelector('.casino-receipts details')).toBeNull()
      expect(table.text()).toContain('Quicknet proof verified')
      await vi.advanceTimersByTimeAsync(9999)
      expect(fetch).toHaveBeenCalledTimes(5)
      await vi.advanceTimersByTimeAsync(1)
      expect(table.text()).toContain('Draw verified. Open the receipt to check settlement.')
      expect(table.view.querySelector('.wager-timeline')).toBeNull()
      expect(fetch).toHaveBeenCalledTimes(6)
      for (const [url, options] of fetch.mock.calls) {
        expect(url).toBe('/api/beacon/receipts/' + orderTxid)
        expect(options.method).toBeUndefined()
        expect(options.signal).toBeInstanceOf(AbortSignal)
      }
      expect(api.playTable).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      visibility.mockRestore()
    }
  })

  it.each(['recovers', 'stays unavailable'])('bounds retries when the initial guest receipt lookup %s', async outcome => {
    const admission = { orderTxid: 'a'.repeat(64), round: 34_757_129, slot: 0, code: 1, stakeSats: 500 }
    const request = vi.fn().mockImplementation(async () => new Response(null, { status: 503 }))
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    vi.stubGlobal('fetch', request)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-13T12:00:00Z'))
    try {
      const table = await mount(BeaconTableView, false, '/#receipt/' + admission.orderTxid)
      await vi.advanceTimersByTimeAsync(0)
      expect(request).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(request).toHaveBeenCalledTimes(4)
      expect(table.text()).toContain('Receipt lookup is unavailable.')
      if (outcome === 'recovers') request.mockResolvedValueOnce(Response.json({
        status: 'pending', admission, timeline: { headTxid: 'b'.repeat(64), orderedAt: 1797074742, admittedAt: 1797074746 },
      }))
      await vi.advanceTimersByTimeAsync(61_000)
      expect(request).toHaveBeenCalledTimes(5)
      expect(table.text()).toContain(outcome === 'recovers' ? 'Quicknet proof verified' : 'Receipt lookup is unavailable.')
      expect(table.button('Find receipt')?.disabled).toBe(false)
      expect(api.playTable).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      visibility.mockRestore()
    }
  })

  it.each(['close', 'route', 'input', 'wallet change', 'hide', 'unmount', 'conflict'])('does not continue a stale receipt retry after %s', async transition => {
    const orderTxid = 'a'.repeat(64)
    const admission = { orderTxid, round: 34_757_129, slot: 0, code: 1, stakeSats: 500 }
    const timeline = { headTxid: 'b'.repeat(64), orderedAt: 1797074742, admittedAt: 1797074746 }
    const refresh = Promise.withResolvers<Response>()
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ status: 'pending', admission, timeline }))
      .mockResolvedValueOnce(new Response(null, { status: 503 })).mockReturnValueOnce(refresh.promise)
    vi.stubGlobal('fetch', fetch)
    api.readTable.mockResolvedValue({ ...ready, poolHead: timeline.headTxid, draw: { round: admission.round, delayed: true } })
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-13T12:00:00Z'))
    try {
      const table = await mount(BeaconTableView, false, '/#receipt/' + orderTxid)
      const panel = table.view.querySelector<HTMLDetailsElement>('.casino-lookup')!
      panel.dispatchEvent(new Event('toggle'))
      await vi.advanceTimersByTimeAsync(0)
      expect(table.text()).toContain('Quicknet proof verified')
      api.readTable.mockResolvedValue({ ...ready, poolHead: 'c'.repeat(64) })
      await vi.advanceTimersByTimeAsync(6500)
      expect(fetch).toHaveBeenCalledTimes(3)
      const signal = fetch.mock.calls[2][1].signal as AbortSignal
      if (transition === 'close') {
        panel.open = false
        panel.dispatchEvent(new Event('toggle'))
      } else if (transition === 'route') await table.router.push('/pool')
      else if (transition === 'input') table.amount('wager-lookup', 'd'.repeat(64))
      else if (transition === 'wallet change') table.store.state.wallet.publicKey = 'another-owner'
      else if (transition === 'hide') {
        visibility.mockReturnValue(true)
        document.dispatchEvent(new Event('visibilitychange'))
      } else if (transition === 'unmount') table.unmount()
      await vi.advanceTimersByTimeAsync(0)
      expect(signal.aborted).toBe(transition !== 'conflict')
      refresh.resolve(Response.json({ status: 'pending', admission: { ...admission, stakeSats: 700 }, timeline }))
      await vi.advanceTimersByTimeAsync(20_000)
      if (transition === 'conflict') {
        expect(table.text()).toContain('The pool reported conflicting wager details.')
        expect(table.view.querySelector('.wager-timeline')).toBeNull()
      } else expect(table.text()).not.toContain('The pool reported conflicting wager details.')
      expect(fetch).toHaveBeenCalledTimes(3)
      if (transition !== 'hide') {
        visibility.mockReturnValue(true)
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(0)
        visibility.mockReturnValue(false)
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(20_000)
        expect(fetch).toHaveBeenCalledTimes(3)
      }
      expect(api.playTable).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      visibility.mockRestore()
    }
  })

  it.each(['retry paused on the same head', 'vault renewed while hidden'])('rechecks the same guest receipt on return when %s', async scenario => {
    const orderTxid = 'a'.repeat(64)
    const admission = { orderTxid, round: 34_757_129, slot: 0, code: 1, stakeSats: 500 }
    const timeline = { headTxid: 'b'.repeat(64), orderedAt: 1797074742, admittedAt: 1797074746 }
    const renewed = 'c'.repeat(64)
    const headUpdate = Promise.withResolvers<TableStatus>()
    const refresh = Promise.withResolvers<Response>()
    const retryPaused = scenario === 'retry paused on the same head'
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ status: 'pending', admission, timeline }))
    if (retryPaused) fetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
    fetch.mockReturnValueOnce(refresh.promise)
    vi.stubGlobal('fetch', fetch)
    const draw = { round: admission.round, delayed: true, issue: 'unsupported-proof' as const }
    api.readTable.mockResolvedValue({ ...ready, poolHead: timeline.headTxid, draw })
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-13T12:00:00Z'))
    try {
      const table = await mount(BeaconTableView, false, '/#receipt/' + orderTxid)
      await vi.advanceTimersByTimeAsync(0)
      expect(table.text()).toContain('Quicknet proof verified')
      if (retryPaused) {
        await table.submit('Find receipt')
        await vi.advanceTimersByTimeAsync(0)
        expect(table.text()).toContain('Showing the last verified draw')
      } else {
        api.readTable.mockReturnValueOnce(headUpdate.promise)
        await vi.advanceTimersByTimeAsync(6000)
      }

      visibility.mockReturnValue(true)
      document.dispatchEvent(new Event('visibilitychange'))
      if (!retryPaused) {
        const fresh = { ...ready, poolHead: renewed, draw }
        api.readTable.mockResolvedValue(fresh)
        headUpdate.resolve(fresh)
      }
      const priorReads = retryPaused ? 2 : 1
      await vi.advanceTimersByTimeAsync(20_000)
      expect(fetch).toHaveBeenCalledTimes(priorReads)

      visibility.mockReturnValue(false)
      document.dispatchEvent(new Event('visibilitychange'))
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
      expect(fetch).toHaveBeenCalledTimes(priorReads + 1)
      expect(fetch.mock.calls.at(-1)?.[0]).toBe('/api/beacon/receipts/' + orderTxid)
      expect(table.text()).toContain('Quicknet proof verified')
      refresh.resolve(Response.json({ status: 'pending', admission, timeline: {
        ...timeline, headTxid: retryPaused ? timeline.headTxid : renewed,
      } }))
      await vi.advanceTimersByTimeAsync(6000)
      expect(table.text()).toContain('Awaiting settlement')
      expect(table.text()).toContain('Quicknet proof verified')
      expect(table.text()).not.toContain('The pool has moved')
      expect(fetch).toHaveBeenCalledTimes(priorReads + 1)
      expect(api.playTable).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      visibility.mockRestore()
    }
  })

  it('shows a verified saved ticket without interrupting practice or accepting a stale table response', async () => {
    const held = Promise.withResolvers<TableStatus>()
    const readyToReveal = Promise.withResolvers<void>()
    const original = { round: 45, stakeSats: 1500, payoutSats: 11880, code: 15, roll: 7, txid: 'settlement',
      orderTxid: 'order', signature: 'signature', randomness: 'randomness', slot: 1, ticketHex: 'ticket', edgeBps: 100 }
    api.readTable.mockReturnValueOnce(held.promise)
    api.checkSavedWager.mockImplementationOnce(async (_wallet, publish) => {
      await readyToReveal.promise
      return publish({ orderTxid: original.orderTxid, receipt: original }) ? 'done' : 'pending'
    })
    const visible = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    try {
      const table = await mount(BeaconTableView)
      await table.submit('Dice')
      await table.submit('Roll dice')
      const practiceResult = table.view.querySelector('.casino-result')?.textContent
      expect(table.button('View result')).toBeUndefined()
      readyToReveal.resolve()
      await vi.waitFor(() => expect(table.button('View result')).toBeDefined())
      held.resolve({ ...arcade, pending: 'order' })
      await nextTick()
      expect(table.view.querySelector('.casino-result')?.textContent).toBe(practiceResult)
      await table.submit('View result')
      expect(table.view.querySelector('.casino-result')?.textContent).toContain('Pocket 8')
      expect(table.button('Resume pending wager')).toBeUndefined()
      expect(api.playTable).not.toHaveBeenCalled()
      expect(api.resumeTable).not.toHaveBeenCalled()
    } finally { visible.mockRestore() }
  })

  it('leaves a saved ticket untouched while hidden or after navigation away', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    const check = Promise.withResolvers<string>()
    api.checkSavedWager.mockReturnValue(check.promise)
    try {
      await mount(BeaconTableView)
      expect(api.checkSavedWager).not.toHaveBeenCalled()
      hidden.mockReturnValue(false)
      document.dispatchEvent(new Event('visibilitychange'))
      document.dispatchEvent(new Event('visibilitychange'))
      expect(api.checkSavedWager).toHaveBeenCalledOnce()
      const publish = api.checkSavedWager.mock.calls[0][1]
      cleanups.pop()!()
      expect(publish({ orderTxid: 'saved' })).toBe(false)
      check.resolve('pending')
    } finally { hidden.mockRestore() }
  })

  it('follows one live wager through practice without changing either result or signing twice', async () => {
    const draw = Promise.withResolvers<unknown>()
    api.readTable.mockResolvedValue({ ...arcade, busy: true })
    api.playTable.mockImplementation((_wallet, _stake, _code, report) => {
      report('Confirming ticket…')
      return draw.promise
    })
    const table = await mount(BeaconTableView)
    await table.submit('Live')
    await table.submit('Wheel')
    await table.submit('8')
    table.amount('beacon-wager', '1500')
    await table.submit('Queue for next batch')
    const primary = table.view.querySelector<HTMLButtonElement>('.casino-primary')!
    expect(primary.disabled).toBe(true)
    primary.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    expect(table.view.querySelector('.casino-result')?.textContent).toContain('Confirming ticket')
    await table.submit('Practice')
    await table.submit('Dice')
    await table.submit('Roll dice')
    expect(table.view.querySelector('.live-ticket')?.textContent).toContain('Live Wheel · 1,500 sats')
    await table.submit('View live')
    expect(table.button('8')?.getAttribute('aria-pressed')).toBe('true')
    expect(primary.disabled).toBe(true)
    await table.submit('Slots')
    expect(table.button('Practice')?.getAttribute('aria-pressed')).toBe('true')
    table.amount('beacon-wager', '5')
    await table.submit('Spin reels')
    const result = table.view.querySelector('.casino-result')?.textContent
    expect(result).toMatch(/Three of a kind|No match/)
    draw.resolve({ round: 45, stakeSats: 1500, payoutSats: 11880, code: 15, roll: 7, txid: 'settlement',
      orderTxid: 'order', signature: 'signature', randomness: 'randomness', slot: 1, ticketHex: 'ticket', edgeBps: 100 })
    await vi.waitFor(() => expect(table.view.querySelector('.live-ticket')?.textContent).toContain('You won 10,380 sats'))
    expect(table.view.querySelector('.casino-result')?.textContent).toBe(result)
    expect(table.view.querySelector<HTMLInputElement>('#beacon-wager')!.value).toBe('5')
    await table.submit('View result')
    expect(table.view.querySelector('.live-ticket')).toBeNull()
    expect(table.view.querySelector('.casino-result')?.textContent).toContain('Pocket 8')
    expect(table.view.querySelector<HTMLInputElement>('#beacon-wager')!.value).toBe('1500')
    expect(table.button('Live')?.getAttribute('aria-pressed')).toBe('true')
    expect(api.playTable).toHaveBeenCalledExactlyOnceWith(wallet, 1500, 15, expect.any(Function))
  })

  it('preserves interrupted live recovery and errors while practicing another game', async () => {
    const draw = Promise.withResolvers<unknown>()
    api.readTable.mockResolvedValueOnce(arcade).mockResolvedValue({ ...arcade, pending: 'saved' })
    api.playTable.mockReturnValue(draw.promise)
    const table = await mount(BeaconTableView)
    await table.submit('Live')
    await table.submit('Spin reels · 500 sats')
    await table.submit('Dice')
    draw.reject(new Error('Your order is saved.'))
    await vi.waitFor(() => expect(table.text()).toContain('Check live wager'))
    await table.submit('Roll dice')
    await table.submit('View live')
    expect(table.text()).toContain('Your order is saved.')
    expect(table.button('Wager in progress')?.disabled).toBe(true)
    await table.submit('Resume pending wager')
    await vi.waitFor(() => expect(table.text()).toContain('Stake returned to your wallet.'))
    expect(api.playTable).toHaveBeenCalledOnce()
    expect(api.resumeTable).toHaveBeenCalledOnce()
  })

  it('lets players queue while a batch settles and keeps liquidity transfers paused', async () => {
    api.readTable.mockResolvedValue({ ...ready, busy: true })
    api.playTable.mockResolvedValue(undefined)
    const table = await mount(BeaconTableView)
    await table.submit('Live')
    await table.submit('Queue for next batch')
    expect(api.playTable).toHaveBeenCalledExactlyOnceWith(wallet, 500, 2, expect.any(Function))
    const pool = await mount(BeaconPoolView)
    await vi.waitFor(() => expect(pool.text()).toContain('Settling a batch…'))
    expect(pool.view.querySelector<HTMLButtonElement>('.casino-primary')?.disabled).toBe(true)
  })

  it('keeps the previous indexed vault separate when the current server has no pool', async () => {
    api.readTable.mockResolvedValue({
      ...ready, savedVault: 'unconfigured', admissionPause: 'recovery-only', settlementDelayed: true, busy: true,
      draw: { round: 34757129, delayed: true },
      renewal: { txid: 'f'.repeat(64), funded: true, schedule: { kind: 'unknown' } },
    })
    const pool = await mount(BeaconPoolView)
    await vi.waitFor(() => expect(pool.text()).toContain('Waiting for pool funding'))
    expect(pool.text()).not.toContain('500,000')
    expect(pool.text()).not.toContain('Settlement delayed')
    expect(pool.view.querySelector('#pool-amount')).toBeNull()
    await pool.submit('View saved vault')
    expect(pool.text()).toContain('Saved vault equity')
    expect(pool.text()).toContain('500,000')
    expect(pool.text()).toContain('Executor watch unconfirmed')
    expect(pool.text()).not.toContain('Schedule reported by the pool')
    expect(pool.text()).not.toContain('Stake ceiling')
    expect(pool.text()).toContain('Saved draw')
    expect(pool.button('Deposit')?.disabled).toBe(true)
    await pool.submit('← Back to current pool')
    expect(pool.text()).toContain('Waiting for pool funding')
    expect(pool.text()).not.toContain('500,000')
    const table = await mount(BeaconTableView)
    await vi.waitFor(() => expect(table.text()).toContain('Waiting for pool funding'))
    expect(table.text()).toContain('saved vault on Arkade')
    expect(table.text()).not.toContain('All six games in this pool')
    expect(table.button('Live')?.disabled).toBe(true)
  })

  it('keeps a saved transfer accessible during fresh setup', async () => {
    api.readTable.mockResolvedValue({
      ...ready, savedVault: 'unconfigured', admissionPause: 'recovery-only', liquidityPending: true,
      liquidityOrder: queuedTransfer('deposit', -5),
    })
    const pool = await mount(BeaconPoolView)
    await vi.waitFor(() => expect(pool.text()).toContain('Waiting for pool funding'))
    expect(pool.button('Recover expired transfer')?.disabled).toBe(false)
    expect(pool.view.querySelector('#pool-amount')).toBeNull()
  })

  it('shows waiting for funding without fake metrics and opens on the next poll', async () => {
    api.readTable.mockResolvedValue({ ...ready, available: false, shareAssetId: '', missingSnapshot: 'unconfigured',
      navSats: 0, supply: 0n, edgeBps: 0, maxStakeSats: 0, shareLots: [] })
    vi.useFakeTimers()
    try {
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
      const pool = await mount(BeaconPoolView)
      await vi.advanceTimersByTimeAsync(0)
      expect(pool.text()).toContain('Waiting for pool funding')
      expect(pool.text()).not.toContain('Pool equity')
      expect(pool.view.querySelector('#pool-amount')).toBeNull()
      expect(pool.view.querySelector('a[href="/"]')?.textContent).toBe('Play practice games')

      api.readTable.mockResolvedValue({ ...ready, shareLots: [] })
      await vi.advanceTimersByTimeAsync(6000)
      expect(pool.text()).toContain('Pool active')
      expect(pool.text()).toContain('500,000')
      expect(pool.text()).toContain('0 shares')
      expect(pool.view.querySelector('#pool-amount')).not.toBeNull()
    } finally {
      vi.restoreAllMocks()
      vi.useRealTimers()
    }
  })

  it('offers retry for a connection failure without displaying a funding problem', async () => {
    api.readTable.mockRejectedValueOnce(new Error('The beacon table is offline.'))
    const pool = await mount(BeaconPoolView)
    await vi.waitFor(() => expect(pool.text()).toContain('Couldn’t reach the pool'))
    expect(pool.text()).not.toContain('Waiting for pool funding')
    await pool.submit('Retry')
    await vi.waitFor(() => expect(pool.text()).toContain('Pool active'))
  })

  it.each([false, true])('keeps new wagers closed and offers a checked alternate during indexing (wallet %s)', async initialized => {
    const market = { ...guestPool('primary'), available: false, missingSnapshot: 'indexing', maxStakeSats: 0 }
    api.readTable.mockResolvedValue(market)
    const west = guestPool('west')
    const table = await mount(BeaconTableView, initialized, '/?game=coin', { west })
    const link = () => table.view.querySelector('a[href^="/lanes/"]')
    await vi.waitFor(() => expect(link()?.getAttribute('href')).toBe('/lanes/west/?game=coin'))
    expect(table.button('Live')?.disabled).toBe(true)
    expect(table.router.currentRoute.value.fullPath).toBe('/?game=coin')
    expect(api.playTable).not.toHaveBeenCalled()
    expect(retirementCheck).not.toHaveBeenCalled()
    api.readTable.mockResolvedValue({ ...market, liquidityPending: true })
    await table.submit('Retry')
    await vi.waitFor(() => expect(link()).toBeNull())
  })

  it('lets a connected wallet review another pool after recovery and never redirects a saved wager', async () => {
    const current = { ...guestPool('primary'), admissionPause: 'recovery-only' }
    api.readTable.mockResolvedValue(current)
    const pools = { west: guestPool('west') }
    const pool = await mount(BeaconPoolView, true, '/pool', pools)
    await vi.waitFor(() => expect(pool.view.querySelector('a[href="/lanes/west/pool"]')).not.toBeNull())
    expect(pool.view.querySelector('#pool-amount')).not.toBeNull()
    const table = await mount(BeaconTableView, true, '/?game=coin', pools)
    await vi.waitFor(() => expect(table.view.querySelector('a[href="/lanes/west/?game=coin"]')).not.toBeNull())
    api.readTable.mockResolvedValue({ ...current, pending: 'saved' })
    await table.submit('Check again')
    await vi.waitFor(() => expect(table.view.querySelector('a[href^="/lanes/"]')).toBeNull())
    expect(table.router.currentRoute.value.fullPath).toBe('/?game=coin')
    expect(api.playTable).not.toHaveBeenCalled()
  })

  it('distinguishes a verified final withdrawal from an index outage and keeps saved transfers recoverable', async () => {
    const market = { ...guestPool('primary'), available: false, missingSnapshot: 'indexing', liquidityPending: true, liquidityRevision: 'direct-revision' }
    api.readTable.mockResolvedValue(market)
    retirementCheck.mockImplementationOnce((_, done) => { done(undefined); return vi.fn() })
    const pool = await mount(BeaconPoolView, true, '/pool', { west: guestPool('west') })
    await vi.waitFor(() => expect(retirementCheck).toHaveBeenCalledTimes(1))
    expect(pool.text()).toContain('Syncing pool state')
    expect(pool.text()).not.toContain('Final withdrawal')
    await pool.submit('Retry')
    await vi.waitFor(() => expect(retirementCheck).toHaveBeenCalledTimes(2))
    expect(retirementCheck.mock.calls[1][0]).toEqual(market.receiptVault)
    retirementCheck.mock.calls[1][1](retiredPool)
    await nextTick()
    expect(pool.text()).toContain('Pool closed')
    expect(pool.text()).toContain('Final withdrawal verified')
    expect(pool.text()).toContain('99,510 sats')
    expect(pool.text()).toContain(retiredPool.burnTxid)
    expect(pool.text()).toContain('Game profit or loss-490')
    expect(pool.text()).toContain('Paid on withdrawals99,510 sats')
    expect(pool.text()).not.toContain('Value per share')
    expect(pool.view.querySelector('#pool-amount')).toBeNull()
    expect(pool.view.querySelector('a[href^="/lanes/"]')).toBeNull()
    api.resumeLiquidity.mockResolvedValue({ refunded: true, txid: 'refund-tx' })
    await pool.submit('Resume pool transfer')
    await vi.waitFor(() => expect(pool.text()).toContain('Pool transfer refunded'))
    expect(api.resumeLiquidity).toHaveBeenCalledExactlyOnceWith(wallet, 'direct-revision')
    expect(retirementCheck).toHaveBeenCalledTimes(2)
  })

  it('cancels a stale burn check on a descriptor change and when an active head returns', async () => {
    const missing = { ...guestPool('primary'), available: false, missingSnapshot: 'indexing' }
    api.readTable.mockResolvedValue(missing)
    const cancel = vi.fn()
    retirementCheck.mockReturnValue(cancel)
    const pool = await mount(BeaconPoolView, false, '/pool', { west: guestPool('west') })
    await vi.waitFor(() => expect(retirementCheck).toHaveBeenCalledTimes(1))
    expect(pool.view.querySelector('a[href="/lanes/west/pool"]')).not.toBeNull()
    api.readTable.mockResolvedValue({ ...missing, receiptVault: { ...missing.receiptVault, bootstrapTxid: 'new' } })
    await pool.submit('Retry')
    await vi.waitFor(() => expect(retirementCheck).toHaveBeenCalledTimes(2))
    expect(cancel).toHaveBeenCalledTimes(1)
    retirementCheck.mock.calls[0][1](retiredPool)
    await nextTick()
    expect(pool.text()).not.toContain('Pool closed')
    api.readTable.mockResolvedValue(ready)
    await pool.submit('Retry')
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(2))
    retirementCheck.mock.calls[1][1](retiredPool)
    await nextTick()
    expect(pool.text()).toContain('Pool active')
    expect(pool.text()).not.toContain(retiredPool.burnTxid)
  })

  it('keeps recovery accessible while the vault snapshot is missing', async () => {
    api.readTable.mockResolvedValue({ ...ready, available: false, missingSnapshot: 'indexing',
      liquidityPending: true, liquidityRevision: 'direct-revision', reason: 'Waiting for the indexed vault.' })
    api.resumeLiquidity.mockResolvedValue({ refunded: true, txid: 'refund-tx' })
    const pool = await mount(BeaconPoolView)
    await vi.waitFor(() => expect(pool.text()).toContain('Waiting for the indexed vault.'))
    expect(pool.view.querySelector('#pool-amount')).toBeNull()
    await pool.submit('Resume pool transfer')
    await vi.waitFor(() => expect(pool.text()).toContain('Pool transfer refunded'))
    expect(api.resumeLiquidity).toHaveBeenCalledExactlyOnceWith(wallet, 'direct-revision')
  })

  it('requires review and passes the minimum share amount to deposit', async () => {
    api.depositTable.mockResolvedValue('deposit-tx')
    const freshStatus = Promise.withResolvers<TableStatus>()
    api.readTable.mockResolvedValueOnce(ready).mockReturnValueOnce(freshStatus.promise)
    const pool = await mount(BeaconPoolView)
    await vi.waitFor(() => expect(pool.view.querySelector('#pool-amount')).not.toBeNull())
    pool.amount('pool-amount', '10000')
    await pool.submit('Review deposit')
    expect(pool.text()).toContain('9,950 shares')
    expect(api.depositTable).not.toHaveBeenCalled()
    await pool.submit('Confirm deposit')
    expect(api.depositTable).toHaveBeenCalledExactlyOnceWith(wallet, 10_000, 9_950_000_000n)
    expect(pool.text()).toContain('Updating pool position…')
    expect(pool.text()).not.toContain('deposit-tx')
    freshStatus.resolve({ ...ready, navSats: 510_000 })
    await vi.waitFor(() => expect(pool.text()).toContain('deposit-tx'))
    expect(pool.text()).toContain('510,000')
  })

  it('queues an atomic deposit while busy and publishes only the verified fill', async () => {
    const market = atomicPool(true)
    const order = queuedTransfer()
    const evidence = Promise.withResolvers<{ refunded: boolean; txid: string }>()
    api.readTable.mockResolvedValue(market)
    api.depositTable.mockResolvedValue(order)
    api.checkLiquidity.mockReturnValue(evidence.promise)
    vi.useFakeTimers()
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    try {
      const pool = await mount(BeaconPoolView)
      await vi.advanceTimersByTimeAsync(0)
      pool.amount('pool-amount', '10000')
      await nextTick()
      pool.button('Review deposit')!.click()
      await nextTick()
      pool.button('Confirm deposit')!.click()
      await vi.advanceTimersByTimeAsync(0)
      expect(api.depositTable).toHaveBeenCalledExactlyOnceWith(wallet, 10_000, 9_950_000_000n)
      expect(pool.text()).toContain('Deposit queued')
      expect(pool.text()).toContain('left to fill')
      expect(pool.text()).toContain('Minimum return9,950 shares')
      expect(pool.text()).not.toContain('Deposit complete')
      expect(pool.view.querySelector('form.casino-form')).toBeNull()

      await vi.advanceTimersByTimeAsync(7_000)
      expect(api.checkLiquidity).toHaveBeenCalledExactlyOnceWith(wallet, order.revision)
      expect(api.resumeLiquidity).not.toHaveBeenCalled()
      expect(pool.button('Check transfer')?.disabled).toBe(true)
      evidence.resolve({ txid: 'checked-fill', refunded: false })
      await vi.advanceTimersByTimeAsync(0)
      expect(pool.text()).toContain('Deposit complete')
      expect(pool.text()).toContain('checked-fill')
      expect(pool.text()).not.toContain('Deposit queued')
      expect(api.depositTable).toHaveBeenCalledTimes(1)
      expect(api.resumeLiquidity).not.toHaveBeenCalled()
      pool.unmount()
    } finally {
      visibility.mockRestore()
      vi.useRealTimers()
    }
  })

  it('preserves the recovery action when an atomic transfer reaches its deadline', async () => {
    const market = atomicPool(true)
    const order = queuedTransfer('withdraw', 2)
    api.readTable.mockResolvedValue({ ...market, liquidityPending: true, liquidityOrder: order })
    api.checkLiquidity.mockResolvedValue(undefined)
    api.resumeLiquidity.mockResolvedValue({ txid: 'checked-refund', refunded: true })
    vi.useFakeTimers()
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    try {
      const pool = await mount(BeaconPoolView)
      await vi.advanceTimersByTimeAsync(0)
      expect(pool.text()).toContain('Withdrawal queued')
      await vi.advanceTimersByTimeAsync(3_000)
      expect(pool.text()).toContain('Transfer deadline reached')
      expect(api.resumeLiquidity).not.toHaveBeenCalled()
      api.readTable.mockResolvedValue(market)
      pool.button('Recover expired transfer')!.click()
      await vi.advanceTimersByTimeAsync(0)
      expect(api.resumeLiquidity).toHaveBeenCalledExactlyOnceWith(wallet, order.revision)
      expect(pool.text()).toContain('Pool transfer refunded')
      expect(pool.text()).toContain('checked-refund')
      pool.unmount()
    } finally {
      visibility.mockRestore()
      vi.useRealTimers()
    }
  })

  it('lets a busy atomic vault queue a partial exit and waits for idle to retire the vault', async () => {
    const market = atomicPool(true)
    const entireSupply = { ...largestLot, shares: market.supply }
    api.readTable.mockResolvedValue({ ...market, shareLots: [entireSupply] })
    api.withdrawTable.mockResolvedValue(queuedTransfer('withdraw'))
    const pool = await mount(BeaconPoolView)
    await pool.submit('Withdraw')
    await pool.submit('Max this lot')
    expect(pool.button('Settling a batch…')?.disabled).toBe(true)
    expect(api.withdrawTable).not.toHaveBeenCalled()

    pool.amount('pool-amount', '10000')
    await pool.submit('Review withdrawal')
    await pool.submit('Confirm withdrawal')
    expect(api.withdrawTable).toHaveBeenCalledExactlyOnceWith(wallet, 10_000_000_000n, 9_925n, entireSupply)
    await vi.waitFor(() => expect(pool.text()).toContain('Withdrawal queued'))
    expect(pool.text()).not.toContain('Withdrawal complete')
  })

  it('lets the LP collect a verified withdrawal even after the request deadline', async () => {
    const market = atomicPool()
    const order = { ...queuedTransfer('withdraw', 0), cashRelease: true }
    api.readTable.mockResolvedValue({ ...market, liquidityPending: true, liquidityOrder: order })
    api.resumeLiquidity.mockResolvedValue({ txid: 'checked-withdrawal', refunded: false })
    const pool = await mount(BeaconPoolView)
    await vi.waitFor(() => expect(pool.text()).toContain('Withdrawal verified'))
    expect(pool.text()).not.toContain('Transfer deadline reached')
    expect(pool.button('Recover expired transfer')).toBeUndefined()
    expect(api.checkLiquidity).not.toHaveBeenCalled()
    api.readTable.mockResolvedValue(market)
    await pool.submit('Collect sats')
    await vi.waitFor(() => expect(pool.text()).toContain('Withdrawal complete'))
    expect(pool.text()).toContain('checked-withdrawal')
    expect(api.resumeLiquidity).toHaveBeenCalledExactlyOnceWith(wallet, order.revision)
  })

  it('only resumes unconfirmed transfer funding after the LP requests it', async () => {
    const market = atomicPool()
    const order = queuedTransfer()
    api.readTable.mockResolvedValue({ ...market, liquidityPending: true, liquidityOrder: { ...order, confirmed: false } })
    api.resumeLiquidity.mockImplementation(async () => {
      api.readTable.mockResolvedValue({ ...market, liquidityPending: true, liquidityOrder: order })
      return undefined
    })
    vi.useFakeTimers()
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    try {
      const pool = await mount(BeaconPoolView)
      await vi.advanceTimersByTimeAsync(7_000)
      expect(pool.text()).toContain('Transfer funding needs confirmation')
      expect(api.checkLiquidity).not.toHaveBeenCalled()
      expect(api.resumeLiquidity).not.toHaveBeenCalled()
      pool.button('Resume funding')!.click()
      await vi.advanceTimersByTimeAsync(0)
      expect(pool.text()).toContain('Deposit queued')
      expect(api.resumeLiquidity).toHaveBeenCalledExactlyOnceWith(wallet, order.revision)
      expect(pool.text()).not.toContain('Deposit complete')
      pool.unmount()
    } finally {
      visibility.mockRestore()
      vi.useRealTimers()
    }
  })

  it('keeps the next tab’s order when the previous refund finishes after a refresh', async () => {
    const market = atomicPool()
    const old = queuedTransfer('withdraw', 0)
    const replacement = { ...queuedTransfer(), orderTxid: 'c'.repeat(64), revision: 'new-revision' }
    api.readTable.mockResolvedValueOnce({ ...market, liquidityPending: true, liquidityOrder: old })
      .mockResolvedValue({ ...market, liquidityPending: true, liquidityOrder: replacement })
    api.resumeLiquidity.mockResolvedValue({ txid: 'old-refund', refunded: true })
    const pool = await mount(BeaconPoolView)
    await pool.submit('Recover expired transfer')
    await vi.waitFor(() => expect(pool.text()).toContain('Deposit queued'))
    expect(api.resumeLiquidity).toHaveBeenCalledExactlyOnceWith(wallet, old.revision)
    expect(pool.text()).not.toContain('old-refund')
    await pool.submit('Check transfer')
    expect(api.checkLiquidity).toHaveBeenCalledExactlyOnceWith(wallet, replacement.revision)
  })

  it('clears a transfer completed by another tab only after reading an empty journal', async () => {
    const market = atomicPool(), order = queuedTransfer('withdraw', 0)
    api.readTable.mockResolvedValueOnce({ ...market, liquidityPending: true, liquidityOrder: order })
      .mockResolvedValue({ ...market, liquidityPending: false, liquidityRevision: null })
    api.resumeLiquidity.mockRejectedValue(new Error('The saved transfer changed.'))
    const pool = await mount(BeaconPoolView)
    await pool.submit('Recover expired transfer')
    await vi.waitFor(() => expect(pool.text()).toContain('The saved transfer changed.'))
    expect(pool.button('Recover expired transfer')).toBeUndefined()
    expect(pool.view.querySelector('#pool-amount')).not.toBeNull()
  })

  it('discards a transfer read from the previous wallet owner', async () => {
    const market = atomicPool()
    const order = queuedTransfer()
    const evidence = Promise.withResolvers<{ refunded: boolean; txid: string }>()
    api.readTable.mockResolvedValue({ ...market, liquidityPending: true, liquidityOrder: order })
    api.checkLiquidity.mockReturnValue(evidence.promise)
    const pool = await mount(BeaconPoolView)
    await pool.submit('Check transfer')
    expect(api.checkLiquidity).toHaveBeenCalledExactlyOnceWith(wallet, order.revision)
    api.readTable.mockResolvedValue(market)
    pool.store.state.wallet.publicKey = 'another-owner'
    await vi.waitFor(() => expect(pool.text()).not.toContain('Deposit queued'))
    evidence.resolve({ txid: 'other-owner-fill', refunded: false })
    await nextTick()
    expect(pool.text()).not.toContain('Deposit complete')
    expect(pool.text()).not.toContain('other-owner-fill')
    expect(api.resumeLiquidity).not.toHaveBeenCalled()
  })

  it.each(['unsupported-proof', 'recovery-only', 'keeper-delayed'] as const)('allows withdrawal from an idle %s pool', async admissionPause => {
    api.readTable.mockResolvedValue({ ...ready, admissionPause })
    api.withdrawTable.mockResolvedValue('withdraw-tx')
    const pool = await mount(BeaconPoolView)
    await vi.waitFor(() => expect(pool.text()).toContain('New wagers and deposits are paused.'))
    expect(pool.button('Deposit')?.disabled).toBe(true)
    expect(pool.button('Withdraw')?.getAttribute('aria-pressed')).toBe('true')
    expect(pool.text()).toContain('Pool equity')
    await pool.submit('Max this lot')
    await pool.submit('Review withdrawal')
    await pool.submit('Confirm withdrawal')
    expect(api.withdrawTable).toHaveBeenCalledExactlyOnceWith(wallet, 25_000_000_000n, 24_812n, largestLot)
    expect(api.depositTable).not.toHaveBeenCalled()
  })

  it('totals all share lots and submits the selected smaller lot with its reviewed payout', async () => {
    const smallerLot = { txid: 'b'.repeat(64), vout: 2, shares: 10_000_000_000n, ready: true }
    const agingLot = { txid: 'c'.repeat(64), vout: 1, shares: 4_000_000_000n, ready: false }
    api.readTable.mockResolvedValue({ ...ready, shareLots: [largestLot, smallerLot, agingLot] })
    api.withdrawTable.mockResolvedValue('withdraw-tx')
    const pool = await mount(BeaconPoolView)
    await pool.submit('Withdraw')
    expect(pool.text()).toContain('39,000 shares')
    expect(pool.text()).toContain('39,000 sats before fees')
    expect(pool.text()).toContain('2 redeemable lots')
    expect(pool.text()).toContain('Renewal needed for 4,000 shares')
    const select = pool.view.querySelector<HTMLSelectElement>('#pool-share-lot')!
    expect(select.options).toHaveLength(2)
    await pool.submit('Max this lot')
    await pool.submit('Review withdrawal')
    select.selectedIndex = 1
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()
    expect(pool.button('Confirm withdrawal')).toBeUndefined()
    await pool.submit('Max this lot')
    await pool.submit('Review withdrawal')
    expect(pool.text()).toContain('9,925 sats')
    await pool.submit('Confirm withdrawal')
    expect(api.withdrawTable).toHaveBeenCalledExactlyOnceWith(wallet, 10_000_000_000n, 9_925n, smallerLot)
  })
})
