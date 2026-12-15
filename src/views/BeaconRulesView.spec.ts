import { afterEach, expect, it, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import { hex } from '@scure/base'
import { drawFlip } from 'arkade-coinflip/beacon-receipt'
import { createApp, nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import BeaconRulesView from './BeaconRulesView.vue'

const lane = vi.hoisted(() => ({ directOnly: true, archivedPool: false, poolId: 'paired' }))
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
  lane.poolId = 'paired'
  lane.archivedPool = false
  vi.unstubAllGlobals()
})
async function choose(text: string) {
  const button = Array.from(host.querySelectorAll('button')).find(node => node.textContent === text)!
  button.click()
  await nextTick()
  expect(button.getAttribute('aria-pressed')).toBe('true')
}

it('replays a published evmnet proof with two sample tickets and the practice roll without fetching a round', async () => {
  vi.stubGlobal('crypto', webcrypto)
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await openGuide()
  const trace = host.querySelector('#entropy')!
  const verify = trace.querySelector<HTMLButtonElement>('.verify')!
  expect(trace.querySelector('a[href$="/public/22936000"]')).toBeTruthy()
  verify.click()
  await vi.waitFor(() => expect(verify.textContent).toContain('Signature verified'))
  for (const [name, remainder, outcome] of [['Ticket A', 61, 'Tails'], ['Ticket B', 52, 'Heads']] as const) {
    await choose(name)
    const [tag, proof, ticket, slot, hash] = Array.from(trace.querySelectorAll('code'), field => field.textContent!)
    expect(tag).toBe('coinflip/evmnet/v1')
    expect(slot).toBe('00')
    expect(parseInt(hash.slice(0, 2), 16) % 64).toBe(remainder)
    expect(drawFlip(hex.decode(proof), hex.decode(ticket), 0, 100, 'evmnet').roll).toBe(remainder)
    expect(trace.textContent).toContain((remainder + 1) + ' of 64 · ' + outcome)
  }
  await choose('Practice')
  expect(trace.querySelectorAll('code')).toHaveLength(2)
  expect(trace.textContent).toContain('41253a3690000c41f24d91ccd8918c299638b51971831d0c5d5a89b8b9f794a1')
  expect(trace.textContent).toContain('2 of 64 · Tails')
  expect(fetch).not.toHaveBeenCalled()
})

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

it('explains Elastic isolation, opt-in cash pricing and the contract paths even while awaiting activation', async () => {
  lane.poolId = 'elastic'
  lane.archivedPool = true
  await openGuide()
  expect(host.querySelector('.notice')?.textContent).toContain('awaiting activation')
  expect(host.querySelectorAll('#contracts')).toHaveLength(1)
  expect(host.querySelectorAll('.slots > div')).toHaveLength(4)
  expect(host.textContent).toContain('No penalty for a delay')
  expect(host.textContent).toContain('all four slots are parked')
  expect(host.textContent).toContain('explicitly accept a discounted withdrawal')
  expect(host.textContent).toContain('Cash-only exits must leave shares outstanding')
  expect(host.querySelector('a[href$="beacon_elastic_bank.ark"]')).toBeTruthy()
  expect(host.querySelector('#entropy a[href$="beacon_elastic_game.ark#L148-L174"]')).toBeTruthy()
  expect(host.querySelector('#recovery a[href*="beacon_elastic_liquidity.ark#"]')).toBeTruthy()
  expect(host.querySelector('a[href*="beacon_arcade_fast.ark"], a[href*="beacon_paired_liquidity.ark"], .transaction')).toBeNull()
})

it('preserves queued-table refund and timing information outside Direct', async () => {
  lane.directOnly = false
  await openGuide()
  expect(host.querySelector('#queue')?.textContent).toContain('45 seconds')
  expect(host.querySelector('a[href="/lanes/direct/pool"]')).toBeNull()
})
