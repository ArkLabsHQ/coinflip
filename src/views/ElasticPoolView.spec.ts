import { createApp, nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createStore } from 'vuex'
import { afterEach, expect, it, vi } from 'vitest'
import type { TableStatus } from '@/services/beaconMarket'
import BeaconPoolView from './BeaconPoolView.vue'

const api = vi.hoisted(() => ({ readTable: vi.fn(), withdrawTable: vi.fn(), depositTable: vi.fn(), checkLiquidity: vi.fn(), resumeLiquidity: vi.fn() }))
const wallet = {}
vi.mock('@/store/modules/ark/walletRuntime', () => ({ getSDKWallet: () => wallet, walletTable: () => api }))
vi.mock('@/components/arcade/PoolActivity.vue', () => ({ default: { render: () => null } }))

const lot = { txid: 'b'.repeat(64), vout: 1, shares: 100_000_000_000n, ready: true }
function market(stalled: boolean) {
  return {
    available: true, navSats: 100_000, bankCashSats: 40_000, supply: lot.shares, shareLots: [lot],
    maxStakeSats: 6_000, minStakeSats: 500, edgeBps: 100, depositFeeBps: 50, withdrawalFeeBps: 75,
    busy: false, shareAssetId: 'asset', recent: [], liquidityReady: !stalled, liquidityBusy: stalled,
    activeCount: 3, cashOnlyReady: stalled, finalWithdrawalReady: !stalled, poolEvidence: {} as TableStatus['poolEvidence'],
    receiptVault: { version: 1, name: 'Elastic', network: 'regtest', operatorUrl: 'http://localhost:7070',
      controlAssetId: 'aa'.repeat(32) + '0000', shareAssetId: 'aa'.repeat(32) + '0100',
      bootstrapTxid: 'cc'.repeat(32), operatorPubkey: 'bb'.repeat(32), operatorPayoutPkScript: '5120' + 'bb'.repeat(32),
      operatorFeeBps: 0, minHouseEdgeBps: 100, maxStakeBps: 2000, checkpointPsbts: ['', ''],
      beacon: { games: 2, admissionProof: 1, drand: 'evmnet', directAdmission: 1, fastSettlement: 1,
        depositFeeBps: 50, withdrawalFeeBps: 75, atomicLiquidity: 1, pairedDirect: 1, elasticDirect: 1 } },
    games: [10_000, 20_000, 0, 30_000].map((navSats, i) => ({
      head: String(i).repeat(64), navSats, available: navSats > 0 && (!stalled || i !== 0), busy: stalled && i === 0,
    })),
  } satisfies TableStatus
}

function partialPool(): TableStatus {
  const state = market(true)
  return { ...state, cashOnlyReady: false, partialFillReady: true, shareLots: [{ ...lot, value: 330 }],
    receiptVault: { ...state.receiptVault, beacon: { ...state.receiptVault.beacon, partialFill: 1 } } }
}

let dispose: () => void
afterEach(() => {
  dispose?.()
  vi.resetAllMocks()
})

async function mount(state: TableStatus) {
  api.readTable.mockResolvedValue(state)
  const view = document.body.appendChild(document.createElement('main'))
  const router = createRouter({ history: createMemoryHistory(),
    routes: ['/pool', '/how-it-works'].map(path => ({ path, component: { render: () => null } })) })
  const store = createStore({
    state: () => ({ wallet: { isInitialized: true, publicKey: 'member' }, ark: { status: 'connected', balanceSynced: true } }),
    getters: { 'ark/balance': () => 100_000 }, actions: { 'ark/refreshBalance': vi.fn() },
  })
  await router.push('/pool')
  const app = createApp(BeaconPoolView).use(store).use(router)
  app.mount(view)
  dispose = () => { app.unmount(); view.remove() }
  const button = (label: string) => Array.from(view.querySelectorAll('button')).find(b => b.textContent?.trim() === label)
  const click = async (label: string) => {
    await vi.waitFor(() => expect(button(label)?.disabled).toBe(false))
    button(label)!.click()
    await nextTick()
  }
  const amount = async (text: string) => {
    const input = view.querySelector<HTMLInputElement>('#pool-amount')!
    input.value = text
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
  }
  if (!state.liquidityOrder) await click('Withdraw')
  return { view, amount, button, click }
}

it('requires separate consent, partial shares and a treasury-based minimum before signing a cash exit', async () => {
  const { view, button, amount, click } = await mount(market(true))
  expect(view.querySelectorAll('.vault-allocation dt')).toHaveLength(4)
  expect(view.textContent).toContain('Parked')
  expect(view.textContent).toContain('Treasury 40,000 sats')
  const consent = view.querySelector<HTMLInputElement>('.cash-exit input')!
  expect(consent.checked).toBe(false)
  await amount('10000')
  expect(button('Full-value withdrawals paused')?.disabled).toBe(true)
  consent.click()
  await nextTick()
  expect(view.textContent).toContain('At full equity9,925 sats')
  expect(view.textContent).toContain('Minimum cash payout3,970 sats')
  await click('Max this lot')
  expect(button('Leave some shares outstanding')?.disabled).toBe(true)
  await amount('10000')
  await click('Review cash-only withdrawal')
  expect(api.withdrawTable).not.toHaveBeenCalled()
  consent.click()
  await nextTick()
  expect(button('Confirm cash-only withdrawal')).toBeUndefined()
  consent.click()
  await click('Review cash-only withdrawal')
  await click('Confirm cash-only withdrawal')
  expect(api.withdrawTable).toHaveBeenCalledExactlyOnceWith(wallet, 10_000_000_000n, 3970n, lot, true)
})

