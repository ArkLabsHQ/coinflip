# Mixed liquidity and wager accounting

The model starts with one idle vault, funded player orders, one funded deposit and one funded partial withdrawal. The LP orders have separate owners. A single atomic spend accepts an eligible subset of wagers with at most one LP input. An LP fill can also run alone. Settlement takes an independently selected subset of winning slots to cover all possible outcomes. The LP refund action represents an order whose expiry and spendability rules allow refund.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Idle : standalone LP fill
    Idle --> Funded : admit wagers and optional LP fill
    Funded --> Idle : settle wins and retain remaining equity
    Idle --> Idle : refund expired LP order independently
    Funded --> Funded : refund expired LP order independently
```

| Model action | Code |
| --- | --- |
| Fill | `contracts/beacon_arcade_atomic.ark` `applyOrder`, `liquidity`, `admit`. `packages/lib/src/beacon-vault.ts` `buildLiquidityFill`, `buildBeaconAdmission`. |
| Settle | `contracts/beacon_arcade_atomic.ark` `settle`. `packages/lib/src/beacon-vault.ts` `buildBeaconSettlement`. |
| Refund | `contracts/beacon_liquidity.ark` `refund`. `packages/lib/src/liquidity-input.ts` `refundLiquidityOrder`. |
| Exact liquidity and exposure | `packages/lib/src/liquidity-order.ts` `quoteLiquidityOrder`. `packages/lib/src/beacon-market.ts` `quoteBeaconBatch`. |
| Accounting | `packages/lib/src/pool-activity.ts` `readPoolActivity`. |

TLC explored 56 distinct states and generated 90 states with two tickets. A 500-sat coin bet and a 575-sat dice bet together exceed the opening vault’s 2,000-sat exposure budget. The 1,200-sat LP deposit raises the budget to 2,240 sats and makes the combined admission possible. Another check uses a four-ticket simulation with 20,000 runs, depth 100 and seed 1360. TLC checked 90,701 simulation states. The checks use the 50 and 75 basis point liquidity policies and 1% house edge.

| Fault injected | Counterexample assertion |
| --- | --- |
| Apply a mixed LP move without admitting its selected wagers | AtomicFill |
| Ignore the committed minimum return | MinReturn |
| Omit the pinned liquidity fee | ExactLiquidity |
| Skip the post-LP exposure check | CommittedExposure |
| Pay a winning player one sat above the committed prize | ExactPayout |
| Redirect the LP output | CommittedOwner |

The behavioral anchors for these checks are the mixed admission, wrong payee, slippage, replay and overexposure scenarios in [funded regtest](../../packages/e2e/src/beacon-mixed.test.ts) and the [Arcade suite](../../packages/e2e/src/beacon-arcade.test.ts). The TLC checks model the contract boundary. Inputs are already staged and distinct, share supply is scaled to a small fixture, there is no full retirement, and a successful settlement action assumes an operator can verify the proof. The model covers accounting safety during a serialized vault spend. Operator availability, expiry timing and end-to-end proof verification are outside this model.

Run with the `tla-model` skill’s runner.

```powershell
$runner = 'C:/Users/evilk/.codex/skills/tla-model/scripts/tla.mjs'
node $runner check spec/tla/LiquidityBatch --coverage
node $runner trace spec/tla/LiquidityBatch --cfg spec/tla/LiquidityBatch_Exposure.cfg
node $runner sim spec/tla/LiquidityBatch --cfg spec/tla/LiquidityBatch_Sim.cfg --num 20000 --depth 100 --seed 1360
```
