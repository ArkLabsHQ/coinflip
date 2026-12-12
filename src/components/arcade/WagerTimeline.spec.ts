import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import WagerTimeline from './WagerTimeline.vue'

type Props = InstanceType<typeof WagerTimeline>['$props']
const timeline = {
  round: 34757129,
  orderedAt: Date.parse('2026-12-12T11:25:42Z') / 1000,
  admittedAt: Date.parse('2026-12-12T11:25:46Z') / 1000,
  drawAt: Date.parse('2026-12-12T11:25:51Z') / 1000,
}
let dispose: (() => void) | undefined

function mount(initial: Props) {
  const props = ref(initial)
  const view = document.createElement('main')
  const app = createApp({ render: () => h(WagerTimeline, props.value) })
  app.mount(view)
  dispose = () => app.unmount()
  return { view, props }
}

afterEach(() => {
  dispose?.()
  dispose = undefined
})

describe('WagerTimeline', () => {
  it('renders indexed timestamps and the scheduled draw in UTC', () => {
    const { view } = mount({ timeline, proof: 'verified' })
    expect(view.querySelector('section')?.getAttribute('aria-label')).toContain(new Intl.NumberFormat().format(timeline.round))
    expect(Array.from(view.querySelectorAll('dt'), term => term.textContent)).toEqual([
      'Order indexed', 'Admitted', 'Scheduled draw',
    ])
    const times = Array.from(view.querySelectorAll('time'))
    expect(times.map(time => time.dateTime)).toEqual([
      '2026-12-12T11:25:42.000Z', '2026-12-12T11:25:46.000Z', '2026-12-12T11:25:51.000Z',
    ])
    expect(times.map(time => time.textContent)).toEqual([
      expect.stringMatching(/11:25:42 UTC$/), expect.stringMatching(/11:25:46 UTC$/), expect.stringMatching(/11:25:51 UTC$/),
    ])
    expect(view.querySelector('[aria-live="polite"]')?.textContent).toContain('Settlement is still pending.')
    expect(view.querySelector('a')?.href).toMatch(new RegExp('/public/' + timeline.round + '$'))
  })

  it('updates proof and rejection status and omits unavailable indexed times', async () => {
    let retries = 0
    const onRetryProof = () => { retries++ }
    const { view, props } = mount({ timeline: { ...timeline, orderedAt: null, admittedAt: null }, proof: 'scheduled', onRetryProof })
    const status = () => view.querySelector('[aria-live="polite"]')?.textContent
    expect(Array.from(view.querySelectorAll('dt'), term => term.textContent)).toEqual(['Scheduled draw'])
    expect(status()).toContain('Waiting for the Quicknet draw')

    props.value = { timeline, proof: 'checking', settlement: { delayed: true }, onRetryProof }
    await nextTick()
    expect(status()).toContain('Checking Quicknet proof')
    expect(status()).toContain('Settlement is taking longer than expected.')
    expect(view.querySelector('a')).toBeNull()

    const settlement = { issue: 'unsupported-proof', issueAt: timeline.drawAt + 5, delayed: true } as const
    props.value = { timeline, proof: 'verified', settlement, onRetryProof }
    await nextTick()
    expect(status()).toContain('Quicknet proof verified')
    expect(status()).toContain('The keeper reports that the operator rejected this proof.')
    expect(status()).toContain('Your wager stays in the same round while settlement is pending.')
    expect(status()).toMatch(/Last failed attempt.*11:25:56 UTC/)
    expect(view.querySelectorAll('time')).toHaveLength(3)

    props.value = { timeline, proof: 'verified', settlement, stale: true, onRetryProof }
    await nextTick()
    expect(status()).toContain('Find the receipt again')
    expect(status()).not.toContain('Last failed attempt')
    expect(status()).not.toContain('rejected')

    props.value = { timeline, proof: 'unavailable', onRetryProof }
    await nextTick()
    expect(status()).toContain('Quicknet proof unavailable')
    expect(status()).not.toContain('rejected')
    expect(view.querySelector('a')).toBeNull()
    const retry = view.querySelector('button')
    expect(retry?.textContent).toBe('Retry proof')
    retry?.click()
    expect(retries).toBe(1)
  })
})
