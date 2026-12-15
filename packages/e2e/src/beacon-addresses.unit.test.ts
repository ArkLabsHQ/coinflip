import { arkade, asset, networks, SingleKey } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { beaconOrderContract } from 'arkade-coinflip/dist/beacon-vault'
import { registerBeaconRenewals } from 'arkade-coinflip/dist/beacon-executor'
import { liquidityOrderContract } from 'arkade-coinflip/dist/liquidity-input'
import { createPoolFreshInput, createPoolGameVault, elasticDescriptors, pairedDescriptors, type PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault'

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
        return Response.json({ artifact: { document: payload.document, id: String(artifacts.length).repeat(64) } })
      case '/v1/template':
        templateBindings.push(JSON.parse(payload.document).inputs[0].contract.definition.artifact)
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
  return { artifacts, templateBindings, result }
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

it('registers one treasury, one LP order and four independent elastic Direct game scripts', async () => {
  const { client, descriptor } = await fixture()
  const [bank, ...games] = elasticDescriptors({ ...descriptor,
    shareAssetId: asset.AssetId.create('01'.repeat(32), 1).toString(),
    beacon: { ...descriptor.beacon, directAdmission: 1, pairedDirect: 1, fastSettlement: 1, elasticDirect: 1,
      atomicLiquidity: 1, admissionProof: 1, drand: 'evmnet' },
  })
  expect(() => pairedDescriptors(bank)).toThrow()
  expect(() => elasticDescriptors({ ...bank, controlAssetId: bank.shareAssetId })).toThrow()
  expect(() => elasticDescriptors({ ...bank, controlAssetId: asset.AssetId.create('02'.repeat(32), 2).toString() })).toThrow()
  const treasury = createPoolGameVault(client, bank), lp = liquidityOrderContract(client, bank)
  const main = await renewals(client, bank, [treasury, lp])
  expect(main.artifacts).toEqual(['BeaconElasticBank', 'BeaconElasticLiquidity'])
  expect(main.result.liquidity?.address).toBe(lp.address)
  const addresses = new Set([treasury.address, lp.address])
  for (const game of games) {
    const slot = createPoolGameVault(client, game)
    const { artifacts, result } = await renewals(client, game, [slot, slot])
    expect(artifacts).toEqual(['BeaconElasticGame'])
    expect([result.idle.address, result.funded.address]).toEqual([slot.address, slot.address])
    expect(result.liquidity).toBeUndefined()
    addresses.add(slot.address)
  }
  expect(addresses.size).toBe(6)
})

it('registers both Direct vaults and registers their shared liquidity renewal once', async () => {
  const { client, descriptor } = await fixture()
  const [main, peer] = pairedDescriptors({ ...descriptor,
    shareAssetId: asset.AssetId.create('01'.repeat(32), 1).toString(),
    beacon: { ...descriptor.beacon, directAdmission: 1, pairedDirect: 1, atomicLiquidity: 1, admissionProof: 1, drand: 'evmnet' },
  })
  const first = createPoolGameVault(client, main), second = createPoolGameVault(client, peer)
  const lp = liquidityOrderContract(client, main)
  const primary = await renewals(client, main, [first, first, lp])
  const secondary = await renewals(client, peer, [second, second])
  expect(first.address).not.toBe(second.address)
  expect(primary.artifacts).toEqual(['BeaconArcadePaired', 'BeaconPairedLiquidity'])
  expect(secondary.artifacts).toEqual(['BeaconArcadePaired'])
  expect(primary.result.liquidity?.address).toBe(lp.address)
  expect(secondary.result.liquidity).toBeUndefined()
  for (const { result } of [primary, secondary]) {
    expect(result.members).toBeUndefined()
    expect(result.orders).toBeUndefined()
  }
})
