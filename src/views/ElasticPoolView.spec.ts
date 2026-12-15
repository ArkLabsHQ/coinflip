import { createApp, nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createStore } from 'vuex'
import { afterEach, expect, it, vi } from 'vitest'
import type { TableStatus } from '@/services/beaconMarket'
import BeaconPoolView from './BeaconPoolView.vue'

const api = vi.hoisted(() => ({ readTable: vi.fn(), withdrawTable: vi.fn(), depositTable: vi.fn() }))
const lane = vi.hoisted(() => ({ archived: false }))
vi.mock('@/services/arcadeLane', async original => ({
  ...await original<object>(), get archivedPool() { return lane.archived }, get poolId() { return lane.archived ? 'paired' : 'elastic' },
}))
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

let dispose: () => void
afterEach(() => {
  dispose?.()
  lane.archived = false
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
  if (!lane.archived) await click('Withdraw')
  else await vi.waitFor(() => expect(button('Max this lot')).toBeDefined())
  return { view, amount, button, click }
}

it('shows only withdrawal actions to a wallet returning with paired shares', async () => {
  lane.archived = true
  const state: TableStatus = market(false)
  delete state.receiptVault!.beacon.elasticDirect
  delete state.games
  state.admissionPause = 'recovery-only'
  state.available = false
  const { view, amount, click, button } = await mount(state)
  expect(view.textContent).toContain('Withdrawals only')
  expect(view.textContent).toContain('Direct withdrawals')
  expect(button('Deposit')).toBeUndefined()
  expect(view.querySelector('a[href="/pool"]')).toBeTruthy()
  await amount('10000')
  await click('Review withdrawal')
  await click('Confirm withdrawal')
  expect(api.withdrawTable).toHaveBeenCalledExactlyOnceWith(wallet, 10_000_000_000n, 9925n, lot)
  expect(api.depositTable).not.toHaveBeenCalled()
})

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
