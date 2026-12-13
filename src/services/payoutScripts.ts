import { ArkAddress, DefaultContractHandler, DelegateContractHandler, ExecutorContractHandler, type Wallet } from '@arkade-os/sdk'
import { hex } from '@scure/base'

export async function ownedPayoutScripts(wallet: Wallet) {
  const scripts = new Set([wallet.defaultContractScript, hex.encode(ArkAddress.decode(await wallet.getAddress()).pkScript)])
  const pubKey = hex.encode(await wallet.identity.xOnlyPublicKey())
  const manager = await wallet.getContractManager()
  const contracts = await manager.getContracts({ type: ['default', 'delegate', 'executor'] })
  for (const { type, params } of contracts) {
    try {
      if (type === 'executor') {
        if (params.template === 'renewal' && params.owner?.slice(2) === pubKey) {
          scripts.add(hex.encode(ExecutorContractHandler.createScript(params).pkScript))
        }
      } else if (params.pubKey === pubKey && (type === 'default' || type === 'delegate')) {
        const handler = type === 'default' ? DefaultContractHandler : DelegateContractHandler
        scripts.add(hex.encode(handler.createScript(params).pkScript))
      }
    } catch { /* Skip local contract records that cannot be reconstructed. */ }
  }
  return scripts
}
