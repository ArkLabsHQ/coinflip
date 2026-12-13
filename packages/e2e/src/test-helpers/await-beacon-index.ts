import type { PoolGamePosition } from 'arkade-coinflip/dist/pool-game-vault.js'
import { sleep } from '../helpers'

export async function waitForIndexedResult<T>(description: string, read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 10_000
  while (true) {
    const value = await read()
    if (value !== undefined) return value
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error(`Timed out waiting for indexed ${description}`)
    await sleep(Math.min(250, remaining))
  }
}

export function waitForVaultHead(
  read: () => Promise<PoolGamePosition | undefined>,
  expected: { txid: string; vout: number },
): Promise<PoolGamePosition> {
  return waitForIndexedResult(`vault head ${expected.txid}:${expected.vout}`, async () => {
    const position = await read()
    return position?.coin.txid === expected.txid && position.coin.vout === expected.vout ? position : undefined
  })
}
