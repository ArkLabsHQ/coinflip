import { arkade, asset, networks, SingleKey } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { beaconOrderContract } from 'arkade-coinflip/dist/beacon-vault'
import { registerBeaconRenewals } from 'arkade-coinflip/dist/beacon-executor'
import partialLiquidityArtifact from 'arkade-coinflip/dist/artifact/beacon_elastic_partial_liquidity.json'
import { liquidityOrderContract } from 'arkade-coinflip/dist/liquidity-input'
import { createPoolFreshInput, createPoolGameVault, elasticDescriptors, type PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault'

async function fixture() {
  const key = async (last: number) => {
    const bytes = new Uint8Array(32)
    bytes[31] = last
    return SingleKey.fromPrivateKey(bytes).xOnlyPublicKey()
  }
  const operator = await key(1), serverKey = await key(3)
  const client = {
    network: networks.regtest, operatorKey: serverKey, serverKey,
    operatorExitDelay: 1536n, serverExitDelay: 1536n,
  } as unknown as arkade.Arkade
  const descriptor = {
    controlAssetId: asset.AssetId.create('01'.repeat(32), 0).toString(),
    shareAssetId: asset.AssetId.create('02'.repeat(32), 1).toString(),
    operatorPubkey: hex.encode(operator), operatorPayoutPkScript: hex.encode(new Uint8Array([0x51, 0x20, ...operator])),
    operatorFeeBps: 0, maxStakeBps: 2000, minHouseEdgeBps: 100,
    beacon: { games: 2, depositFeeBps: 50, withdrawalFeeBps: 75 },
    network: 'regtest',
  } as PoolGameDescriptor
  return { client, descriptor }
}

async function renewals(client: arkade.Arkade, descriptor: PoolGameDescriptor, watches: arkade.ArkadeContract[]) {
  const artifacts: string[] = []
  const hashes: string[] = []
  const rules: { type: number; action: string; data?: string }[][] = []
  const templateBindings: string[] = []
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const payload = init?.body && JSON.parse(String(init.body))
    switch (url.pathname) {
      case '/v1/info':
        return Response.json({ version: 'v0.0.8', network: 'regtest', operatorPubkey: '02' + hex.encode(client.operatorKey),
          batchCosignerPubkey: '02' + hex.encode(client.operatorKey) })
      case '/v1/artifact':
        artifacts.push(JSON.parse(payload.document).contractName)
        hashes.push(JSON.parse(payload.document).codeHash)
        return Response.json({ artifact: { document: payload.document, id: String(artifacts.length).repeat(64) } })
      case '/v1/template':
        templateBindings.push(JSON.parse(payload.document).inputs[0].contract.definition.artifact)
        rules.push(JSON.parse(payload.document).packets.rules)
        return Response.json({ template: { document: payload.document, type: 'proof', id: String(templateBindings.length).repeat(64), status: 'active' } })
      case '/v1/delegation': {
        const id = Number(payload.templateId[0])
        const watch = watches[id - 1]
        return Response.json({ delegation: { id: String(id), templateId: payload.templateId, status: 'active',
          inputs: [{ name: 'funds', script: hex.encode(watch.pkScript), address: watch.address }] } })
      }
      default:
        throw new Error('Unexpected Executor API request')
    }
  }
  const urls = { adminUrl: 'http://admin.invalid', publicUrl: 'http://executor.invalid' }
  const mockFetch = jest.spyOn(globalThis, 'fetch').mockImplementation(fetcher)
  const result = await registerBeaconRenewals(client, descriptor, urls).finally(() => mockFetch.mockRestore())
  return { artifacts, hashes, rules, templateBindings, result }
}

