import { arkade, RestIndexerProvider, RestOperatorProvider } from '@arkade-os/sdk'
import { matchesPoolActivity, PoolHeadChanged, PoolReportMismatch, readPoolActivity, readPoolLotCosts } from 'arkade-coinflip/dist/pool-activity.js'
import { fundedBeaconExposure } from 'arkade-coinflip/beacon-market'
import type { PoolCheckRequest, PoolCheckResult, PositionCosts } from './poolCheck'
import { poolIndexTarget } from './poolIndexTarget'

async function verify(request: PoolCheckRequest): Promise<PoolCheckResult | PositionCosts> {
  const { descriptor, snapshot } = request
  const url = poolIndexTarget(descriptor, self.location.hostname)
  if (!url || snapshot.outpoint.vout !== 0 || descriptor.beacon.games !== 2 ||
      ('activity' in request && request.activity.head !== snapshot.outpoint.txid)) return 'mismatch'
  const info = await new RestOperatorProvider(url).getInfo()
  if (info.network !== descriptor.network) return 'mismatch'
  const client = await arkade.Arkade.connect({
    arkade: { getInfo: async () => info }, indexer: new RestIndexerProvider(url),
  })
  try {
    if ('lots' in request) return await readPoolLotCosts(client, descriptor, snapshot, request.lots)
    const indexed = await readPoolActivity(client, descriptor, snapshot, { requireCurrent: true })
    if (snapshot.phase === 'funded') fundedBeaconExposure(descriptor, snapshot)
    return matchesPoolActivity(indexed, request.activity) ? 'verified' : 'mismatch'
  } finally {
    await client.dispose()
  }
}

self.onmessage = async ({ data }: MessageEvent<PoolCheckRequest>) => {
  try {
    self.postMessage(await verify(data))
  } catch (error) {
    self.postMessage(error instanceof PoolHeadChanged ? 'changed' :
      error instanceof PoolReportMismatch ? 'mismatch' : 'unavailable')
  }
}
