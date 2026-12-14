import { afterEach, describe, expect, it } from 'vitest'
import { createApp, h, nextTick, reactive } from 'vue'
import ArcadeStage from './ArcadeStage.vue'

const cases = [
  ['coin', 0, '.arcade-coin', null],
  ['slots', 2, '.arcade-reel-strip', '.arcade-reel-face'],
  ['dice', 65, '.arcade-die', '.arcade-die-value'],
  ['wheel', 8, '.arcade-wheel', null],
  ['rocket', 129, '.arcade-rocket-flame', '.arcade-flight-line'],
  ['lottery', 192, '.arcade-lottery-drum', '.arcade-drawn-ball'],
] as const

let dispose: (() => void) | undefined
afterEach(() => dispose?.())

function mountStage(state: InstanceType<typeof ArcadeStage>['$props']) {
  const host = document.createElement('div')
  document.body.append(host)
  const app = createApp(() => h(ArcadeStage, state))
  app.mount(host)
  dispose = () => { app.unmount(); host.remove() }
  return host.querySelector<HTMLElement>('.arcade-stage')!
}

describe('Arcade stage', () => {
  it.each(cases)('keeps %s pending artwork mounted until the draw is revealed', async (game, code, moving, result) => {
    const state = reactive({ game, code, spinning: true, waiting: false, roll: undefined as number | undefined, won: false })
    const stage = mountStage(state)
    const artwork = stage.querySelector(moving)
    expect(artwork).not.toBeNull()
    expect(stage.classList.contains('is-drawing')).toBe(true)

    state.waiting = true
    await nextTick()
    expect(stage.classList.contains('is-waiting')).toBe(true)
    expect(stage.classList.contains('is-drawing')).toBe(true)
    expect(stage.querySelector(moving)).toBe(artwork)
    if (result) expect(stage.querySelector(result)).toBeNull()

    state.roll = 24
    state.spinning = false
    await nextTick()
    expect(stage.classList.contains('is-drawing')).toBe(false)
    expect(stage.classList.contains('is-waiting')).toBe(false)
    expect(stage.classList.contains('is-settled')).toBe(true)
    expect(stage.classList.contains('is-won')).toBe(false)
    if (result) expect(stage.querySelector(result)).not.toBeNull()
  })

  it.each([
    [16, 4, ['1', '1', '0'], 'First two reels match'],
    [40, 8, ['0', '3', '0'], 'Any pair or three of a kind'],
  ] as const)('shows the rule and translates raw rolls for the %i-outcome Slots variant', async (wins, roll, symbols, label) => {
    const state = reactive({ game: 'slots' as const, code: 64 + wins, spinning: true, roll, variant: { game: 'slots' as const, wins, start: 0 } })
    const stage = mountStage(state)
    expect(stage.querySelector('.arcade-rule')?.textContent).toBe(label)
    expect(stage.querySelectorAll('.arcade-reel-face')).toHaveLength(0)
    state.spinning = false
    await nextTick()
    expect([...stage.querySelectorAll('.arcade-reel-face')].map(reel => reel.getAttribute('href')?.slice(-1))).toEqual(symbols)
  })

  it.each([
    [16, 7, ['1', '8'], '0deg'],
    [32, 6, ['1', '2', '7', '8'], '-315deg'],
  ] as const)('highlights all %i-outcome Wheel pockets and lands on the translated raw roll', async (wins, start, pockets, angle) => {
    const state = reactive({ game: 'wheel' as const, code: 64 + wins, spinning: true, roll: 9, variant: { game: 'wheel' as const, wins, start } })
    const stage = mountStage(state)
    expect([...stage.querySelectorAll('.arcade-wheel-sector.is-covered text')].map(pocket => pocket.textContent)).toEqual(pockets)
    state.spinning = false
    await nextTick()
    expect(stage.querySelector<SVGGElement>('.arcade-wheel')?.style.getPropertyValue('--wheel-turn')).toBe(angle)
  })

  it('displays the lottery selection across 64 and reveals the mapped ball only once the draw ends', async () => {
    const state = reactive({
      game: 'lottery' as const, code: 68, spinning: true, roll: 3, variant: { game: 'lottery' as const, wins: 4, start: 62 },
    })
    const stage = mountStage(state)
    expect(stage.querySelector('.arcade-rule')?.textContent).toBe('Balls 63–64 and 1–2')
    expect(stage.querySelector('.arcade-lottery-value')).toBeNull()
    state.spinning = false
    await nextTick()
    expect(stage.querySelector('.arcade-lottery-value')?.textContent).toBe('2')
  })
})
