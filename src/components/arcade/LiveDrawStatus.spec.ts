import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import LiveDrawStatus from './LiveDrawStatus.vue'

type Draw = InstanceType<typeof LiveDrawStatus>['$props']['draw']
const round = 34757129
const admittedAt = Date.parse('2026-12-12T11:25:46Z') / 1000
let dispose: (() => void) | undefined

function mount(initial: Draw) {
  const draw = ref(initial)
  const view = document.createElement('main')
  const app = createApp({ render: () => h(LiveDrawStatus, { draw: draw.value }) })
  app.mount(view)
  dispose = () => app.unmount()
  return { view, draw }
}

afterEach(() => {
  dispose?.()
  dispose = undefined
})

describe('Live draw status', () => {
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
