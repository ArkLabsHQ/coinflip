import { asset, Transaction, type arkade } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { requireFundedLiquidityOrder, type FundedLiquidityOrder } from './liquidity-input'
import { quotePairedLiquidityOrder } from './liquidity-order'
import {
  createPoolGameVault, createPoolSourceInspector, poolGameSnapshot, poolStatePackets,
  type PoolGameDescriptor, type PoolGamePosition,
} from './pool-game-vault'
import { assertVaultFundingAllowed, pairedDescriptors, POOL_RESERVE_SATS } from './pool-protocol'

/** Reprice the shared LP token and move both vaults atomically at a quiescent point. */
export function buildPairedLiquidityFill(client: arkade.Arkade, descriptor: PoolGameDescriptor,
  positions: readonly [PoolGamePosition, PoolGamePosition], order: FundedLiquidityOrder): arkade.ArkadeTransactionBuilder {
  if (order.order.kind === 'deposit') assertVaultFundingAllowed(descriptor, client.network?.name)
  const [primary, secondary] = pairedDescriptors(descriptor)
  const first = createPoolGameVault(client, primary), second = createPoolGameVault(client, secondary)
  const [position0, position2] = positions
  const state0 = createPoolSourceInspector(first, primary)(Transaction.fromRaw(position0.sourceTx), position0.coin).state
  const state2 = createPoolSourceInspector(second, secondary)(Transaction.fromRaw(position2.sourceTx), position2.coin).state
  if ([position0, position2].some(position => !poolGameSnapshot(position).readyForOperations)) {
    throw new Error('Both vaults need a spendable head for a liquidity transfer')
  }
  const { contract, script, held } = requireFundedLiquidityOrder(client, primary, order)
  const payoutScript = hex.encode(script)
  if (order.order.expires <= Math.floor(Date.now() / 1000) ||
      [first.pkScript, second.pkScript, contract.pkScript].some(script => hex.encode(script) === payoutScript)) {
    throw new Error('Paired liquidity terms expired or pay a vault')
  }

  const plan = quotePairedLiquidityOrder(descriptor.beacon, [state0, state2], order.order,
    { value: BigInt(order.coin.value), shares: held })
  const retired = plan.nextSupply === 0n
  const { AssetGroup, AssetId, AssetInput, AssetOutput, Packet } = asset
  const control = (id: string, index: number) => AssetGroup.create(AssetId.fromString(id), null,
    [AssetInput.create(index, 1n)], retired ? [] : [AssetOutput.create(index, 1n)], [])
  const shares = AssetGroup.create(AssetId.fromString(primary.shareAssetId), null,
    held ? [AssetInput.create(1, held)] : [], plan.memberShares ? [AssetOutput.create(1, plan.memberShares)] : [], [])
  const builder = first.functions.liquidity().from({ ...position0.coin, sourceTx: position0.sourceTx })
    .from(order.coin, contract.unlock.fill())
    .from({ ...position2.coin, sourceTx: position2.sourceTx }, second.unlock.liquidity())
    .withPacket(Packet.create([control(primary.controlAssetId, 0), shares, control(secondary.controlAssetId, 2)]))
  if (retired) {
    return builder.to([
      { script: hex.decode(primary.operatorPayoutPkScript), amount: 2n * POOL_RESERVE_SATS },
      { script, amount: plan.memberSats },
    ])
  }
  builder.to([
    { script: first.pkScript, amount: plan.primaryNav + POOL_RESERVE_SATS },
    { script, amount: plan.memberSats },
    { script: second.pkScript, amount: plan.secondaryNav + POOL_RESERVE_SATS },
  ])
  for (const packet of poolStatePackets({ supply: plan.nextSupply, phase: 'idle' })) builder.withPacket(packet)
  return builder
}
