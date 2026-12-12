import { arkade, resolveEmulatorPubkey, toXOnly } from '@arkade-os/sdk'
import { hex } from '@scure/base'

export function legacyEmulatorKey(client: arkade.Arkade): Uint8Array {
  const { emulatorKey } = client
  if (emulatorKey && hex.encode(toXOnly(emulatorKey)) !== hex.encode(toXOnly(client.serverKey))) return emulatorKey
  return hex.decode(resolveEmulatorPubkey(client.network))
}

export function legacyProgramWithContinuation(artifact: arkade.CompilerArtifact, name: string, args: readonly string[]): arkade.Program {
  const field = ['contract', name, ...args.map(arg => arg.replaceAll('.', '_'))].join('_')
  const placeholder = `<CONTRACT:${name}(${args.map(arg => `<${arg}>`).join(',')})>`
  // These historical programs bind the child script through a constructor field.
  return arkade.programFromArtifact({
    ...artifact,
    constructorInputs: [...artifact.constructorInputs, { name: field, type: 'bytes32' }],
    functions: artifact.functions.map(group => group.arkade ? {
      ...group,
      arkade: { ...group.arkade, asm: group.arkade.asm.map(token => token === placeholder ? `<${field}>` : token) },
    } : group),
  }, { singleOperatorKey: false })
}
