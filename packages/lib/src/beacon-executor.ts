import { buildExecutorRenewalTemplate, type RenewalArtifact } from '@arkade-os/spellbook/renewal'
import { arkade, toXOnly } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import memberArtifact from './artifact/beacon_member.json'
import orderArtifact from './artifact/beacon_order.json'
import { beaconOrderContract } from './beacon-vault'
import { createPoolFreshInput, poolInputPolicy } from './fresh-pool-input'
import { beaconVaultArtifact, createPoolGameVault, type PoolGameDescriptor } from './pool-game-vault'

export interface BeaconExecutorConfig {
  publicUrl: string
  adminUrl: string
  fetch?: typeof globalThis.fetch
}

interface Registration {
  id: string
  address: string
  templateId: string
}

export async function registerBeaconRenewals(client: arkade.Arkade, descriptor: PoolGameDescriptor, config: BeaconExecutorConfig) {
  if (!descriptor.beacon) throw new Error('Expected a Beacon vault')
  const vaultArtifact = beaconVaultArtifact(descriptor.beacon)
  const fetcher = config.fetch ?? globalThis.fetch
  async function request<T>(base: string, path: string, body?: object): Promise<T> {
    const response = await fetcher(base.replace(/\/+$/, '') + path, {
      ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`Executor ${path} returned ${response.status}: ${(await response.text()).slice(0, 256)}`)
    return await response.json() as T
  }
  for (const url of new Set([config.publicUrl, config.adminUrl])) {
    const info = await request<{ operatorPubkey: string; network: string }>(url, '/v1/info')
    if (info.network !== descriptor.network || hex.encode(toXOnly(hex.decode(info.operatorPubkey))) !== hex.encode(client.operatorKey)) {
      throw new Error('Executor does not match the vault operator')
    }
  }
  async function registerArtifact(artifact: RenewalArtifact) {
    const response = await request<{ artifact: { id: string } }>(config.adminUrl, '/v1/artifact', { document: JSON.stringify(artifact) })
    if (!/^[a-f0-9]{64}$/.test(response.artifact?.id)) throw new Error('Executor returned an invalid artifact ID')
    return response.artifact.id
  }
  const member = createPoolFreshInput(client, descriptor)
  const order = beaconOrderContract(client, descriptor)
  const vault = createPoolGameVault(client, descriptor)
  const window = Math.max(7200, poolInputPolicy(client).recoveryMarginSeconds + 4800)
  const memberId = await registerArtifact(memberArtifact)
  const orderId = await registerArtifact(orderArtifact)
  const vaultId = await registerArtifact(vaultArtifact)

  async function register(artifact: RenewalArtifact, id: string, contract: arkade.ArkadeContract, packets: number[], phase?: 0 | 1): Promise<Registration> {
    const document = JSON.stringify(buildExecutorRenewalTemplate(artifact, id, contract.args, {
      beforeExpirySeconds: window, packetTypes: packets,
      packetGuard: phase === undefined ? undefined : { type: 35, value: Uint8Array.of(phase) },
    }))
    const { template } = await request<{ template: { id: string; status: string } }>(config.adminUrl, '/v1/template', { document })
    if (!/^[a-f0-9]{64}$/.test(template?.id) || template.status !== 'active') throw new Error('Executor renewal template is unavailable')
    const { delegation } = await request<{
      delegation: { id: string; templateId: string; status: string; inputs: { address: string; script: string }[] }
    }>(config.publicUrl, '/v1/delegation', { templateId: template.id, variables: {}, expiresAt: '0' })
    const input = delegation?.inputs?.[0]
    if (!/^\d+$/.test(delegation?.id) || delegation.templateId !== template.id || delegation.status !== 'active' ||
      delegation.inputs.length !== 1 || input.address !== contract.address || input.script !== hex.encode(contract.pkScript)) {
      throw new Error('Executor returned a different renewal contract')
    }
    return { id: delegation.id, address: input.address, templateId: template.id }
  }
  const funded = await register(vaultArtifact, vaultId, vault, [32, 33, 34, 35, 36, 37], 1)
  const idle = await register(vaultArtifact, vaultId, vault, [32, 33, 34, 35], 0)
  const orders = await register(orderArtifact, orderId, order, [44])
  const members = await register(memberArtifact, memberId, member, [42, 43])
  return { idle, funded, orders, members }
}
