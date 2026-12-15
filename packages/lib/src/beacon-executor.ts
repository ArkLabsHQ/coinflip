import { isElasticBank, isSecondaryVault, poolRenewalLead } from './pool-protocol'
import { registerExecutorRenewals, type ExecutorRenewalRegistration } from '@arkade-os/spellbook/renewal'
import { arkade, RestExecutorProvider } from '@arkade-os/sdk'
import memberArtifact from './artifact/beacon_member.json'
import wagerArtifact from './artifact/beacon_wager.json'
import liquidityArtifact from './artifact/beacon_liquidity.json'
import pairedLiquidityArtifact from './artifact/beacon_paired_liquidity.json'
import elasticLiquidityArtifact from './artifact/beacon_elastic_liquidity.json'
import { liquidityOrderContract } from './liquidity-input'
import { LIQUIDITY_ORDER_PACKET } from './liquidity-order'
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
  const contract = createPoolGameVault(client, descriptor)
  const bank = isElasticBank(descriptor)
  let args = contract.args
  if (descriptor.beacon.directAdmission === 1 && !bank) {
    const intake = args.intake
    if (!(intake instanceof Uint8Array) || intake.length !== 32) throw new Error('Invalid direct vault intake key')
    // Executor's artifact binder takes a compressed public key. The even
    // encoding carries the same x-only key used by the vault's Taproot leaf.
    args = { ...args, intake: Uint8Array.of(0x02, ...intake) }
  }
  const vault = {
    artifact: beaconVaultArtifact(descriptor.beacon, bank),
    contract: { address: contract.address, pkScript: contract.pkScript, args },
    beforeExpirySeconds,
  }
  const atomic = descriptor.beacon.atomicLiquidity === 1
  const paired = descriptor.beacon.pairedDirect === 1
  const liquidity = atomic && !isSecondaryVault(descriptor)
  const watches = await registerExecutorRenewals<string>({
    network: descriptor.network, operatorKey: client.operatorKey, executor, registry, signal: AbortSignal.timeout(45_000),
  }, {
    ...(!bank && { funded: { ...vault, packetTypes: [32, 33, 34, 35, 36, 37], packetGuard: { type: 35, value: Uint8Array.of(1) } } }),
    idle: { ...vault, packetTypes: [32, 33, 34, 35], packetGuard: { type: 35, value: Uint8Array.of(0) } },
    ...(liquidity && { liquidity: { artifact: bank ? elasticLiquidityArtifact : paired ? pairedLiquidityArtifact : liquidityArtifact,
      contract: liquidityOrderContract(client, descriptor), beforeExpirySeconds, packetTypes: [LIQUIDITY_ORDER_PACKET] } }),
    ...(!paired && {
      orders: { artifact: atomic ? wagerArtifact : orderArtifact, contract: beaconOrderContract(client, descriptor), beforeExpirySeconds, packetTypes: [44] },
      members: { artifact: memberArtifact, contract: createPoolFreshInput(client, descriptor), beforeExpirySeconds, packetTypes: [42, 43] },
    }),
  })
  const registration = (watch: ExecutorRenewalRegistration) => ({ ...watch, id: String(watch.id) })
  return {
    idle: registration(watches.idle), funded: registration(bank ? watches.idle : watches.funded),
    ...(!paired && { orders: registration(watches.orders), members: registration(watches.members) }),
    ...(liquidity && watches.liquidity && { liquidity: registration(watches.liquidity) }),
  }
}
