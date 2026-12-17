import { asset, isVtxoSpent, Transaction, type arkade, type VirtualCoin } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { requireFundedLiquidityOrder, type FundedLiquidityOrder } from './liquidity-input'
import { quoteElasticLiquidityOrder, quoteElasticPartialFill, quoteElasticScale } from './liquidity-order'
import {
  carryStatePackets, createPoolGameVault, createPoolSourceInspector, poolGameSnapshot, poolStatePackets,
  type PoolGameDescriptor, type PoolGamePosition,
} from './pool-game-vault'
import { assertVaultFundingAllowed, elasticDescriptors, POOL_RESERVE_SATS } from './pool-protocol'

const { AssetGroup, AssetId, AssetInput, AssetOutput, Packet } = asset

function control(id: string, index: number, burn = false) {
  return AssetGroup.create(AssetId.fromString(id), null, [AssetInput.create(index, 1n)],
    burn ? [] : [AssetOutput.create(index, 1n)], [])
}

function checkedHead(client: arkade.Arkade, descriptor: PoolGameDescriptor, position: PoolGamePosition) {
  const contract = createPoolGameVault(client, descriptor)
  const coin = { ...position.coin, sourceTx: position.sourceTx }
  const { state } = createPoolSourceInspector(contract, descriptor)(Transaction.fromRaw(coin.sourceTx), coin)
  const indexed = position.coin as VirtualCoin
  if (indexed.script !== hex.encode(contract.pkScript) || indexed.assets?.length !== 1 ||
      indexed.assets[0].assetId !== descriptor.controlAssetId || indexed.assets[0].amount !== 1n ||
      indexed.isUnrolled || isVtxoSpent(indexed) || !poolGameSnapshot({ ...position, state }).readyForOperations) {
    throw new Error('Elastic vault requires a fresh spendable head')
  }
  return { contract, coin, state }
}

export function buildElasticScale(client: arkade.Arkade, descriptor: PoolGameDescriptor,
  bank: PoolGamePosition, game: PoolGamePosition, lane: number, amount: bigint): arkade.ArkadeTransactionBuilder {
  if (!Number.isInteger(lane) || lane < 0 || lane >= 4) throw new RangeError('Unknown elastic game slot')
  const [treasury, ...games] = elasticDescriptors(descriptor)
  const slot = games[lane]
  if (amount !== 0n) assertVaultFundingAllowed(treasury, client.network?.name)
  const cash = checkedHead(client, treasury, bank)
  const target = checkedHead(client, slot, game)
  const next = quoteElasticScale(cash.state, target.state, amount)
  const tx = cash.contract.functions.scale().from(cash.coin)
    .from(target.coin, amount === 0n ? target.contract.unlock.scale() : target.contract.unlock.split())
    .withPacket(Packet.create([control(treasury.controlAssetId, 0), control(slot.controlAssetId, 1)]))
    .to([
      { script: cash.contract.pkScript, amount: next.bankNav + POOL_RESERVE_SATS },
      { script: target.contract.pkScript, amount: next.slotNav + POOL_RESERVE_SATS },
    ])
  for (const packet of poolStatePackets({ supply: cash.state.supply, phase: 'idle', activeCount: next.activeCount })) {
    tx.withPacket(packet)
  }
  return tx
}

/** Run before draining any slots and again against the actual fill inputs. */
export function checkedElasticOrder(client: arkade.Arkade, treasury: PoolGameDescriptor,
  order: FundedLiquidityOrder, vaultScripts: ReadonlySet<string>) {
  if (order.order.kind === 'deposit') assertVaultFundingAllowed(treasury, client.network?.name)
  const { contract, script, held } = requireFundedLiquidityOrder(client, treasury, order)
  const payout = hex.encode(script)
  if (order.order.expires <= Math.floor(Date.now() / 1000) ||
      vaultScripts.has(payout) || payout === hex.encode(contract.pkScript)) {
    throw new Error('Elastic liquidity terms expired or pay a vault')
  }
  return { contract, script, held }
}

export function buildElasticLiquidityFill(client: arkade.Arkade, descriptor: PoolGameDescriptor, bank: PoolGamePosition,
  order: FundedLiquidityOrder, heads?: readonly PoolGamePosition[]): arkade.ArkadeTransactionBuilder {
  const [treasury, ...games] = elasticDescriptors(descriptor)
  const cash = checkedHead(client, treasury, bank)
  const scripts = new Set([hex.encode(cash.contract.pkScript), ...games.map(d => hex.encode(createPoolGameVault(client, d).pkScript))])
  const { contract, script, held } = checkedElasticOrder(client, treasury, order, scripts)
  const member = { value: BigInt(order.coin.value), shares: held }
  const carry = order.order.partialFill && cash.state.activeCount !== 0
  if (carry && heads?.length !== games.length) throw new Error('Partial redemption requires all four game heads')
  const slots = carry ? games.map((game, i) => checkedHead(client, game, heads![i])) : []
  const states = slots.map(slot => slot.state)
  const next = carry ? quoteElasticPartialFill(treasury.beacon, cash.state, states, order.order, member)
    : quoteElasticLiquidityOrder(treasury.beacon, cash.state, order.order, member)
  const retired = next.nextSupply === 0n
  const shares = AssetGroup.create(AssetId.fromString(treasury.shareAssetId), null,
    held ? [AssetInput.create(1, held)] : [], next.memberShares ? [AssetOutput.create(1, next.memberShares)] : [], [])
  const groups = [control(treasury.controlAssetId, 0, retired), shares]
  const tx = cash.contract.functions.liquidity().from(cash.coin).from(order.coin, contract.unlock.fill())
  if (retired) {
    if (!heads || heads.length !== games.length) throw new Error('Final redemption requires all four parked game heads')
    for (const [i, game] of games.entries()) {
      const slot = checkedHead(client, game, heads[i])
      if (slot.state.phase !== 'idle' || slot.state.navSats !== 0n) throw new Error('Final redemption requires a parked game')
      tx.from(slot.coin, slot.contract.unlock.close())
      groups.push(control(game.controlAssetId, i + 2, true))
    }
    return tx.withPacket(Packet.create(groups)).to([
      { script: hex.decode(treasury.operatorPayoutPkScript), amount: 5n * POOL_RESERVE_SATS },
      { script, amount: next.memberSats },
    ])
  }
  const outputs = [
    { script: cash.contract.pkScript, amount: next.nextNavSats + POOL_RESERVE_SATS },
    { script, amount: next.memberSats },
  ]
  for (const [i, slot] of slots.entries()) {
    tx.from(slot.coin, slot.contract.unlock.carry())
    groups.push(control(games[i].controlAssetId, i + 2))
    outputs.push({ script: slot.contract.pkScript, amount: BigInt(slot.coin.value) })
  }
  tx.withPacket(Packet.create(groups)).to(outputs)
  const packets = carry ? carryStatePackets(next.nextSupply, cash.state.activeCount!, states)
    : poolStatePackets({ supply: next.nextSupply, phase: 'idle', activeCount: cash.state.activeCount })
  for (const packet of packets) tx.withPacket(packet)
  return tx
}
