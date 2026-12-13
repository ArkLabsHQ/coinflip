import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { EVMNET, timeOfRound as evmnetTimeOfRound } from '@arkade-os/spellbook/evmnet-clock'
import LiveDrawStatus from './LiveDrawStatus.vue'

const requestProof = vi.hoisted(() => vi.fn<typeof import('@/services/roundProof').requestRoundProof>(() => vi.fn()))
vi.mock('@/services/roundProof', () => ({ requestRoundProof: requestProof }))

type Props = InstanceType<typeof LiveDrawStatus>['$props']
type Draw = Props['draw']
const round = 34757129
const admittedAt = Date.parse('2026-12-12T11:25:46Z') / 1000
const exposure = { count: 1, games: { coin: 1 }, stakeSats: 500, maxPayoutSats: 990, maxLossSats: 490, exposureSats: 500, limitSats: 20000 }
let dispose: (() => void) | undefined

function mount(initial: Draw, snapshot?: Props['snapshot']) {
  const draw = ref(initial)
  const view = document.createElement('main')
  const app = createApp({ render: () => h(LiveDrawStatus, { draw: draw.value, snapshot }) })
  app.mount(view)
  dispose = () => app.unmount()
  return { view, draw }
}

afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.restoreAllMocks()
  requestProof.mockClear()
})

