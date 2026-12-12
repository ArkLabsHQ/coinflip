import { describe, expect, it } from 'vitest'
import { projectTable, type PublicState } from './beaconMarket'
import { WATCH_REFRESH_MS, type PoolRenewalWatch } from 'arkade-coinflip'

const txid = 'a'.repeat(64)
const descriptor = { beacon: { games: 2 }, maxStakeBps: 2000, minHouseEdgeBps: 100 } as NonNullable<PublicState['descriptor']>
const snapshot = {
  outpoint: { txid, vout: 0 }, phase: 'idle', navSats: '100000', supply: '100000000000',
  expiresAt: 1797556616000, expiresAtHeight: null, recoveryMarginSeconds: 2400, readyForOperations: true,
} as NonNullable<PublicState['snapshot']>
function report(change: Partial<PoolRenewalWatch> = {}): PublicState {
  return { descriptor, snapshot, recent: [], renewalWatch: {
    version: 1, txid, vout: 0, phase: 'idle', status: 'registered', checkedAt: Date.now(), ...change,
  } }
}

describe('public renewal watch', () => {
  it('only carries the registration result for the displayed vault output', () => {
    const state = report()
    const { renewal } = projectTable(state)
    expect(renewal?.watch).toEqual({ status: 'registered', checkedAt: state.renewalWatch!.checkedAt })
    const newer = { ...snapshot, outpoint: { txid: 'b'.repeat(64), vout: 0 } }
    expect(projectTable(state, newer).renewal?.watch).toBeUndefined()
    expect(projectTable({ ...state, snapshot: null }, snapshot).renewal?.watch).toBeUndefined()
    expect(projectTable(report({ phase: 'funded' })).renewal?.watch).toBeUndefined()
    expect(projectTable(report({ vout: 1 })).renewal?.watch).toBeUndefined()
  })

  it('does not present expired or malformed reports as a current registration', () => {
    expect(projectTable(report({ checkedAt: Date.now() - WATCH_REFRESH_MS })).renewal?.watch?.status).toBe('stale')
    for (const checkedAt of [undefined, -1, 0, NaN, 1.5, Date.now() + 120000]) {
      expect(projectTable(report({ checkedAt })).renewal?.watch).toBeUndefined()
    }
    const keeper = projectTable(report({ status: 'keeper-only' }))
    expect(keeper.renewal?.watch).toEqual({ status: 'keeper-only' })
    expect(keeper.available).toBe(true)
  })
})
