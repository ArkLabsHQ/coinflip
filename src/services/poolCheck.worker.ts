import { arkade, RestIndexerProvider, RestOperatorProvider } from '@arkade-os/sdk'
import { matchesPoolActivity, PoolHeadChanged, PoolReportMismatch, readPoolActivity, readPoolLotCosts } from 'arkade-coinflip/dist/pool-activity.js'
import { recoverBeaconReceipt, verifyIndexedBeaconReceipt, type BeaconReceiptEvidence } from 'arkade-coinflip/beacon-vault'
import { matchesPendingTicket } from './pendingTicket'
import { fundedBeaconExposure } from 'arkade-coinflip/beacon-market'
import type { PoolCheckRequest, PoolCheckResult, PositionCosts, SettlementCheck } from './poolCheck'
import { poolIndexTarget } from './poolIndexTarget'

async function verify(request: PoolCheckRequest): Promise<PoolCheckResult | PositionCosts | SettlementCheck> {
  const { descriptor } = request
  const url = poolIndexTarget(descriptor, self.location.hostname)
  if (!url || descriptor.beacon.games !== 2 || ('snapshot' in request && request.snapshot.outpoint.vout !== 0) ||
      ('activity' in request && request.activity.head !== request.snapshot.outpoint.txid)) return 'mismatch'
  const info = await new RestOperatorProvider(url).getInfo()
  if (info.network !== descriptor.network) return 'mismatch'
  const client = await arkade.Arkade.connect({
    arkade: { getInfo: async () => info }, indexer: new RestIndexerProvider(url),
  })
  try {
    if ('receipt' in request) return await verifyIndexedBeaconReceipt(client, descriptor, request.receipt)
    const { snapshot } = request
    if ('lots' in request) return await readPoolLotCosts(client, descriptor, snapshot, request.lots)
    if ('ticket' in request) {
      let observed: BeaconReceiptEvidence | undefined
      const { ticket } = request
      if (snapshot.phase !== 'funded' || snapshot.batch?.round !== ticket.admission.round ||
          snapshot.outpoint.txid !== ticket.timeline.headTxid) return 'mismatch'
      fundedBeaconExposure(descriptor, snapshot)
      const [, receipt] = await Promise.all([
        readPoolActivity(client, descriptor, snapshot, { requireCurrent: true }),
        recoverBeaconReceipt(client, descriptor, ticket.admission.orderTxid, undefined, evidence => { observed = evidence }),
      ])
      if (receipt) return 'changed'
      if (!observed) return 'unavailable'
      return matchesPendingTicket(ticket, observed) ? 'verified' : 'mismatch'
    }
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
