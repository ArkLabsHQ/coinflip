import type { PoolGameSnapshot } from 'arkade-coinflip/dist/pool-game-vault.js'

export function elasticState(partialFill = false) {
  const genesis = 'ac'.repeat(32)
  const descriptor = { version: 1, name: 'Elastic', operatorUrl: 'http://localhost:7070',
    controlAssetId: genesis + '0000', shareAssetId: genesis + '0100', operatorPubkey: 'ab'.repeat(32),
    operatorPayoutPkScript: '5120' + 'ab'.repeat(32), operatorFeeBps: 0, minHouseEdgeBps: 100, maxStakeBps: 2000,
    network: 'regtest', bootstrapTxid: 'af'.repeat(32), checkpointPsbts: ['', ''] as [string, string],
    beacon: { games: 2, pairedDirect: 1, drand: 'evmnet', atomicLiquidity: 1, directAdmission: 1, admissionProof: 1,
      depositFeeBps: 50, withdrawalFeeBps: 75 },
  } as const
  const snapshot = { outpoint: { txid: 'bf'.repeat(32), vout: 0 }, navSats: '50000', supply: '90000000000',
    phase: 'idle', valueSats: '50330', readyForOperations: true, expiresAt: null, expiresAtHeight: null,
    admissionClosesAt: null, rescueOpensAt: null, requiredLifetimeSeconds: 6000, recoveryMarginSeconds: 2400 } as const
  const bank = { ...descriptor, beacon: { ...descriptor.beacon, elasticDirect: 1, fastSettlement: 1,
    ...(partialFill && { partialFill: 1 as const }) } } as const
  const game = (i: number, cash: number) => ({
    descriptor: { ...bank, controlAssetId: bank.shareAssetId.slice(0, 64) + '0' + (i + 2) + '00' },
    snapshot: { ...snapshot, navSats: String(cash), supply: '1000', valueSats: String(cash + 330),
      outpoint: cash ? { txid: (i + 1).toString().repeat(64), vout: 1 } : { txid: bank.bootstrapTxid, vout: i + 2 } } as PoolGameSnapshot,
    recent: [],
  })
  return { descriptor: bank, snapshot: { ...snapshot, activeCount: 3 }, recent: [],
    games: [game(0, 15_000), game(1, 0), game(2, 20_000), game(3, 5_000)] }
}
