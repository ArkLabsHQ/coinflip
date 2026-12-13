import { ArkAddress, isVtxoSpent, type NormalizedExtendedVirtualCoin, type Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import type { PoolBootstrapRequest, PoolGameDescriptor, PoolGameSnapshot } from 'arkade-coinflip'
import {
  bootstrapPool, readPoolState, renewPool, restorePoolBootstrapHolds, restorePoolRenewalHolds,
  type PoolBootstrapJournal, type PoolBootstrapPersistence,
  type PoolRenewalJournal, type PoolRenewalPersistence, type PoolRenewalReceipt,
} from 'arkade-coinflip/dist/pool-game-vault.js'

export interface PoolInputReservation {
  readonly outpoints: readonly { txid: string; vout: number }[]
  release(): void
}

export interface PoolAdapter {
  read(descriptor: PoolGameDescriptor): Promise<PoolGameSnapshot | undefined>
  bootstrap(request: PoolBootstrapRequest, persistence: PoolBootstrapPersistence): Promise<{ descriptor: PoolGameDescriptor; snapshot: PoolGameSnapshot }>
  restoreBootstrapHolds(journal: PoolBootstrapJournal): void
  restoreRenewalHolds(journal: PoolRenewalJournal): void
  findRenewalSponsor(signal: AbortSignal): Promise<NormalizedExtendedVirtualCoin | undefined>
  reserveRenewalSponsor(sponsor: NormalizedExtendedVirtualCoin): PoolInputReservation
  renew(descriptor: PoolGameDescriptor, persistence: PoolRenewalPersistence, sponsor?: NormalizedExtendedVirtualCoin, signal?: AbortSignal, reservation?: PoolInputReservation): Promise<PoolRenewalReceipt>
}

export function makePoolAdapter(wallet: Wallet): PoolAdapter {
  return {
    read: descriptor => readPoolState(wallet, descriptor),
    bootstrap: async (request, persistence) => bootstrapPool(wallet, {
      ...request,
      network: (await wallet.getArkadeInfo({ requireLive: true })).network,
      operatorUrl: process.env.ARK_SERVER_PUBLIC_URL || process.env.ARK_SERVER_URL || 'http://localhost:7070',
      operatorPubkey: hex.encode(await wallet.identity.xOnlyPublicKey()),
      operatorPayoutPkScript: hex.encode(ArkAddress.decode(await wallet.getAddress()).pkScript),
    }, persistence),
    restoreBootstrapHolds: journal => restorePoolBootstrapHolds(wallet, journal),
    restoreRenewalHolds: journal => restorePoolRenewalHolds(wallet, journal),
    findRenewalSponsor: async signal => {
      const coins = (await wallet.getSpendableVtxos({ requireSynced: true, genericallySpendableOnly: true }))
        .filter(coin => !coin.assets?.length && coin.value >= 330).sort((a, b) => b.value - a.value)
      signal.throwIfAborted()
      if (!coins.length) return
      const { vtxos } = await wallet.indexerProvider.getVtxos({
        outpoints: coins.map(({ txid, vout }) => ({ txid, vout })),
        spendableOnly: true,
      })
      return coins.find(coin => vtxos.some(current => current.txid === coin.txid && current.vout === coin.vout &&
        !isVtxoSpent(current) && !current.isSwept && !current.isUnrolled))
    },
    reserveRenewalSponsor: sponsor => wallet.reserveVtxos([{ txid: sponsor.txid, vout: sponsor.vout }]),
    renew: (descriptor, persistence, sponsor, signal, sponsorReservation) =>
      renewPool(wallet, descriptor, persistence, { sponsor, sponsorReservation, signal }),
  }
}