it('pins the deployed Arcade script addresses and registers their renewal templates', async () => {
  const { client, descriptor } = await fixture()
  const member = createPoolFreshInput(client, descriptor)
  const order = beaconOrderContract(client, descriptor)
  const vault = createPoolGameVault(client, descriptor)
  expect(hex.encode(vault.pkScript)).toBe('51200be3e14458fd6454f05f2dd3b471795e0ef4f751e5c777efc082a03447419ff1')
  expect(hex.encode(member.pkScript)).toBe('5120140ef2cb29eb0a2b9573fe62ca2dfbe979a27ac225eb1f11a68941c4172201c8')
  expect(hex.encode(order.pkScript)).toBe('51206d90dea51577a38fc06ee173896ea47176514c6d811185d9552fe48c08090a73')
  const watches = [vault, vault, order, member]
  const { artifacts, templateBindings, result } = await renewals(client, descriptor, watches)
  expect(artifacts).toEqual(['BeaconArcade', 'BeaconOrder', 'BeaconMember'])
  expect(templateBindings).toEqual(['1', '1', '2', '3'].map(id => id.repeat(64)))
  expect([result.idle.address, result.funded.address, result.orders?.address, result.members?.address]).toEqual(watches.map(watch => watch.address))
})

it('registers one treasury, one LP order and four independent Elastic game scripts', async () => {
  const { client, descriptor } = await fixture()
  const [bank, ...games] = elasticDescriptors({ ...descriptor,
    shareAssetId: asset.AssetId.create('01'.repeat(32), 1).toString(),
    beacon: { ...descriptor.beacon, directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1,
      atomicLiquidity: 1, admissionProof: 1, drand: 'evmnet' },
  })
  expect(() => elasticDescriptors({ ...bank, controlAssetId: bank.shareAssetId })).toThrow()
  expect(() => elasticDescriptors({ ...bank, controlAssetId: asset.AssetId.create('02'.repeat(32), 2).toString() })).toThrow()
  const treasury = createPoolGameVault(client, bank), lp = liquidityOrderContract(client, bank)
  const main = await renewals(client, bank, [treasury, lp])
  expect(main.artifacts).toEqual(['BeaconElasticBank', 'BeaconElasticLiquidity'])
  expect(main.result.idle.address).toBe(treasury.address)
  expect(main.result.liquidity?.address).toBe(lp.address)
  expect(main.result.members).toBeUndefined()
  expect(main.result.orders).toBeUndefined()
  expect(games).toHaveLength(4)
  const addresses = new Set([treasury.address, lp.address])
  for (const game of games) {
    const slot = createPoolGameVault(client, game)
    const { artifacts, result } = await renewals(client, game, [slot, slot])
    expect(artifacts).toEqual(['BeaconElasticGame'])
    expect([result.idle.address, result.funded.address]).toEqual([slot.address, slot.address])
    expect(result.liquidity).toBeUndefined()
    expect(result.members).toBeUndefined()
    expect(result.orders).toBeUndefined()
    addresses.add(slot.address)
  }
  expect(addresses.size).toBe(6)
})

it('guards carry renewals separately from idle and single-ticket renewals on all five controls', async () => {
  const { client, descriptor } = await fixture()
  const [bank, ...games] = elasticDescriptors({ ...descriptor,
    shareAssetId: asset.AssetId.create('01'.repeat(32), 1).toString(),
    beacon: { ...descriptor.beacon, directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1,
      atomicLiquidity: 1, admissionProof: 1, drand: 'evmnet', partialFill: 1 },
  })
  for (const lane of [bank, ...games]) {
    const vault = createPoolGameVault(client, lane)
    const treasury = lane === bank
    const third = treasury ? liquidityOrderContract(client, bank) : vault
    const { result, rules, hashes } = await renewals(client, lane, [vault, vault, third])
    const carry = rules[Number(result.carried!.id) - 1]
    expect(result.carried?.address).toBe(vault.address)
    expect(carry.map(rule => rule.type)).toEqual([32, 33, 34, 35, 47])
    expect(carry[2].data).toContain('0x01000000 OP_EQUALVERIFY')
    expect(carry[3].data).toContain('0x00 OP_EQUALVERIFY')
    expect(carry[4].action).toBe('copy')
    for (const watch of [result.idle, result.funded]) {
      expect(rules[Number(watch.id) - 1][2].data).toContain('0x00000000 OP_EQUALVERIFY')
    }
    if (treasury) {
      expect(hashes[1]).toBe(partialLiquidityArtifact.codeHash)
      expect(rules[2]).toEqual([{ type: 46, action: 'copy', from: 'funds' }])
    } else {
      expect(vault.args['controlId.gidx']).toBe(BigInt(games.indexOf(lane) + 2))
      expect(rules[Number(result.funded.id) - 1].map(rule => rule.type)).toEqual([32, 33, 34, 35, 36, 37])
    }
  }
})
