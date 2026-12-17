import { afterEach, describe, expect, it } from 'vitest'
import { createApp } from 'vue'
import type { BeaconReceiptEvidence } from 'arkade-coinflip/beacon-vault'
import SettlementTimeline from './SettlementTimeline.vue'

const evidence = {
  orderTxid: 'a'.repeat(64), admissionTxid: 'b'.repeat(64),
  headTxid: 'c'.repeat(64), settlementTxid: 'd'.repeat(64),
  round: 34757129, slot: 0, stakeSats: 500, code: 0,
  orderedAt: 1797074742, admittedAt: 1797074746, drawAt: 1797074751, settledAt: 1797074753,
  orderToAdmissionSec: 4, admissionToDrawSec: 5, drawToSettlementSec: 2, orderToSettlementSec: 11,
} satisfies BeaconReceiptEvidence

const cleanups = new Set<() => void>()
afterEach(() => {
  cleanups.forEach(cleanup => cleanup())
  cleanups.clear()
})

function mount(patch: Partial<BeaconReceiptEvidence> = {}) {
  const host = document.createElement('div')
  const app = createApp(SettlementTimeline, { evidence: { ...evidence, ...patch } })
  app.mount(host)
  cleanups.add(() => app.unmount())
  return host.querySelector<HTMLElement>('.settlement-timeline')!
}

describe('SettlementTimeline', () => {
  it('displays the indexed events and scheduled draw in UTC with the original and renewed transactions', () => {
    const timeline = mount()
    const times = Array.from(timeline.querySelectorAll('time'))
    expect(timeline.dataset.settlementTxid).toBe(evidence.settlementTxid)
    expect(times.map(time => time.dateTime)).toEqual([
      '2026-12-12T11:25:42.000Z', '2026-12-12T11:25:46.000Z',
      '2026-12-12T11:25:51.000Z', '2026-12-12T11:25:53.000Z',
    ])
    expect(times.every(time => time.textContent?.endsWith(' UTC'))).toBe(true)
    expect(timeline.querySelector('.settlement-events > div:last-child dd')?.textContent).toBe('11 s')
    expect([...timeline.querySelectorAll('code')].map(code => code.textContent))
      .toEqual([evidence.admissionTxid, evidence.headTxid])
  })

  it('identifies the carried output of a multi-game transaction', () => {
    const timeline = mount({ headVout: 4 })
    expect(timeline.textContent).toContain('Carried vault output')
    expect(timeline.textContent).toContain(evidence.headTxid + ':4')
  })

  it('omits a repeated vault transaction and labels unavailable timing without creating dates', () => {
    const timeline = mount({
      headTxid: evidence.admissionTxid, orderedAt: null, admittedAt: -1,
      settledAt: Number.MAX_SAFE_INTEGER,
    })
    expect(timeline.querySelectorAll('code')).toHaveLength(1)
    expect(timeline.querySelectorAll('time')).toHaveLength(1)
    expect(timeline.querySelectorAll('.unavailable')).toHaveLength(4)
  })
})
