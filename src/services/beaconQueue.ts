import type { PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault.js'

export const BEACON_QUEUE_INTERVAL_MS = 3500
const scanning = new Set<string>()

/** Give the keeper a chance to publish before a wallet tries the same settlement. */
export function shouldAssistQueue(lastAttempt: number, roundAt: number | undefined, now: number): boolean {
  return now - lastAttempt >= BEACON_QUEUE_INTERVAL_MS && (roundAt === undefined || now >= roundAt + 2_000)
}

/** Poll quickly for initial admission and settlement. A future round cannot pay out yet.
 * Bound every sleep even if the device clock disagrees with the network. */
export function nextReceiptCheckMs(start: number, roundAt: number | undefined, now: number): number {
  if (roundAt !== undefined) {
    const untilRound = roundAt - now
    if (untilRound > 0) return Math.min(BEACON_QUEUE_INTERVAL_MS, untilRound + 150)
    if (untilRound > -2_000) return 450
  }
  return roundAt === undefined && now - start < 7_000 ? 350 : 1_000
}

function claimScan(key: string): boolean {
  try {
    const now = Date.now()
    const previous = localStorage.getItem(key)
    if (previous !== null) {
      const age = now - Number(previous)
      if (age >= 0 && age < BEACON_QUEUE_INTERVAL_MS) return false
    }
    localStorage.setItem(key, String(now))
  } catch { /* Storage is optional for queue pacing. */ }
  return true
}

export async function scanBeaconQueue(
  descriptor: Pick<PoolGameDescriptor, 'network' | 'controlAssetId'>,
  scan: () => Promise<unknown>,
): Promise<void> {
  const key = `coinflip:beacon-queue:${descriptor.network}:${descriptor.controlAssetId}`
  const run = async () => {
    if (scanning.has(key) || !claimScan(key)) return
    scanning.add(key)
    try { await scan() } finally { scanning.delete(key) }
  }
  const locks = globalThis.navigator?.locks
  if (locks) await locks.request(key, { ifAvailable: true }, lock => lock ? run() : undefined)
  else await run()
}
