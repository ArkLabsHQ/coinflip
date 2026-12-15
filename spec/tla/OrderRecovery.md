# Order recovery

One wallet saves an immutable funding transaction before submitting it. Two readers can overlap with a wallet resume and with each other. The operator can index the funding before the wallet receives an acknowledgment. A keeper can admit a wager, execute a liquidity fill, or return an unfilled expired order independently of the browser. The funded vault and its accounting are modeled separately.

```mermaid
stateDiagram-v2
    [*] --> Saved: Wallet signs and saves funding
    Saved --> Unknown: Persist submission intent then send
    Saved --> [*]: Discard after deadline if unsent
    Unknown --> Unknown: Resume the same transaction or saved checkpoints
    Unknown --> Funded: Operator indexes exact funding
    Funded --> Admitted: Timely wager joins a batch
    Admitted --> Paid: Verified draw settles
    Funded --> Paid: Timely liquidity fill pays atomically
    Funded --> Collect: Timely withdrawal returns cash and shares
    Funded --> Refunded: Deadline passes and refund consumes the request
    Paid --> [*]: Verify payment and compare current journal
    Refunded --> [*]: Verify return and compare current journal
    Collect --> [*]: Verify fill and explicitly collect sats
```

The model tracks journal state separately from network state. A browser restart drops in-flight observations and leaves the submitted transaction recoverable. The model compresses retries that reuse the same funding transaction into a single identity and treats the final wallet-only split of shares and sats as one action. Contract script execution, signature semantics, balances, activation, Executor renewal and operator identity are external to this model. A trusted receipt classification abstracts exact checkpoint and output verification. Missing and inconsistent observations remain possible.

## Checked properties

| Property | Meaning |
| --- | --- |
| `ExactReplay` | All submission attempts for the same saved order reuse the same transaction identity. |
| `FillBeforeExpiry` | A fill cannot consume a request past its deadline. |
| `ExactEvidenceBeforeClear` | A receipt check cannot erase the journal or enable cash collection on missing or inconsistent evidence. |
| `FreshObservationBeforeClear` | A delayed read cannot alter a journal that advanced while the read was in flight. |
| `PreserveRecoverableOrder` | Unknown, funded, and admitted transactions retain the journal needed to recover them. |
| `RefundIndependent` | An unfilled expired request eventually refunds even if the vault remains blocked, assuming an available fair refund executor and advancing time. |

A shared settlement outage can keep an already-admitted wager pending. The refund property covers unfilled orders only. An unknown submission with no eventual response or indexing evidence is retained. The model does not assume a browser can infer from silence that the operator never saw the transaction.

## Counterexamples

| Disabled guard | Observed failure |
| --- | --- |
| Exact replay | A saved transaction is dispatched and the retry sends another transaction identity. |
| Expiry | The clock reaches the deadline and a late fill still consumes the funded request. |
| Evidence | The wallet records completion from an unverified index observation. |
| Journal comparison | Both readers observe the same verified payout. The first records it and clears the journal. The second applies its stale observation after the journal changed. |
| Refund independence | The vault is blocked when the unfilled request expires. The refund is disabled forever even though time and refund scheduling meet their fairness conditions. |

The [funded Elastic wallet scenario](../../src/services/beaconQueuedLiquidity.live.spec.ts) follows an LP order through a deposit, reconnect and redemption. The [mixed batch scenario](../../packages/e2e/src/beacon-mixed.test.ts) exercises refunds in the separate queue model. Elastic wagers have no unfilled wager order. Funding and admission share the same transaction. The model also checks interleavings beyond the integration scenarios.


TLC 2.19 exhausted 305,008 distinct states in the two-order, two-observer configuration. All five single-guard variations produced their expected counterexamples. A wider run with three orders, four observers and seed 41 completed 20,000 random walks of depth 100 and checked 2,000,206 states.

Run these commands from the repository root with the installed TLA+ skill.

```powershell
$runner = 'C:/Users/evilk/.codex/skills/tla-model/scripts/tla.mjs'
node $runner check spec/tla/OrderRecovery --workers 2 --coverage
node $runner trace spec/tla/OrderRecovery --cfg OrderRecovery_Comparison.cfg
node $runner sim spec/tla/OrderRecovery --cfg OrderRecovery_Sim.cfg --num 20000 --depth 100 --seed 41
```
