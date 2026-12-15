import { afterEach, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import BeaconRulesView from './BeaconRulesView.vue'

const lane = vi.hoisted(() => ({ directOnly: true, archivedPool: false }))
vi.mock('@/services/arcadeLane', () => lane)

const host = document.createElement('div')
let app: ReturnType<typeof createApp>
async function openGuide() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ['/', '/pool', '/how-it-works'].map(path => ({ path, component: { render: () => null } })),
  })
  await router.push('/how-it-works')
  app = createApp(BeaconRulesView)
  app.use(router).mount(host)
}
afterEach(() => {
  app.unmount()
  lane.directOnly = true
})
async function choose(text: string) {
  const button = Array.from(host.querySelectorAll('button')).find(node => node.textContent === text)!
  button.click()
  await nextTick()
  expect(button.getAttribute('aria-pressed')).toBe('true')
}

it('balances the displayed inputs and outputs for each branch of the contract walkthrough', async () => {
  await openGuide()
  for (const action of ['Win', 'Loss', 'Deposit', 'Withdraw', 'All shares', 'Renew']) {
    await choose(action)
    const transactions = host.querySelectorAll('.transaction')
    expect(transactions).toHaveLength(action === 'Win' || action === 'Loss' ? 2 : 1)
    for (const tx of transactions) {
      const sums = Array.from(tx.querySelectorAll('.sides > div'), side =>
        Array.from(side.querySelectorAll('.coin strong')).reduce((n, node) =>
          n + Number(node.textContent!.replaceAll(',', '').replace(' sats', '')), 0))
      expect(sums[0]).toBeGreaterThan(0)
      expect(sums[1]).toBe(sums[0])
    }
  }
})

it('explains a win, loss, deposit, partial redemption, final burn and renewal using worked examples', async () => {
  await openGuide()
  const guide = host.querySelector('[aria-label="Direct contract walkthrough"]')!
  expect(guide.querySelectorAll('ol li')).toHaveLength(3)
  expect(guide.textContent).toContain('You win 490 sats')
  await choose('Loss')
  expect(guide.textContent).toContain('You lose 500 sats')
  await choose('Deposit')
  expect(guide.textContent).toContain('9,950 sats toward shares')
  await choose('Withdraw')
  expect(guide.textContent).toContain('9,925 sats')
  await choose('All shares')
  expect(guide.textContent).toContain('Both controls burn')
  await choose('Renew')
  expect(guide.textContent).toContain('Same stake, same round')
  expect(guide.querySelector('a')?.href).toContain('/contracts/beacon_arcade_fast.ark#L224')
  expect(host.querySelector('a[href$="beacon_paired_liquidity.ark"]')).toBeTruthy()
  expect(host.querySelectorAll('#games li')).toHaveLength(6)
  expect(host.querySelector('#queue')).toBeNull()
  expect(host.querySelector('a[href="/lanes/direct/pool"]')).toBeTruthy()
})

it('preserves queued-table refund and timing information outside Direct', async () => {
  lane.directOnly = false
  await openGuide()
  expect(host.querySelector('#queue')?.textContent).toContain('45 seconds')
  expect(host.querySelector('a[href="/lanes/direct/pool"]')).toBeNull()
})