it('offers the full combined value with the original withdrawal signature when the pool is idle', async () => {
  const { view, amount, click } = await mount(market(false))
  expect(view.querySelector('.cash-exit')).toBeNull()
  await amount('10000')
  await click('Review withdrawal')
  expect(view.textContent).toContain('within two minutes, you can reclaim your shares')
  await click('Confirm withdrawal')
  expect(api.withdrawTable).toHaveBeenCalledExactlyOnceWith(wallet, 10_000_000_000n, 9925n, lot)
})

it('signs the proportional minimum and returns the unpaid shares even when requesting the whole supply during a stall', async () => {
  const state = partialPool()
  state.settlementDelayed = true
  const { view, button, click } = await mount(state)
  expect(view.querySelector('.cash-exit')).toBeNull()
  const consent = view.querySelector<HTMLInputElement>('.partial-exit input')!
  expect(consent.checked).toBe(false)
  await click('Max this lot')
  expect(button('Allow a partial fill or wait')?.disabled).toBe(true)
  consent.click()
  await nextTick()
  const summary = view.querySelector('.casino-quote')!.textContent
  expect(summary).toContain('Shares to redeem now39,999')
  expect(summary).toContain('Shares back to wallet60,001')
  expect(summary).toContain('Minimum for all requested shares99,249 sats')
  expect(summary).toContain('Minimum for this fill39,699 sats')
  expect(summary).toContain('Fee kept by the pool300 sats')
  expect(summary).toContain('Estimated payout39,699 sats')
  expect(view.textContent).not.toContain('Estimated total to wallet')
  await click('Review partial withdrawal')
  consent.click()
  await nextTick()
  expect(button('Confirm partial withdrawal')).toBeUndefined()
  expect(api.withdrawTable).not.toHaveBeenCalled()
  consent.click()
  await click('Review partial withdrawal')
  api.withdrawTable.mockResolvedValueOnce({ revision: 'v1', orderTxid: 'aa'.repeat(32), kind: 'withdraw', partialFill: true,
    confirmed: true, expires: Math.floor(Date.now() / 1000) + 60, amount: String(lot.shares), minimum: '99249' })
  await click('Confirm partial withdrawal')
  expect(api.withdrawTable).toHaveBeenCalledExactlyOnceWith(wallet, lot.shares, 99_249n, state.shareLots[0], 'partial')
  await vi.waitFor(() => expect(view.textContent).toContain('Partial withdrawal queued'))
  expect(view.textContent).toContain('Minimum for all requested shares99,249 sats')
})

it('prices a smaller withdrawal against every vault with no treasury discount', async () => {
  const state = partialPool()
  const { view, amount, click } = await mount(state)
  view.querySelector<HTMLInputElement>('.partial-exit input')!.click()
  await amount('10000')
  expect(view.textContent).toContain('Shares back to wallet90,000')
  expect(view.textContent).toContain('Estimated payout9,925 sats')
  await click('Review partial withdrawal')
  await click('Confirm partial withdrawal')
  expect(api.withdrawTable).toHaveBeenCalledExactlyOnceWith(wallet, 10_000_000_000n, 9_925n, state.shareLots[0], 'partial')
})

it('never funds a withdrawal when the treasury only has the reserve left', async () => {
  const { view, button, click } = await mount({ ...partialPool(), bankCashSats: 1, navSats: 60_001, partialFillReady: false })
  await click('Max this lot')
  expect(view.querySelector('.partial-exit')).toBeNull()
  expect(button('Waiting for treasury cash')?.disabled).toBe(true)
  expect(api.withdrawTable).not.toHaveBeenCalled()
})

it('uses the verified burn and returned shares in the completed transfer', async () => {
  const state = partialPool()
  state.liquidityOrder = { revision: 'v1', orderTxid: 'aa'.repeat(32), kind: 'withdraw', partialFill: true,
    confirmed: true, expires: Math.floor(Date.now() / 1000) + 60, amount: String(lot.shares), minimum: '99249', cashRelease: true }
  api.resumeLiquidity.mockResolvedValueOnce({ txid: 'bb'.repeat(32), refunded: false,
    partial: { payoutSats: 39_700n, burnShares: 40_000_000_000n, returnedShares: 60_000_000_000n } })
  const { view, click } = await mount(state)
  await click('Collect sats')
  await vi.waitFor(() => expect(view.textContent).toContain('Withdrawal complete · 39,700 sats · 40,000 shares redeemed · 60,000 shares returned'))
})
