import { arkade, asset, networks, SingleKey } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { beaconOrderContract } from 'arkade-coinflip/dist/beacon-vault'
import { registerBeaconRenewals } from 'arkade-coinflip/dist/beacon-executor'
import { createPoolFreshInput, createPoolGameVault, type PoolGameDescriptor } from 'arkade-coinflip/dist/pool-game-vault'

async function fixture() {
  const key = async (last: number) => {
    const bytes = new Uint8Array(32)
    bytes[31] = last
    return SingleKey.fromPrivateKey(bytes).xOnlyPublicKey()
  }
  const operator = await key(1), serverKey = await key(3)
  const client = {
    network: networks.regtest, operatorKey: serverKey, serverKey, emulatorKey: serverKey,
    operatorExitDelay: 1536n, serverExitDelay: 1536n,
  } as unknown as arkade.Arkade
  const descriptor = {
    controlAssetId: asset.AssetId.create('01'.repeat(32), 0).toString(),
    shareAssetId: asset.AssetId.create('02'.repeat(32), 1).toString(),
    operatorPubkey: hex.encode(operator), operatorPayoutPkScript: hex.encode(new Uint8Array([0x51, 0x20, ...operator])),
    operatorFeeBps: 100, maxStakeBps: 2000, minHouseEdgeBps: 100,
  } as PoolGameDescriptor
  return { client, descriptor }
}

it('preserves the historical pool and staging addresses when the SDK defaults to the operator key', async () => {
  const { client, descriptor } = await fixture()
  expect(hex.encode(createPoolFreshInput(client, descriptor).pkScript)).toBe('5120fd4bbea827905967b8409be48654918a5cc8aba04c8cfb7ba0f965ccd61e6790')
  expect(hex.encode(createPoolGameVault(client, descriptor).pkScript)).toBe('512002883b0cfc108c51780f2f0f206b8d7dcc13a9312a6609fac61a80bad72a2b47')
})

it.each([undefined, 2] as const)('registers renewal against the funded Beacon vault for games version %s', async games => {
  const { client, descriptor: base } = await fixture()
  const descriptor = { ...base, network: 'regtest', operatorFeeBps: 0,
    beacon: { depositFeeBps: 50, withdrawalFeeBps: 75, ...(games && { games }) } }
  const member = createPoolFreshInput(client, descriptor)
  const order = beaconOrderContract(client, descriptor)
  const vault = createPoolGameVault(client, descriptor)
  const historical = '512046eb5beb9986ecf9bc278936abe470f59439c6d523cc69a489830cae4ff4071e'
  if (games === 2) expect(hex.encode(vault.pkScript)).not.toBe(historical)
  else expect(hex.encode(vault.pkScript)).toBe(historical)
  expect(hex.encode(member.pkScript)).toBe('5120140ef2cb29eb0a2b9573fe62ca2dfbe979a27ac225eb1f11a68941c4172201c8')
  expect(hex.encode(order.pkScript)).toBe('51206d90dea51577a38fc06ee173896ea47176514c6d811185d9552fe48c08090a73')
  const artifacts: string[] = []
  const templateBindings: string[] = []
  const watches = [vault, vault, order, member]
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const payload = init?.body && JSON.parse(String(init.body))
    switch (url.pathname) {
      case '/v1/info':
        return Response.json({ network: 'regtest', operatorPubkey: hex.encode(client.operatorKey) })
      case '/v1/artifact':
        artifacts.push(JSON.parse(payload.document).contractName)
        return Response.json({ artifact: { id: String(artifacts.length).repeat(64) } })
      case '/v1/template':
        templateBindings.push(JSON.parse(payload.document).inputs[0].contract.definition.artifact)
        return Response.json({ template: { id: String(templateBindings.length).repeat(64), status: 'active' } })
      case '/v1/delegation': {
        const id = Number(payload.templateId[0])
        const watch = watches[id - 1]
        return Response.json({ delegation: { id: String(id), templateId: payload.templateId, status: 'active',
          inputs: [{ script: hex.encode(watch.pkScript), address: watch.address }] } })
      }
      default:
        throw new Error('Unexpected Executor API request')
    }
  }
  const urls = { adminUrl: 'http://admin.invalid', publicUrl: 'http://executor.invalid', fetch: fetcher }
  const result = await registerBeaconRenewals(client, descriptor, urls)
  expect(artifacts).toEqual(['BeaconMember', 'BeaconOrder', games === 2 ? 'BeaconArcade' : 'BeaconVault'])
  expect(templateBindings).toEqual(['3', '3', '2', '1'].map(id => id.repeat(64)))
  expect([result.idle.address, result.funded.address, result.orders.address, result.members.address]).toEqual(watches.map(watch => watch.address))
})
