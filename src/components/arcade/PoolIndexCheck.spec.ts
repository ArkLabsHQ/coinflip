import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import PoolIndexCheck from './PoolIndexCheck.vue'

const requestCheck = vi.hoisted(() => vi.fn<typeof import('@/services/poolCheck').requestPoolCheck>(() => vi.fn()))
vi.mock('@/services/poolCheck', () => ({ requestPoolCheck: requestCheck }))

type Props = InstanceType<typeof PoolIndexCheck>['$props']
const firstHead = 'aa'.repeat(32)
const nextHead = 'bb'.repeat(32)
const round = 34757129
const verified = 'Matches the Arkade index'
const evidenceFor = (txid: string, ticketsHex = '11'.repeat(58)): Props['evidence'] => ({
  descriptor: {
    version: 1, name: 'Arcade', network: 'regtest', operatorUrl: 'http://127.0.0.1:37770',
    bootstrapTxid: 'cc'.repeat(32), controlAssetId: 'dd'.repeat(32) + '0000', shareAssetId: 'dd'.repeat(32) + '0100',
    operatorPubkey: 'ee'.repeat(32), operatorPayoutPkScript: '5120' + 'ee'.repeat(32), operatorFeeBps: 0,
    minHouseEdgeBps: 100, maxStakeBps: 2000, beacon: { depositFeeBps: 50, withdrawalFeeBps: 75, games: 2 },
    checkpointPsbts: ['first', 'second'],
  },
  snapshot: {
    outpoint: { txid, vout: 0 }, valueSats: '100830', supply: '100000000000', navSats: '100000',
    batch: { round, ticketsHex }, phase: 'funded', expiresAt: null, expiresAtHeight: null,
    readyForOperations: true, admissionClosesAt: null, rescueOpensAt: null, requiredLifetimeSeconds: 2400, recoveryMarginSeconds: 2400,
  },
})
const activityFor = (head: string): Props['activity'] => ({
  head, initialSupply: '100000000000', supply: '100000000000', initialSats: '100000', depositsSats: '0',
  withdrawalsSats: '0', feesSats: '0', stakedSats: '0', paidSats: '0', gamePnlSats: '0', lockedStakeSats: '500',
  events: [{ txid: head, kind: 'admission', round, amountSats: '500', feeSats: '0', stakeSats: '500', payoutSats: '0' }],
})

let dispose: (() => void) | undefined
function mount() {
  const evidence = ref(evidenceFor(firstHead))
  const activity = ref(activityFor(firstHead))
  const view = document.createElement('main')
  const app = createApp({ render: () => h(PoolIndexCheck, { evidence: evidence.value, activity: activity.value }) })
  app.mount(view)
  dispose = () => app.unmount()
  function click(label: string) {
    const button = Array.from(view.querySelectorAll('button')).find(node => node.textContent?.trim() === label)
    expect(button).toBeDefined()
    button!.click()
  }
  async function complete(result: Parameters<Parameters<typeof requestCheck>[2]>[0], index = 0) {
    requestCheck.mock.calls[index][2](result)
    await nextTick()
  }
  return { evidence, activity, view, click, complete }
}

afterEach(() => {
  dispose?.()
  dispose = undefined
  requestCheck.mockClear()
})

describe('Pool index check', () => {
  it('starts on demand and keeps a result for the same values across refreshes', async () => {
    const { evidence, activity, view, click, complete } = mount()
    expect(requestCheck).not.toHaveBeenCalled()
    click('Check with Arkade')
    expect(requestCheck).toHaveBeenCalledExactlyOnceWith(evidence.value, activity.value, expect.any(Function))
    await complete('verified')
    expect(view.textContent).toContain(verified)
    evidence.value = evidenceFor(firstHead)
    activity.value = activityFor(firstHead)
    await nextTick()
    expect(view.textContent).toContain(verified)
    expect(requestCheck).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['new head', nextHead, '11'.repeat(58)],
    ['changed ticket commitment', firstHead, '22'.repeat(58)],
  ])('ignores a stale result after a %s', async (_label, head, ticketsHex) => {
    const { evidence, activity, view, click, complete } = mount()
    click('Check with Arkade')
    const cancel = requestCheck.mock.results[0].value
    evidence.value = evidenceFor(head, ticketsHex)
    activity.value = activityFor(head)
    await nextTick()
    expect(cancel).toHaveBeenCalledOnce()
    click('Check with Arkade')
    await complete('verified')
    expect(view.textContent).not.toContain(verified)
    await complete('verified', 1)
    expect(view.textContent).toContain(verified)
  })

  it('clears a verified result when the reported ledger changes', async () => {
    const { activity, view, click, complete } = mount()
    click('Check with Arkade')
    await complete('verified')
    expect(view.textContent).toContain(verified)
    activity.value = { ...activity.value, lockedStakeSats: '501' }
    await nextTick()
    expect(view.textContent).not.toContain(verified)
    expect(view.textContent).toContain('Check with Arkade')
    expect(requestCheck).toHaveBeenCalledTimes(1)
  })

  it.each(['unavailable', 'mismatch', 'changed'] as const)('allows retry after %s and cancels on unmount', async result => {
    const { view, click, complete } = mount()
    click('Check with Arkade')
    await complete(result)
    expect(view.textContent).not.toContain(verified)
    click('Check again')
    expect(requestCheck).toHaveBeenCalledTimes(2)
    const cancel = requestCheck.mock.results[1].value
    dispose?.()
    dispose = undefined
    expect(cancel).toHaveBeenCalledOnce()
  })
})
