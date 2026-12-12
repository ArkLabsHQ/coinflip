import { schnorr } from '@noble/curves/secp256k1.js'
import { hex } from '@scure/base'
import { bech32 } from 'bech32'
import { deriveKeyFromMnemonic, generateMnemonicPhrase, isMnemonic, normalizeMnemonic } from './mnemonic'

export interface WalletKeys {
  privateKey: string
  publicKey: string
  mnemonic: string | null
}

function keyPair(privateKey: string, mnemonic: string | null): WalletKeys {
  const publicKey = hex.encode(schnorr.getPublicKey(hex.decode(privateKey)))
  return { privateKey, publicKey, mnemonic }
}

export function createWalletKeys(): WalletKeys {
  const mnemonic = generateMnemonicPhrase()
  return keyPair(deriveKeyFromMnemonic(mnemonic), mnemonic)
}

export function restoreWalletKeys(input: string): WalletKeys {
  if (isMnemonic(input)) return keyPair(deriveKeyFromMnemonic(input), normalizeMnemonic(input))
  if (input.startsWith('nsec')) {
    const { prefix, words } = bech32.decode(input, 1023)
    if (prefix !== 'nsec') throw new Error('Invalid nsec key')
    return keyPair(hex.encode(new Uint8Array(bech32.fromWords(words))), null)
  }
  if (input.length !== 64) throw new Error('Invalid key length')
  return keyPair(input, null)
}
