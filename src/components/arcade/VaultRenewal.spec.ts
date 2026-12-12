import { afterEach, describe, expect, it } from 'vitest'
import { createApp } from 'vue'
import VaultRenewal from './VaultRenewal.vue'
import type { VaultRenewalInfo } from '@/services/beaconMarket'

const txid = 'a'.repeat(64)
const cleanups = new Set<() => void>()
afterEach(() => {
  cleanups.forEach(cleanup => cleanup())
  cleanups.clear()
})

function mount(schedule: VaultRenewalInfo['schedule'], funded = false) {
  const host = document.createElement('div')
  const app = createApp(VaultRenewal, { renewal: { txid, schedule, funded } })
  app.mount(host)
  cleanups.add(() => app.unmount())
  return host.querySelector<HTMLDetailsElement>('.vault-renewal')!
}

describe('VaultRenewal', () => {
  it('discloses the reported UTC schedule and full outpoint for the funded round', () => {
    const expiresAt = 1797556616000
    const opensAt = expiresAt - 7_200_000
    const fallbackAt = opensAt + 600_000
    const details = mount({ kind: 'time', expiresAt, opensAt, fallbackAt }, true)
    expect(details.open).toBe(false)
    expect(details.dataset.txid).toBe(txid)
    expect(details.querySelector('code')?.textContent).toBe(txid + ':0')
    const times = Array.from(details.querySelectorAll('time'))
    expect(times.map(time => time.dateTime)).toEqual([expiresAt, opensAt, fallbackAt].map(ms => new Date(ms).toISOString()))
    expect(times.every(time => time.textContent?.endsWith(' UTC'))).toBe(true)
    expect(details.textContent).toContain('Schedule reported by the pool')
    expect(details.textContent).toContain('same draw round and stakes')
  })

  it('shows block-based expiry without estimating a date', () => {
    const details = mount({ kind: 'height', expiresAtHeight: 140 })
    expect(details.textContent).toContain('Block 140')
    expect(details.querySelector('time')).toBeNull()
  })

  it('shows unknown expiry without fabricated eligibility times', () => {
    const details = mount({ kind: 'unknown' })
    expect(details.textContent).toContain('Unknown')
    expect(details.querySelector('time')).toBeNull()
    expect(details.textContent).not.toContain('eligible')
  })
})
