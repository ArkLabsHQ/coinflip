import { validateTokenVaultFees, type TokenVaultFees } from './token-vault'

export const POOL_RESERVE_SATS = 330n
export const POOL_SHARE_UNITS_PER_SAT = 1_000_000n

export interface BeaconVaultPolicy extends TokenVaultFees {
  games: 2
}

export function validateBeaconVaultPolicy(policy: BeaconVaultPolicy): BeaconVaultPolicy {
  if (policy?.games !== 2) throw new Error('Unsupported Beacon games version')
  return { ...validateTokenVaultFees(policy), games: 2 }
}

export interface PoolBootstrapRequest {
  name: string
  initialNavSats: string
  operatorFeeBps?: 0
  minHouseEdgeBps?: number
  maxStakeBps?: number
  beacon: BeaconVaultPolicy
}
