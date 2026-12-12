import { arkade, RestIndexerProvider, RestOperatorProvider } from '@arkade-os/sdk'
import { matchesPoolActivity, PoolHeadChanged, PoolReportMismatch, readPoolActivity } from 'arkade-coinflip/dist/pool-activity.js'
import { fundedBeaconExposure } from 'arkade-coinflip/beacon-market'
import type { PoolCheckRequest, PoolCheckResult } from './poolCheck'
import { poolIndexTarget } from './poolIndexTarget'

async function verify({ descriptor, snapshot, activity }: PoolCheckRequest): Promise<PoolCheckResult> {
  const url = poolIndexTarget(descriptor, self.location.hostname)
  if (!url || snapshot.outpoint.vout !== 0 || descriptor.beacon.games !== 2 ||
      activity.head !== snapshot.outpoint.txid) return 'mismatch'
  const info = await new RestOperatorProvider(url).getInfo()
  if (info.network !== descriptor.network) return 'mismatch'
  const client = await arkade.Arkade.connect({
    arkade: { getInfo: async () => info }, indexer: new RestIndexerProvider(url),
  })
  try {
    const indexed = await readPoolActivity(client, descriptor, snapshot, { requireCurrent: true })
    if (snapshot.phase === 'funded') fundedBeaconExposure(descriptor, snapshot)
    return matchesPoolActivity(indexed, activity) ? 'verified' : 'mismatch'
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
