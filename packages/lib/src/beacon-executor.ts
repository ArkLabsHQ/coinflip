import { poolRenewalLead } from './pool-protocol'
import { registerExecutorRenewals, type ExecutorRenewalRegistration } from '@arkade-os/spellbook/renewal'
import { arkade, RestExecutorProvider } from '@arkade-os/sdk'
import memberArtifact from './artifact/beacon_member.json'
import orderArtifact from './artifact/beacon_order.json'
import { beaconOrderContract } from './beacon-vault'
import { createPoolFreshInput, poolInputPolicy } from './fresh-pool-input'
import { beaconVaultArtifact, createPoolGameVault, type PoolGameDescriptor } from './pool-game-vault'

export interface BeaconExecutorConfig {
  publicUrl: string
  adminUrl: string
}

export async function registerBeaconRenewals(client: arkade.Arkade, descriptor: PoolGameDescriptor, config: BeaconExecutorConfig) {
  const publicUrl = config.publicUrl.replace(/\/+$/, '')
  const adminUrl = config.adminUrl.replace(/\/+$/, '')
  const executor = new RestExecutorProvider(publicUrl)
  const registry = adminUrl === publicUrl ? executor : new RestExecutorProvider(adminUrl)
  const beforeExpirySeconds = poolRenewalLead(poolInputPolicy(client).recoveryMarginSeconds)
  const vault = { artifact: beaconVaultArtifact(descriptor.beacon), contract: createPoolGameVault(client, descriptor), beforeExpirySeconds }
  const watches = await registerExecutorRenewals({
    network: descriptor.network, operatorKey: client.operatorKey, executor, registry, signal: AbortSignal.timeout(45_000),
  }, {
    funded: { ...vault, packetTypes: [32, 33, 34, 35, 36, 37], packetGuard: { type: 35, value: Uint8Array.of(1) } },
    idle: { ...vault, packetTypes: [32, 33, 34, 35], packetGuard: { type: 35, value: Uint8Array.of(0) } },
    orders: { artifact: orderArtifact, contract: beaconOrderContract(client, descriptor), beforeExpirySeconds, packetTypes: [44] },
    members: { artifact: memberArtifact, contract: createPoolFreshInput(client, descriptor), beforeExpirySeconds, packetTypes: [42, 43] },
  })
  const registration = (watch: ExecutorRenewalRegistration) => ({ ...watch, id: String(watch.id) })
  return {
    idle: registration(watches.idle), funded: registration(watches.funded),
    orders: registration(watches.orders), members: registration(watches.members),
  }
}
