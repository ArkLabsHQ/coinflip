import { Transaction, type Wallet } from '@arkade-os/sdk'
import { base64, hex } from '@scure/base'
import { confirmedPoolReplacement } from 'arkade-coinflip/dist/beacon-submit.js'
import { indexedPoolSpendProgress, PoolSpendConflict } from 'arkade-coinflip/dist/pool-transactions.js'
import type { PoolBootstrapStage } from 'arkade-coinflip/dist/pool-game-vault.js'
import type { DirectStage } from 'arkade-coinflip/dist/direct-wager.js'
import { directRequest } from 'arkade-coinflip/dist/direct-relay.js'
import { betCode, variantCode, type Side, type ArcadeVariant } from 'arkade-coinflip/beacon-market'
import { withTimeout } from '@/utils/withTimeout'
import { arcadeApi } from './arcadeLane'
import { createBeaconWake } from './beaconWake'
import { readRateLimit } from './guestRequest'

export function isDirectStage(stage: PoolBootstrapStage): stage is DirectStage {
  return 'direct' in stage && !!stage.direct
}

export async function routeDirectWager(stakeSats: number, bet: Side | number | ArcadeVariant) {
  const code = typeof bet === 'object' ? variantCode(bet) : betCode(bet)
  const response = await fetch(arcadeApi + '/api/beacon/route', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stakeSats, code }), redirect: 'error',
    signal: AbortSignal.timeout(8000), cache: 'no-store',
  })
  if (response.status === 409) throw new Error('No vault can accept this wager right now. Refresh and try again.')
  if (!response.ok || !response.headers.get('content-type')?.includes('json')) {
    throw new Error('The table could not route this wager. Try again shortly.')
  }
  const reply = await response.json() as { controlAssetId?: unknown; shortDraw?: unknown } | null
  const controlAssetId = reply?.controlAssetId
  if (typeof controlAssetId !== 'string' || !/^[a-f0-9]{68}$/.test(controlAssetId)) {
    throw new Error('The table returned an invalid vault.')
  }
  return { controlAssetId, shortDraw: reply?.shortDraw === true }
}

// No wallet submission on resume. The relay never returns a signed transaction,
// and a missing HTTP response can still mean the exact spend was accepted.
export async function confirmDirectAdmission(wallet: Wallet, stage: DirectStage, submit: boolean,
  assertCurrent: () => void, progress: (text: string) => void): Promise<'confirmed' | 'declined'> {
  const parsed = (encoded: string) => Transaction.fromPSBT(base64.decode(encoded))
  const arkTx = parsed(stage.arkTx), checkpoints = stage.checkpointTxs.map(parsed)
  const script = arkTx.getOutput(0).script
  if (!script || stage.arkTxid !== arkTx.id || !checkpoints[0]?.getInput(0).txid ||
      hex.encode(checkpoints[0].getInput(0).txid!) !== stage.direct.headTxid) throw new Error('Invalid saved direct admission')
  const life = new AbortController()
  const deadline = Date.now() + 24_000
  const wake = createBeaconWake(wallet.indexerProvider, [hex.encode(script)], life.signal)
  let declined = false, response = false
  try {
    if (submit) {
      const body = JSON.stringify(directRequest(stage))
      assertCurrent()
      void fetch(arcadeApi + '/api/beacon/direct', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body, redirect: 'error',
        signal: life.signal, cache: 'no-store',
      }).then(async res => {
        const reply = await res.json()
        declined = res.status === 409 && reply.status === 'not-submitted'
      }).catch(() => { /* An uncertain submit is resolved only by indexed evidence. */ })
        .finally(() => { response = true; wake.notify() })
    }
    let checking = false
    while (Date.now() < deadline) {
      assertCurrent()
      if (declined) return 'declined'
      try {
        const spend = await withTimeout(indexedPoolSpendProgress(wallet.indexerProvider,
          { arkTx, checkpoints }, { batchSuccessor: true }), 4000, 'Wager admission')
        if (spend?.successor) return 'confirmed'
        if (!checking && (spend || response || !submit)) {
          checking = true
          progress('Checking admission…')
        }
      } catch (error) {
        const limited = readRateLimit(error)
        if (limited) {
          const next = Math.min(limited.retryAt, deadline)
          while (!declined && Date.now() < next) await wake.wait(next - Date.now())
          continue
        }
        if (error instanceof PoolSpendConflict && await confirmedPoolReplacement(wallet.indexerProvider,
          error.coin, stage.arkTxid).catch(() => false)) return 'declined'
      }
      await wake.wait(response || !wake.subscribed ? 400 : 1500)
    }
    throw new Error('Still checking the original admission. Resume to check again without paying twice.')
  } finally { life.abort() }
}