describe('Live draw status', () => {
  it('uses the pinned evmnet schedule, verification and proof link for an evmnet vault', async () => {
    const round = 22_936_000
    const drawAt = evmnetTimeOfRound(round) * 1000
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    vi.spyOn(Date, 'now').mockReturnValue(drawAt + 500)
    const { view } = mount({ round, drand: 'evmnet', delayed: false })
    expect(view.querySelector('time')?.dateTime).toBe(new Date(drawAt).toISOString())
    expect(requestProof).toHaveBeenCalledExactlyOnceWith(round, expect.any(Function), undefined, 'evmnet')
    requestProof.mock.calls[0][1]('ab'.repeat(32))
    await nextTick()
    expect(view.textContent).toContain('evmnet proof verified')
    expect(view.querySelector('.batch-proof a')?.getAttribute('href')).toBe(
      `https://api.drand.sh/${EVMNET.chainHash}/public/${round}`,
    )
  })

  it('checks a newly supplied signature after a relay failure without retriggering on an identical refresh', async () => {
    const { draw, view } = mount({ round, delayed: true })
    requestProof.mock.calls[0][1]()
    await nextTick()
    const drawProof = { version: 1 as const, chainHash: 'ab'.repeat(32), round, signature: 'bb'.repeat(48) }
    draw.value = { ...draw.value, drawProof }
    await nextTick()
    expect(requestProof).toHaveBeenLastCalledWith(round, expect.any(Function), drawProof)
    expect(view.textContent).not.toContain('Quicknet proof verified')
    draw.value = { ...draw.value, drawProof: { ...drawProof } }
    await nextTick()
    expect(requestProof).toHaveBeenCalledTimes(2)
    requestProof.mock.calls[1][1]('ab'.repeat(32))
    await nextTick()
    expect(view.textContent).toContain('Quicknet proof verified')
  })

  it('keeps the proof on the same round across keeper retries and clears it on a new draw', async () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    vi.spyOn(Date, 'now').mockReturnValue((admittedAt + 60) * 1000)
    const { view, draw } = mount({
      round, admittedAt, issueAt: admittedAt + 10, issue: 'unsupported-proof', delayed: true,
      exposure,
    })
    expect(Array.from(view.querySelectorAll('.batch-totals dd'), el => el.textContent)).toEqual(['500 sats', '990 sats', '490 sats'])
    expect(view.querySelector('.batch-games')?.textContent).toContain('Coinflip × 1')
    expect(requestProof).toHaveBeenCalledWith(round, expect.any(Function), undefined)
    draw.value = { ...draw.value, issueAt: admittedAt + 20 }
    await nextTick()
    expect(view.querySelectorAll('time')[2].dateTime).toBe('2026-12-12T11:26:06.000Z')
    expect(requestProof).toHaveBeenCalledTimes(1)
    requestProof.mock.calls[0][1]()
    await nextTick()
    view.querySelector('button')!.click()
    await nextTick()
    expect(requestProof.mock.calls[1][0]).toBe(round)
    requestProof.mock.calls[1][1]('ab'.repeat(32))
    await nextTick()
    expect(view.querySelector('.batch-proof a')?.getAttribute('href')).toMatch(/\/34757129$/)
    expect(view.textContent).toContain('Quicknet proof verified')
    expect(view.textContent).toContain('Operator rejected the draw proof')
    draw.value = { round: round + 1, delayed: false }
    await nextTick()
    expect(view.querySelector('.batch-totals')).toBeNull()
    expect(view.textContent).not.toContain('Quicknet proof verified')
    expect(requestProof.mock.calls[2][0]).toBe(round + 1)
  })

  it('distinguishes committed equity, the funded output and the potential loss', async () => {
    const { view, draw } = mount({ round, delayed: true, exposure }, {
      phase: 'funded', batch: { round, ticketsHex: '' }, navSats: '100000', valueSats: '100830',
    })
    const amount = new Intl.NumberFormat()
    expect(view.querySelector('.batch-commitment')?.textContent).toContain(
      amount.format(100_000) + ' sats of pool equity are committed until settlement.',
    )
    expect(view.querySelector('.batch-explainer')?.textContent).toContain(
      'The single vault output holds ' + amount.format(100_830) + ' sats',
    )
    expect(view.querySelector('.batch-explainer')?.textContent).toContain('Admission counts 500 sats')
    expect(view.querySelector('.batch-totals')?.textContent).toContain('Max pool loss490 sats')

    draw.value = { ...draw.value, round: round + 1 }
    await nextTick()
    expect(view.querySelector('.batch-commitment')).toBeNull()
    expect(view.querySelector('.batch-explainer')?.textContent).not.toContain(amount.format(100_830))

    draw.value = { round, delayed: true }
    await nextTick()
    expect(view.querySelector('.batch-commitment')).toBeNull()
    expect(view.querySelector('.batch-totals')).toBeNull()
  })

  it('shows the indexed admission and scheduled UTC draw for an operator rejection', () => {
    const { view } = mount({ round, admittedAt, issue: 'unsupported-proof', delayed: true })
    expect(view.querySelector('h2')?.textContent).toContain(new Intl.NumberFormat().format(round))
    const times = Array.from(view.querySelectorAll('time'))
    expect(times.map(time => time.dateTime)).toEqual(['2026-12-12T11:25:46.000Z', '2026-12-12T11:25:51.000Z'])
    expect(times.map(time => time.textContent)).toEqual([
      expect.stringMatching(/11:25:46 UTC$/), expect.stringMatching(/11:25:51 UTC$/),
    ])
    const status = view.querySelector('[role=status]')?.textContent
    expect(status).toContain('Operator rejected the draw proof')
    expect(status).toContain('The keeper reports that it verified the Quicknet signature')
    expect(status).toContain('Tickets stay in this round and pool transfers are paused until settlement.')
  })

  it('replaces the draw and clears dates or issues absent from the current snapshot', async () => {
    const { view, draw } = mount({ round, admittedAt, issue: 'unsupported-proof', delayed: true })
    const status = () => view.querySelector('[role=status] strong')?.textContent

    draw.value = { round, admittedAt, issue: 'proof-unavailable', delayed: true }
    await nextTick()
    expect(status()).toBe('Waiting for a verified draw proof')

    draw.value = { round: round + 1, delayed: false }
    await nextTick()
    expect(status()).toBe('Awaiting settlement')
    expect(Array.from(view.querySelectorAll('time'), time => time.dateTime)).toEqual(['2026-12-12T11:25:54.000Z'])

    draw.value = { round: round + 1, delayed: true }
    await nextTick()
    expect(status()).toBe('Settlement delayed')
  })
})
