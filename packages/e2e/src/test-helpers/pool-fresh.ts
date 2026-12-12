import { base64, hex } from '@scure/base'
import type { arkade, NormalizedExtendedVirtualCoin } from '@arkade-os/sdk'
import {
  buildPoolFreshStage, createPoolFreshInput, readPoolFreshInput,
  type PoolFreshAuthorization, type PoolFreshInput, type PoolGameDescriptor,
} from 'arkade-coinflip/dist/pool-game-vault'
import { signCheckpointsByOutpoint } from './checkpoint-signers'

export async function stagePoolTestInput(client: arkade.Arkade, descriptor: PoolGameDescriptor,
  member: NormalizedExtendedVirtualCoin,
  authorization: PoolFreshAuthorization = { validUntil: Math.floor(Date.now() / 1000) + 120, minTTL: 6000 },
): Promise<{ coin: PoolFreshInput; authorization: PoolFreshAuthorization }> {
  const { identity, arkProvider } = client
  if (!identity || !client.indexer || !arkProvider.submitTx || !arkProvider.finalizeTx) throw new Error('Pool staging requires a signed operator connection')
  const script = member.script ? hex.decode(member.script) : undefined
  if (!script) throw new Error('Pool staging source has no wallet script')
  const built = buildPoolFreshStage(client, descriptor, member, await identity.xOnlyPublicKey(), script, authorization)
  const signed = await identity.sign(built.arkTx)
  const submitted = await arkProvider.submitTx(base64.encode(signed.toPSBT()), built.checkpoints.map(tx => base64.encode(tx.toPSBT())))
  const checkpoints = await signCheckpointsByOutpoint(submitted.signedCheckpointTxs, built.checkpoints.map(checkpoint => ({ checkpoint, identity })))
  await arkProvider.finalizeTx(submitted.arkTxid, checkpoints)
  const gate = createPoolFreshInput(client, descriptor), deadline = Date.now() + 30_000
  for (;;) {
    try { return { coin: await readPoolFreshInput(gate, descriptor, { txid: submitted.arkTxid, vout: 0 }, client.indexer), authorization } }
    catch (error) { if (Date.now() >= deadline) throw error; await new Promise(resolve => setTimeout(resolve, 100)) }
  }
}
