import { gameForBet, maxBeaconStake, MIN_STAKE } from 'arkade-coinflip/dist/beacon-market.js'
import { pairedDescriptors } from 'arkade-coinflip/dist/pool-protocol.js'
import type { PoolGameDescriptor } from 'arkade-coinflip'
import { TABLE_RESPONSE_TIMEOUT_MS, waitForRead } from '../pool/reads.js'
import type { BeaconPublicState, BeaconService } from './service.js'

export type BeaconRoutePool = Pick<BeaconService, 'state' | 'receipt' | 'activity' | 'retirement'> &
  Partial<Pick<BeaconService, 'canRouteDirect' | 'descriptor' | 'directAdmission'>>

const unavailable = (descriptor: PoolGameDescriptor): BeaconPublicState =>
  ({ descriptor, status: 'unavailable', snapshot: null, recent: [] })

export function directRouting(primary: BeaconRoutePool, secondary?: BeaconRoutePool) {
  let preferredLane = 0

  const pair = async () => {
    if (!secondary) return
    const descriptor = await primary.descriptor?.()
    if (descriptor?.beacon.pairedDirect === 1) return pairedDescriptors(descriptor)
  }

  const table = async () => {
    const descriptors = await pair()
    if (!descriptors || !secondary) return { primary: await primary.state() }
    const state = (pool: BeaconRoutePool, descriptor: PoolGameDescriptor) =>
      waitForRead(pool.state(), TABLE_RESPONSE_TIMEOUT_MS - 250).then(view =>
        view.descriptor?.controlAssetId === descriptor.controlAssetId &&
        view.descriptor?.bootstrapTxid === descriptor.bootstrapTxid &&
        view.descriptor?.shareAssetId === descriptor.shareAssetId ? view : unavailable(descriptor),
      () => unavailable(descriptor))
    const [main, peer] = await Promise.all([state(primary, descriptors[0]), state(secondary, descriptors[1])])
    return { primary: main, peer }
  }

  const choose = async (stakeSats: unknown, code: unknown) => {
    if (typeof stakeSats !== 'number' || !Number.isSafeInteger(stakeSats) || stakeSats < MIN_STAKE ||
        stakeSats > 1_000_000 || typeof code !== 'number' || !Number.isInteger(code)) {
      throw new RangeError('Invalid wager terms')
    }
    gameForBet(code)
    const { primary: main, peer } = await table()
    const views = [main, peer]
    const pools = [primary, secondary]
    const eligible = await Promise.all(views.map(async (view, lane) => {
      const { descriptor, snapshot } = view ?? {}
      if (!descriptor || descriptor.beacon.directAdmission !== 1 || !snapshot ||
          view?.status !== 'ready' || view.admissionPause || snapshot.phase !== 'idle' || !snapshot.readyForOperations) return
      const ceiling = maxBeaconStake(Number(snapshot.navSats), descriptor.maxStakeBps, code, descriptor.minHouseEdgeBps)
      if (stakeSats > ceiling || await pools[lane]?.canRouteDirect?.(snapshot.outpoint.txid).catch(() => false) === false) return
      return descriptor.controlAssetId
    }))
    for (let offset = 0; offset < pools.length; offset++) {
      const lane = (preferredLane + offset) % pools.length
      const control = eligible[lane]
      if (!control) continue
      // Rotate hints so concurrent callers can prepare different spends. Only
      // a submitted transaction can claim a head, so hints cannot block play.
      preferredLane = (lane + 1) % pools.length
      return control
    }
  }

  const admissionPool = async (control: unknown) => {
    const descriptors = await pair()
    if (!descriptors) return control === undefined ? primary : undefined
    if (control === descriptors[0].controlAssetId) return primary
    if (control === descriptors[1].controlAssetId) return secondary
  }

  const receipt: BeaconService['receipt'] = async id => {
    const descriptors = await pair()
    if (!descriptors || !secondary) return primary.receipt(id)
    return new Promise((resolve, reject) => {
      let remaining = 2
      let pending = false
      const noReceipt = (error?: unknown) => {
        if (--remaining) return
        if (pending) resolve({ status: 'pending' })
        else reject(error)
      }
      for (const [lane, pool] of [primary, secondary].entries()) {
        void pool.receipt(id).then(result => {
          if (result.status === 'settled') resolve({ ...result, receiptVault: descriptors[lane] })
          else if (result.status === 'refunded' || result.admission) resolve(result)
          else {
            pending = true
            noReceipt()
          }
        }, noReceipt)
      }
    })
  }

  return { table, choose, admissionPool, receipt }
}
