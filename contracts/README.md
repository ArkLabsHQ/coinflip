# Coinflip contracts

## Beacon

On MutinyNet, Elastic uses one [treasury](https://github.com/arkade-os/ts-sdk/blob/07b40cbb944fb0130e6df13244560263f0085251/packages/spellbook/lib/beacon_elastic_partial_bank.ark), four [game vaults](beacon_elastic_partial_game.ark) and one LP token. A split or merge spends the treasury and one idle game control. The intake key authorizes allocating equity to a game. Anyone can submit a valid merge returning idle equity. Each game admits and settles independently with the pinned drand evmnet key. [evmnet_check.ark](evmnet_check.ark) verifies a published proof with the same BN254 pairing.

An [Elastic liquidity order](https://github.com/arkade-os/ts-sdk/blob/07b40cbb944fb0130e6df13244560263f0085251/packages/spellbook/lib/beacon_elastic_partial_liquidity.ark) fixes the LP destination, minimum, amount, deadline and pricing method. Partial withdrawals preserve all four game outputs while burning only shares the treasury can pay at full booked NAV. Deposits and final redemption require parked games. Final redemption burns all controls and shares and returns 1,650 reserve sats to the designated operator output.

### Admission and settlement

The [MutinyNet compatibility check](../docs/BEACON.md#mutinynet-compatibility-check) spends a separate test output through the evmnet verifier. The checked path and the refund path pay the same fixed destination. Only the checked path qualifies the pool for activation.

The same Arkade operator key authorizes script execution and cosigns spends. Game vaults require the pool wallet’s intake signature for the `direct` leaf. That leaf spends one idle vault together with fully signed player inputs and commits one ticket. See the [wager transaction layout and signing rules](../docs/BEACON.md#wager-admission).

[Elastic](beacon_elastic_partial_game.ark) supports one-call settlement. Both settlement leaves verify the proof for the round stored on the funded vault, enforce exact winner payments and return the remainder to the same vault with its control token. The public leaf is available to any keeper. The fast leaf uses the pool intake key to presign the checkpoint so Arkade can finalize in the submit call.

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

A delayed draw locks the funded game output to the committed round. The other three game controls are independent. Standard liquidity operations wait for every game to park, and an operator outage can affect all five outputs. See [liquidity pricing and recovery](../docs/TOKEN_VAULT.md).
Run `npm ci --include=dev` before compiling so the pinned Spellbook archive is available in `node_modules`. `BEACON_ARKADEC_SOURCE` may point to a clean checkout of the pinned 0.3 compiler. The [build script](../scripts/compile-contracts.mjs) pins the compiler revision. Run `npm run contracts:check` to reproduce the treasury, game and liquidity programs.
