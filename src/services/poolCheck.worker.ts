import { arkade, RestOperatorProvider } from '@arkade-os/sdk'
import { canReplayRejectedBatch, isSecondaryVault } from 'arkade-coinflip/dist/pool-protocol.js'
import { PoolIndexer } from 'arkade-coinflip/dist/pool-indexer.js'
import { matchesPoolActivity, PoolHeadChanged, PoolReportMismatch, readPoolActivity, readPoolLotCosts, readRetiredPoolActivity, withCurrentPoolHistory } from 'arkade-coinflip/dist/pool-activity.js'
import { readIndexedPendingTicket, recoverCheckedAdmission, recoverIndexedBeaconBatch, recoverRetiredBeaconBatch, verifyIndexedBeaconReceipt } from 'arkade-coinflip/beacon-vault'
import { matchesPendingTicket } from './pendingTicket'
import { fundedBeaconExposure } from 'arkade-coinflip/beacon-market'
import type { PoolCheckRequest, PoolCheckResult, PositionCosts, RetirementCheck, SettlementCheck, VerifiedBatchCheck } from './poolCheck'
import { poolIndexTarget } from './poolIndexTarget'
import { elasticEvidence, elasticHead } from './elasticPool'

let provider: { url: string; indexer: PoolIndexer } | undefined

async function verify(request: PoolCheckRequest): Promise<PoolCheckResult | PositionCosts | SettlementCheck | VerifiedBatchCheck | RetirementCheck> {
  const { descriptor } = request
  const url = poolIndexTarget(descriptor, self.location.hostname)
  if (!url || descriptor.beacon.games !== 2 || ('snapshot' in request && (descriptor.beacon.elasticDirect === 1
      ? !elasticHead(descriptor, request.snapshot)
      : request.snapshot.outpoint.vout !== 0 && !(request.snapshot.outpoint.vout === 2 && isSecondaryVault(descriptor)))) ||
      ('retirement' in request && request.retirement !== true) ||
      ('rejectedBatch' in request && !canReplayRejectedBatch(request.snapshot, request.rejectedBatch, descriptor)) ||
      ('retiredBatch' in request && (typeof request.retiredBatch?.txid !== 'string' || request.retiredBatch.txid.length !== 64 ||
        !/^[a-f0-9]{64}$/.test(request.retiredBatch.txid) || !Number.isSafeInteger(request.retiredBatch.round) ||
        request.retiredBatch.round < 1 || request.retiredBatch.round > 0xffffffff)) ||
      (('admissionRecovery' in request || 'checkedAdmissionAfter' in request) &&
        (request.snapshot.phase !== 'idle' || descriptor.beacon.admissionProof !== 1)) ||
      ('admissionRecovery' in request && request.admissionRecovery.drand !== descriptor.beacon.drand) ||
      ('checkedAdmissionAfter' in request && (!request.snapshot.readyForOperations ||
        !Number.isSafeInteger(request.checkedAdmissionAfter) || request.checkedAdmissionAfter <= 0)) ||
      ('activity' in request && request.activity.head !== request.snapshot.outpoint.txid)) return 'mismatch'
  if (descriptor.beacon.elasticDirect && ('activity' in request || 'lots' in request)) {
    const games = request.gameSnapshots
    if (!games || !elasticEvidence(descriptor, request.snapshot, games)) return 'mismatch'
    if ('activity' in request) {
      const ids = request.activity.gameHeads
      if (!Array.isArray(ids) || ids.length !== games.length || games.some((game, i) => ids[i] !== game.outpoint.txid)) return 'mismatch'
    }
  }
  const info = await new RestOperatorProvider(url).getInfo()
  if (info.network !== descriptor.network) return 'mismatch'
  if (provider?.url !== url) provider = { url, indexer: new PoolIndexer(url) }
  const client = await arkade.Arkade.connect({
    arkade: { getInfo: async () => info }, indexer: provider.indexer,
  })
  try {
    if ('receipt' in request) {
      if (request.receipt.drand !== descriptor.beacon.drand) return 'mismatch'
      return await verifyIndexedBeaconReceipt(client, descriptor, request.receipt)
    }
    if ('retirement' in request) return { retirement: await readRetiredPoolActivity(client, descriptor) }
    if ('retiredBatch' in request) {
      let verifiedBatchTxids: string[] | undefined
      const receipts = await recoverRetiredBeaconBatch(client, descriptor, request.retiredBatch, txids => {
        verifiedBatchTxids = txids
      })
      return receipts?.length && verifiedBatchTxids?.includes(request.retiredBatch.txid) ? { verifiedBatchTxids } : 'unavailable'
    }
    const { snapshot } = request
    if ('rejectedBatch' in request) {
      let verifiedBatchTxids: string[] | undefined
      const receipts = await recoverIndexedBeaconBatch(client, descriptor, snapshot, request.rejectedBatch, txids => {
        verifiedBatchTxids = txids
      })
      if (!receipts?.length) return 'unavailable'
      return verifiedBatchTxids === undefined ? 'verified' : { verifiedBatchTxids }
    }
    if ('admissionRecovery' in request) {
      const { verifyAdmissionRecovery } = await import('arkade-coinflip/dist/quicknet-check.js')
      const verified = await withCurrentPoolHistory(client, descriptor, snapshot,
        () => verifyAdmissionRecovery(client, request.admissionRecovery))
      return verified ? 'verified' : 'mismatch'
    }
    if ('checkedAdmissionAfter' in request) {
      const receipts = await recoverCheckedAdmission(client, descriptor, snapshot, request.checkedAdmissionAfter)
      return receipts?.length ? 'verified' : 'unavailable'
    }
    if ('lots' in request) return await readPoolLotCosts(client, descriptor, snapshot, request.lots)
    if ('ticket' in request) {
      const { ticket } = request
      if (snapshot.phase !== 'funded' || snapshot.batch?.round !== ticket.admission.round ||
          snapshot.outpoint.txid !== ticket.timeline.headTxid) return 'mismatch'
      const observed = await readIndexedPendingTicket(client, descriptor, snapshot, ticket.admission.orderTxid)
      if (observed === 'changed') return 'changed'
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

self.onmessage = async ({ data: { id, request } }: MessageEvent<{ id: number; request: PoolCheckRequest }>) => {
  try {
    self.postMessage({ id, result: await verify(request) })
  } catch (error) {
    const result = error instanceof PoolHeadChanged ? 'changed' :
      error instanceof PoolReportMismatch ? 'mismatch' : 'unavailable'
    self.postMessage({ id, result })
  }
}
