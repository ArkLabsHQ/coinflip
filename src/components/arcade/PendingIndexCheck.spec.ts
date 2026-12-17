import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { quicknetOrderTiming } from '@arkade-os/spellbook/quicknet-clock'
import { matchesPendingTicket } from '@/services/pendingTicket'
import type { PoolEvidence } from '@/services/poolCheck'
import PendingIndexCheck from './PendingIndexCheck.vue'

const check = vi.hoisted(() => vi.fn<typeof import('@/services/poolCheck').requestTicketCheck>())
vi.mock('@/services/poolCheck', () => ({ requestTicketCheck: check }))

const admission = { orderTxid: 'aa'.repeat(32), round: 34757129, slot: 1, code: 0, stakeSats: 500 }
const indexed = {
  ...admission, headTxid: 'bb'.repeat(32), admissionTxid: 'cc'.repeat(32), settlementTxid: null,
  ...quicknetOrderTiming(admission.round, { order: new Date(1797074742000), admission: new Date(1797074746000) }),
}
const timeline = {
  headTxid: indexed.headTxid, orderedAt: indexed.orderedAt, admittedAt: indexed.admittedAt,
  round: indexed.round, drawAt: indexed.drawAt,
}

afterEach(() => { check.mockReset() })

describe('Guest ticket checks', () => {
  it('matches the indexed ticket across a renewal and rejects a different order, head, timing or settlement', () => {
    expect(matchesPendingTicket({ timeline, admission }, indexed)).toBe(true)
    const carried = { timeline: { ...timeline, headVout: 4 }, admission }
    expect(matchesPendingTicket(carried, { ...indexed, headVout: 4 })).toBe(true)
    expect(matchesPendingTicket(carried, { ...indexed, headVout: 2 })).toBe(false)
    expect(matchesPendingTicket(carried, indexed)).toBe(false)
    for (const patch of [
      { slot: 0 }, { stakeSats: 1000 }, { code: 1 }, { orderTxid: indexed.admissionTxid },
      { headTxid: indexed.admissionTxid }, { round: indexed.round + 1 }, { orderedAt: null },
      { admittedAt: indexed.orderedAt }, { drawAt: indexed.drawAt + 1 }, { settledAt: indexed.drawAt },
      { settlementTxid: 'dd'.repeat(32) },
    ]) expect(matchesPendingTicket({ timeline, admission }, { ...indexed, ...patch })).toBe(false)
  })

  it('cancels the previous check when the reported expiry changes and ignores delayed replies', async () => {
    const cancel = vi.fn()
    check.mockReturnValue(cancel)
    const expiresAt = ref(1797556616000)
    const host = document.createElement('div')
    const app = createApp(() => h(PendingIndexCheck, {
      timeline, admission, evidence: { snapshot: { expiresAt: expiresAt.value } } as PoolEvidence,
    }))
    app.mount(host)
    try {
      expect(check).not.toHaveBeenCalled()
      const button = host.querySelector('button')!
      button.click()
      await nextTick()
      expect(button.disabled).toBe(true)
      expiresAt.value++
      await nextTick()
      expect(cancel).toHaveBeenCalledOnce()
      check.mock.calls[0][2]('verified')
      await nextTick()
      expect(host.querySelector('.ticket-check')?.getAttribute('data-index-status')).toBe('ready')
      button.click()
      check.mock.calls[1][2]('mismatch')
      await nextTick()
      expect(host.textContent).toContain('differ from the index')
      button.click()
      check.mock.calls[2][2]('verified')
      await nextTick()
      expect(host.textContent).toContain('Settlement is still pending')
    } finally { app.unmount() }
  })
})
