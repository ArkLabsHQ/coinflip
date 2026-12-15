# Coinflip contracts

## Beacon

On MutinyNet, Elastic uses one [treasury](beacon_elastic_bank.ark), four [game vaults](beacon_elastic_game.ark) and one LP token. A split or merge spends the treasury and one idle game control. The intake key authorizes allocating equity to a game. Anyone can submit a valid merge returning idle equity. Each game admits and settles independently with the pinned drand evmnet key. [evmnet_check.ark](evmnet_check.ark) verifies a published proof with the same BN254 pairing.

An [Elastic liquidity order](beacon_elastic_liquidity.ark) fixes the LP destination, minimum, amount, deadline and pricing method. Standard fills require all games parked. A partial cash-only withdrawal uses the treasury balance and relinquishes claims on funds still in games. The last withdrawal also consumes the four parked game outputs, burns all controls and shares and returns 1,650 reserve sats to the designated operator output.

### Earlier vaults

CoinFlip accepts only withdrawals on the earlier Direct pair. Its [paired liquidity order](beacon_paired_liquidity.ark) fixes the LP’s payout destination, requested amount, minimum return and deadline. In an ordinary fill, inputs 0 and 2 spend the idle control outputs and input 1 spends the order. The continued vaults use outputs 0 and 2, and the LP receives output 1. Both vault scripts enforce the same share supply and balanced split of the new equity. A final fill sends all equity and the LP order’s carrier to output 1, returns both vault carriers in output 0 and burns both controls and the last shares.

Earlier contracts include the [evmnet batch vault](beacon_arcade_evmnet.ark) and the original Quicknet vaults. Setting both `beacon.admissionProof` and `beacon.atomicLiquidity` to `1` on a Quicknet descriptor selects [atomic LP batches](../docs/BEACON.md#atomic-liquidity-and-wager-admission) in `beacon_arcade_atomic.ark`, `beacon_wager.ark` and `beacon_liquidity.ark`. The admission path verifies a fixed published signature, and settlement verifies the selected future round. Earlier vaults still use their original code hashes. The mixed-batch vault defines the game rules and exposure cap and uses these Arkade sources from `@arkade-os/spellbook`.

| Package path | Purpose |
| --- | --- |
| `lib/token_vault.ark` | Owner-authorized liquidity changes and share accounting |
| `lib/beacon_batch.ark` | Control asset continuity and state preservation across renewal |
| `lib/evmnet.ark` or `lib/quicknet.ark` | BLS proof verification for the round recorded at admission |
| `contracts/beacon_member.ark` | Owner-authorized staged wallet inputs |
| `contracts/beacon_order.ark` | Independent funded tickets and refunds after the deadline |

### Admission and settlement

`quicknet_check.ark` tests a published Quicknet signature on a separate, fixed-return output. Both paths pay the entire value to the same script. Only the checked path may publish packet 45. See the [MutinyNet compatibility check](../docs/BEACON.md#mutinynet-compatibility-check).

The same Arkade operator key authorizes script execution and cosigns spends. Direct programs add the pool wallet’s intake signature to the `direct` leaf. That leaf spends one idle vault together with fully signed player inputs and commits one ticket. See the [Direct transaction layout and signing rules](../docs/BEACON.md#direct-wager-admission).

[Elastic](beacon_elastic_game.ark) and [BeaconArcadeFast](beacon_arcade_fast.ark) support one-call settlement. Both settlement leaves verify the proof for the round stored on the funded vault, enforce exact winner payments and return the remainder to the same vault with its control token. The public leaf is available to any keeper. The fast leaf uses the pool intake key to presign the checkpoint so Arkade can finalize in the submit call.

```mermaid
flowchart LR
  Funded["Funded vault with one ticket and control token"] --> Public["settle<br/>Arkade operator"]
  Funded --> Fast["settleFast<br/>Intake key and Arkade operator"]
  Public --> Check{"Recorded round proof and exact payouts"}
  Fast --> Check
  Check -->|Valid proof and outputs| Idle["Same vault and control token<br/>Remaining sats"]
  Check -->|Valid proof and outputs| Winner["Winner payout when due"]
  Check -->|Wrong proof or payment| Reject["Spend refused"]
  Plain["Separate transfer to the vault address"] --> NoControl["No control token<br/>Outside the pool"]
```

The diagram shows the mixed-batch flow used by earlier vaults.

```mermaid
flowchart LR
  Wallet --> Order[Stake and fixed payout]
  Order -->|Deadline before admission| Return[Full stake to owner]
  Order -->|1 to 6 orders| Check{Beacon support}
  Check -->|Rejected| Order
  Check -->|Verified| Join[Admit future round]
  Vault[Idle control head] --> Join
  Join --> Funded[Control head plus stakes]
  Funded -->|One drand proof| Settle
  Settle --> Winners[Exact winner payments]
  Settle --> Vault
  Vault -->|Deposit or burn shares| LP[Authenticated member]
  LP --> Vault
  Funded -->|Renew preserving tickets| Funded
  Vault -->|Renew preserving supply| Vault
```

Run `npm ci --include=dev` before compiling so the pinned Spellbook archive is available in `node_modules`. `BEACON_ARKADEC_SOURCE` may point to a clean checkout of the pinned 0.3 compiler. The [build script](../scripts/compile-contracts.mjs) pins the compiler revision. Run `npm run contracts:check` to reproduce the Arcade vault, order and member programs.
