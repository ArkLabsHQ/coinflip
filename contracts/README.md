# Coinflip contracts

## Beacon

New MutinyNet pools pin `beacon.drand = "evmnet"` with checked admission and atomic liquidity in [beacon_arcade_evmnet.ark](beacon_arcade_evmnet.ark). [evmnet_check.ark](evmnet_check.ark) tests the fixed-return path with the same BN254 pairing. Earlier vaults remain bound to Quicknet. Setting both `beacon.admissionProof` and `beacon.atomicLiquidity` to `1` at creation selects [atomic LP batches](../docs/BEACON.md#atomic-liquidity-and-wager-admission). The new programs are `beacon_arcade_atomic.ark`, `beacon_wager.ark` and `beacon_liquidity.ark`. Existing contracts keep their original code hashes. Its admission path verifies a fixed, published Quicknet signature before accepting the batch. The settlement path separately verifies the selected future round. The original `beacon_arcade.ark` remains pinned for existing vaults. Each version implements [six games in one batch](../docs/ARCADE.md) with a shared exposure limit. The vault defines game selection, admission, payout and exposure checks. It uses these Arkade sources from `@arkade-os/spellbook`.

| Package path | Purpose |
| --- | --- |
| `lib/token_vault.ark` | Owner-authorized liquidity changes and share accounting |
| `lib/beacon_batch.ark` | Control asset continuity and state preservation across renewal |
| `lib/evmnet.ark` or `lib/quicknet.ark` | BLS proof verification for the round recorded at admission |
| `contracts/beacon_member.ark` | Owner-authorized staged wallet inputs |
| `contracts/beacon_order.ark` | Independent funded tickets and refunds after the deadline |

`quicknet_check.ark` tests a published Quicknet signature on a separate, fixed-return output. Both paths pay the entire value to the same script. Only the checked path may publish packet 45. See the [MutinyNet compatibility check](../docs/BEACON.md#mutinynet-compatibility-check).

The same Arkade operator key authorizes script execution and cosigns spends. The optional [Direct program](beacon_arcade_direct.ark) adds the pool wallet’s intake signature to its `direct` leaf. That leaf spends an idle vault together with fully signed player inputs, commits one ticket and preserves the staged, liquidity, renewal and settlement paths. See the [Direct transaction layout and signing rules](../docs/BEACON.md#direct-wager-admission).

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
