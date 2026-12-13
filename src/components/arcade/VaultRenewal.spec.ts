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

function mount(schedule: VaultRenewalInfo['schedule'], funded = false, watch?: VaultRenewalInfo['watch']) {
  const host = document.createElement('div')
  const app = createApp(VaultRenewal, { renewal: { txid, schedule, funded, watch } })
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
    expect(times.map(time => time.dateTime)).toEqual([expiresAt, opensAt, fallbackAt, fallbackAt + 600_000].map(ms => new Date(ms).toISOString()))
    expect(details.textContent).toContain('Keeper takes priority')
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

  it.each([
    [undefined, 'Executor watch unconfirmed'],
    ['keeper-only', 'Keeper renewal only'],
    ['checking', 'Checking Executor watch'],
    ['retrying', 'Retrying Executor registration'],
    ['stale', 'Executor registration out of date'],
  ] as const)('shows a funded vault’s %s status when collapsed', (status, label) => {
    const details = mount({ kind: 'unknown' }, true, status && { status })
    expect(details.open).toBe(false)
    expect(details.querySelector('summary')?.textContent).toContain(label)
    expect(details.querySelector('.watch-status')?.textContent).toContain(label)
  })

  it('distinguishes a checked watch registration from an indexed renewal', () => {
    const expiresAt = 1797556616000, opensAt = expiresAt - 7_200_000
    const fallbackAt = opensAt + 600_000
    const details = mount({ kind: 'time', expiresAt, opensAt, fallbackAt }, true, { status: 'registered', checkedAt: opensAt })
    expect(details.querySelector('summary')?.textContent).not.toContain('Executor')
    const watch = details.querySelector('.watch-status')!.textContent
    expect(watch).toContain('Watch status reported by the pool')
    expect(watch).toContain('Executor watch registered')
    expect(watch).toMatch(/Last successful registration check at .* UTC/)
    expect(details.textContent).toContain('Confirmation requires an indexed replacement output')
    expect(Array.from(details.querySelectorAll('time'), time => time.dateTime)).toEqual(
      [expiresAt, opensAt, fallbackAt, fallbackAt + 600_000].map(ms => new Date(ms).toISOString()),
    )
  })

  it('keeps watch details collapsed for an idle vault and ignores an invalid timestamp', () => {
    const details = mount({ kind: 'unknown' }, false, { status: 'stale', checkedAt: Number.MAX_SAFE_INTEGER })
    expect(details.querySelector('summary')?.textContent).not.toContain('Executor')
    expect(details.querySelector('.watch-status')?.textContent).toContain('Executor registration out of date')
    expect(details.textContent).not.toContain('Last successful registration check')
  })
})
