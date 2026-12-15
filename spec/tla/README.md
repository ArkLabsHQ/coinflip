# CoinFlip pool safety and progress

A player can go offline after staging an order. No second signature from that player is needed to admit, settle or refund the order. A funded batch still consumes the only control output of its vault. If the settlement verifier remains unavailable forever, that vault cannot progress safely. A keeper must retain its round, renew the output and retry. A separate checked vault can proceed when its verifier works. Multiple vaults still share that external dependency.

## Reproduce the checks

Run `npm run test:models` with Node 22+ and Java 21. It runs the same checks as the **Pool model checks** CI job. The runner checks the SHA-256 of TLC 1.7.4 from the local cache, `TLA_JAR` or the official release download. It rejects missing expected failures, unexpected failures, unexercised actions and timeouts. Simulation configurations are separate.

| Finite model | Exhaustive states | What it checks |
| --- | ---: | --- |
| [CasinoProgress](CasinoProgress.tla) | 6,786 | Two workers, one outstanding round and a separate vault. Refuse an incompatible scheme before admission, skip a rejected input, refresh stale heads, keep draws fixed, verify before opening. |
| [OrderRecovery](OrderRecovery.md) | 305,008 | Wallet crash and resume, delayed acknowledgments, stale and incomplete index results, refund or fill, explicit withdrawal collection. |
| [LiquidityBatch](LiquidityBatch.md) | 56 | One LP and up to two wagers. Check minimum returns, fees, share supply, owner, exposure after the LP change and conservation across settlement. |
| [PairedDirect](PairedDirect.tla) | 137,097 | Two independent wagers with one share supply. Check exact-head signatures, deposits and withdrawals against combined equity, fee-free final redemption, and progress on the healthy lane when its peer is delayed. |
| [ElasticDirect](ElasticDirect.tla) | 90,623 | A treasury and four game vaults share one LP token. Check cash-only withdrawals during a stalled draw, idle merges, split limits, fees and final redemption. |
| [MixedScheduling](MixedScheduling.tla) | 10,860 | Two busy vaults or one paused vault. Protect an LP transfer and a displaced wager when a full mixed admission would exceed capacity or exposure. |
| [RefundScheduling](RefundScheduling.tla) | 35,016 | Either refund queue can keep working when the other stalls in discovery or submission. Restart preserves indexed priority for a manual turn. |
| [SourceDiscovery](SourceDiscovery.tla) | 116,736 | Independent queues recover a readable target despite persistent failures in both halves of a 32-row page. |
| [FinalizationScan](FinalizationScan.tla) | 6,296 | Revisit an accepted transaction during continuous arrivals, preserve capacity for other queues and stop at the first unvisited row. |
| [KeeperFinalize](KeeperFinalize.tla) | 13,245 | Losing an accepted transaction reply or a finalize request across restart. Keep signed checkpoints, resolve by indexed evidence and make progress with a stalled sibling. |
| [GenesisGate](GenesisGate.tla) | 366 | Interrupt a journal write, delay the index or invalidate the check. Keep one issuance plan and require a completed check before sending. |
| [ProofResume](ProofResume.tla) | 581,416 | Separate keeper restart from lazy hold loading. Check freshness and operator history across two vaults before manually resuming. |
| [AuditWindow](AuditWindow.tla) | 2,064 | Reject a restart audit spanning a registry restart, an incomplete history or an outdated compatibility check. |
| [ProofHistory](ProofHistory.tla) | 694 | Keep matched diagnostic evidence separate from the current attempt, the admission hold and renewal. Recheck the exact funded output after restart. |
| [RenewalEvidence](RenewalEvidence.tla) | 28 | Preserve committed renewals across index failure, expiry and delayed storage writes. |
| [RenewalTransport](RenewalTransport.tla) | 29 | Resume inspection despite a lost registration reply, event or iterator close. Protect the original reservation. |
| [RenewalGeneration](RenewalGeneration.tla) | 11 | A stale confirmation cannot release a newer renewal of the same coins. |
| [SignerWarning](SignerWarning.tla) | 20 | Report a single matching warning without treating it as proof of the serving peer. |
| [RenewalWindow](RenewalWindow.tla) | 345 | Executor handoff, unresolved registration, keeper priority and a conflicting renewal under a time-based expiry. |
| [PoolRenewal](PoolRenewal.tla) | 70 | Journal persistence, sponsor hold and competing claims on the same head. |
| [ReceiptRead](ReceiptRead.tla) | 532 | Preserve verified guest receipt evidence across failed and superseded reads. Return within the retry budget and keep a healthy lookup independent of one stalled order. |
| [RenewalSponsor](RenewalSponsor.md) | 254 | Bound discovery of a fee-paying coin. Ignore a late read, preserve prepared and newer claims, and let settlement run after an unprepared timeout. |
| [MaintenanceTurn](MaintenanceTurn.tla) | 3,648 | Give the keeper a turn after slow renewal scans or during a delayed recovery read. Keep renewal supervision independent of a stalled keeper. |
| [FinalizationCleanup](FinalizationCleanup.tla) | 104 | Reconcile an indexed row while other accepted transactions wait for operator information or finalization. |
| [PoolAvailability](PoolAvailability.tla) | 86 | Keep receipt lookup available through startup while requiring readiness for writes. |
| [WalletRecoveryRead](WalletRecoveryRead.tla) | 536 | Keep local recovery visible during wallet scans and reject stale network replies. |
| [TransferRevision](TransferRevision.tla) | 153 | Bind an LP action to the visible request and stage across a concurrent change or completion. |
| [WalletHoldReconcile](WalletHoldReconcile.tla) | 20 | Refresh local wallet reservations after another tab completes or replaces a signed request. |
| [WalletInputClaim](WalletInputClaim.tla) | 168 | Reserve overlapping wallet inputs once and let a disjoint deposit proceed despite a lost reply. |
| [WorkerConnect](WorkerConnect.tla) | 36,288 | Give each of four roles a connection retry despite a lost reply. Bound outstanding requests and discard obsolete replies. |

These are separate abstractions. The counts measure each model independently. TLC checks every reachable state at these bounds. It does not execute the VM, a relay, browser storage, the enclave or real-time scheduling. Cryptography, the authoritative index, valid signatures, the funding inputs and the approved bootstrap identity are inputs to these models. The six games share the same admission and settlement machinery. The accounting fixture uses coin and dice tickets, with all subsets of winners. Separate [game tests](../../packages/e2e/src/beacon-games.unit.test.ts) exercise the payout rules.

## Elastic Direct vaults

Run `npm run test:models -- ElasticDirect` to check this model and its eleven guard mutations. The treasury starts with 25,000 sats of equity and control 0. Asset 1 is the shared LP token. Each of the four parked game outputs holds one control (2–5) and a 330-sat reserve. Four 5,000-sat splits leave 5,000 sats in the treasury. Opening and closing capacity move equity without minting shares.

~~~mermaid
stateDiagram-v2
  state "Each game vault" as Game {
    [*] --> Parked
    Parked --> Idle: split at most half the treasury cash
    Idle --> Parked: merge all idle equity
    Idle --> Funded: accept stake and lock future draw
    Funded --> Funded: renew without changing ticket
    Funded --> Idle: verify proof and settle
  }
  state "LP request" as Order {
    [*] --> Queued
    Queued --> Draining: eligible at projected free cash
    Draining --> Draining: return idle equity one vault at a time
    Draining --> Paid: cash-only partial exit meets minimum
    Draining --> Filled: all parked for ordinary LP changes
    Filled --> Closed: final redemption burns all five controls
    Queued --> Refunded: deadline
    Draining --> Refunded: deadline
  }
~~~

The check allows four wagers in any order, including simultaneous pending draws, and one LP request. Control 2 may stay funded indefinitely. With one 5,000-sat allocation stuck and unchanged healthy balances, the other three merges free 20,000 sats. An LP explicitly burning 10% at that cash price gets 1,985 sats after a 15-sat fee. Those burned shares forgo any later return from the stuck vault. An ordinary redemption cannot silently take this discount.

Progress assumes eventual valid proofs on the three healthy vaults, fresh spendable outputs, a responsive operator and fair service for eligible requests. During a drain the model excludes sustained competing splits. Removing that priority or requiring the stuck vault to merge breaks cash progress. The check lets an order expire and refund independently, but never forces expiry to make progress pass. A higher minimum, a full-value exit or a final redemption can still require the missing draw. The wider simulation uses 16 wagers and checks safety only.

## Paired Direct vaults

Each vault can accept a wager, settle and renew independently. The router suggests an available vault without reserving it. Only a signed spend of a current head funds a wager. A shared LP transfer prices the share against both vaults' equity and spends both idle heads together. Without two idle heads, an unfilled transfer can be refunded after its deadline.

~~~mermaid
stateDiagram-v2
  state "Game on either vault" as Game {
    [*] --> Idle
    Idle --> Idle: hint leaves head available
    Idle --> Funded: signed spend of the current head
    Funded --> Funded: preserve round at renewal
    Funded --> Idle: keeper settles using the committed proof
  }
  state "One shared LP order" as LP {
    [*] --> Pending: fund request
    Pending --> Filled: current idle pair and live deadline
    Filled --> [*]: partial withdrawal or deposit updates both vaults
    Filled --> Closed: last LP redeems all combined equity
    Pending --> Refunded: deadline reached, independent of both heads
  }
~~~

The bounded check assumes that the operator and index eventually process valid operations on the healthy vault, and that its draw proofs arrive. The other vault may wait forever. The checked progress property allows final redemption to close the pool. LP fill availability still depends on both vaults becoming idle before the deadline. The [paired regtest](../../packages/e2e/src/paired-direct.test.ts) executes the actual contracts, including both concurrent admissions, proof settlement and LP transactions.

```mermaid
stateDiagram-v2
  [*] --> Staged: wallet saves exact funding
  Staged --> Refunded: unfilled after deadline
  Staged --> Deferred: participant refused
  Deferred --> Refunded: deadline
  Deferred --> Staged: retry same order
  Staged --> Checked: current indexed head
  Checked --> Staged: conflicting spend or unsupported proof
  Checked --> Funded: atomic LP change and wager admission
  Funded --> Funded: renewal preserves round and tickets
  Funded --> Held: proof rejected
  Held --> Held: renewal or retry same round
  Held --> Paid: verified settlement
  Funded --> Paid: verified settlement
  Paid --> Recorded: indexed receipts and reconciliation
  Refunded --> Recorded: exact indexed return
```

## What can still stall

**The original incident.** A verified Quicknet signature can meet an incompatible verifier. The `Outage` configuration leaves repair unavailable and violates eventual payment. A checked admission also cannot promise future verifier behavior. In `Regress`, TLC reached the following trace with all normal guards enabled.

| Step | Event |
| ---: | --- |
| 1 | Original batch funded. A separate checked vault has two requests. |
| 2 | Keeper reads the second vault. |
| 3 | One participant is refused and deferred. |
| 4 | Keeper reads again. |
| 5 | The remaining request passes the scheme check and funds. |
| 6 | The operator loses support for the scheme before settlement. |

The progress check assumes eventual access to each exact proof, eventual operator compatibility and a responsive index. A continuously enabled settlement and refresh must eventually run. A worker able to submit repeatedly must eventually get a turn. A healthy request represents continuing eligible demand, not a guarantee of inclusion for every finite-lived order. A failed pool's reconciliation gates new genesis and manual resumption. It cannot consume a sibling's control output. A recent compatibility check only covers the tested operation at its observed time.

**Stale reads.** With refresh disabled, two keepers read the same head, renewal replaces it, and neither can use its old plan. A proven replacement invalidates the plan. A timeout alone cannot release a submitted spend. [The regression](../../packages/e2e/src/beacon-submit.unit.test.ts) exercises two missing replies and a renewal before admitting the still-unspent ticket against a fresh head.

### When a full wager batch would exclude an LP

[MixedScheduling](MixedScheduling.tla) compares the original wager selection with the selection after repricing the first eligible transfer. A withdrawal can reduce the exposure budget. A deposit can use the space below the vault ceiling. In either case, always choosing the original full batch can starve the LP. Giving the LP every turn can starve a displaced player.

| Model | Keeper behavior |
| --- | --- |
| `Plan` | [Order discovery](../../packages/lib/src/beacon-vault.ts) retains at most the first 16 timely candidates and up to six later winners from the paged selection. [The scheduler](../../packages/lib/src/beacon-scheduling.ts) uses Spellbook to select at both equity levels. The mixed batch can shrink, grow or execute the LP transfer alone. |
| `Invalidate`, `Reject` | Recheck time, current head limits and reservations. The builder checks the LP quote and ticket budget. The operator must enforce the committed inputs and transaction. A failed proposal leaves the inputs in place. A held read can make an order temporarily invisible. |
| `Commit` | Compare the first eligible LP request only with tickets that would lose their place. An older displaced wager protects the ordinary selection. Otherwise the transfer can go ahead with any wagers that fit. |
| `Restart` | Discard an unfinished plan. A fresh keeper with the same eligible inputs reconstructs their priority from indexed creation time, transaction ID and output index. It needs no local turn counter. |

The five [matching test cases](../../packages/e2e/src/beacon-scheduling.unit.test.ts) scale the model’s 100 units to the 1,000,000-sat ceiling. They cover both limits, the LP-only case, a compatible transfer and an expanded batch. The [funded test](../../packages/e2e/src/beacon-mixed.test.ts) saturates exposure, verifies the withdrawal and first stake in one transaction, checks the other ticket remains unspent and follows both settlements. It also holds one queue read while a standalone LP transfer proceeds. In the reverse conflict, a fresh keeper admits the older wager, leaves the later withdrawal unspent and fills it using the updated equity after settlement.

The restart mutation has a six-state counterexample. An older LP request fills alone. A restart loses the displaced wager’s turn. The next keeper selects a newer LP request alone and leaves the same wager waiting. The other mutations cover either class always winning, a paused vault blocking its neighbor, ignoring new limits, committing a stale plan, ignoring the output index and letting a compatible older wager block an LP.

The liveness check uses two tickets and one LP request per ready vault. Replacement demand arrives behind the targets. It assumes readable eligible inputs, consistent index timestamps, stable budgets on ready turns, fair planning and completion, at most one restart and one failed proposal per vault, and settlement returning a ready vault to idle. One other vault can remain blocked forever. The model uses ranks for outpoint ties, including synthetic output indices. It does not cover expiry, missing timestamps, replacement outputs after renewal or arbitrary arrivals. A request outside the retained window may need another scan. The recovery and cleanup models address unfilled orders.

**Independent cleanup.** A keeper used to share one scan and four submissions across both refund queues. Four unresolved sends could leave the other queue waiting indefinitely. A manual recovery turn remembered whose turn was next only until restart. The four-state `Restart` counterexample restarts with both requests ready and returns a younger wager ahead of the older LP request. The [funded regression](../../packages/e2e/src/beacon-mixed.test.ts) delays the LP scan, refunds a wager, reconnects with a fresh keeper and verifies the older LP receives its original shares before the remaining wagers. None of those refunds spends the vault head.

**Automatic cleanup.** In [the service](../../packages/server/src/beacon/service.ts), each queue on a mixed vault has its own timer, client, read budget and scan. Both share input reservations with admission. The [scheduler tests](../../packages/e2e/src/beacon-api.unit.test.ts) hold one scan across fast foreground fills and stop/start while the other queue advances. The [retirement test](../../packages/e2e/src/beacon-retirement.test.ts) stalls one player lookup on a fully redeemed vault, observes the LP refund and then releases the original read to recover the player’s stake.

| Modeled action or fault | Implementation and limit |
| --- | --- |
| `Foreground`, `Pulse`, `Scan`, `Read` | One pulse represents an elapsed timer interval. `Clock` lets foreground fills continually reset the timer. `Cancel` discards a pending scan. `ScanIsolation` lets a stalled scan block its sibling. `Recovery` skips LP cleanup in recovery and retirement. |
| `LoseRead`, `Reject` | A failed read or known rejection costs one retry. `Page` loses the target on every scan. [Source discovery](SourceDiscovery.tla) separately models partial page failures. |
| `Send`, `Observe` | [Submission reservations](../../packages/lib/src/beacon-recovery.ts) hold at most two unresolved refunds per class. `Capacity` restores a shared four-slot budget and can fill it with one class. [Retry tests](../../packages/e2e/src/beacon-recovery.unit.test.ts) check both directions, release and shutdown. |
| `Stop`, `Start`, `Drain` | Stop and start preserve outstanding sends in one service. A manual [refund turn](../../packages/lib/src/beacon-vault.ts) compares both ready candidates by funding time, transaction ID and output index. `Fairness` prefers wagers and `Restart` resets the choice after restart. Drain ends the progress obligation and prevents new work. |

`BothServed` requires eventual service for the healthy queues unless the keeper drains. The exhaustive model allows one restart and one transient failure per class. The simulation allows three restarts and four failures per class. Each target is first in its eligible queue, with distinct inputs. Held sends in a permanently blocked queue stand for distinct requests. A healthy queue gets fair timer and scheduling turns, readable index data and eventual submission outcomes. The model omits elapsed time, settling an admitted wager, process loss of in-memory reservations and progress within a class whose own slots stay occupied. A shared operator or index outage can still stop both queues.

### When more than one source is unavailable

[Discovery](../../packages/lib/src/pool-transactions.ts) reads an ordinary page once. A failed page splits in half. If both halves fail, following only one side can hide a readable order forever. The reader reserves a different four-position window on each scan and retries only unresolved IDs in that window. It avoids retrying failed singletons. The [two-page test](../../packages/e2e/src/order-sources.unit.test.ts) covers concurrent reads, phase wrap and full outages. A [funded regression](../../packages/e2e/src/beacon-mixed.test.ts) refunds the middle of three tickets while the provider refuses both neighbours. Both remaining tickets recover once their sources are available again.

```mermaid
stateDiagram-v2
  Idle --> ScanReserved: BeginScan reserves one window per queue
  ScanReserved --> Idle: ReadCleanPage returns readable sources
  ScanReserved --> Idle: ReadSplitPage checks up to four positions
  ScanReserved --> Idle: DropRead leaves the order pending
```

The model has two queues, eight windows and up to two dropped responses. Either the page is clean or rows 1 and 17 stay unavailable. The target ranges across the readable positions. With fair scans and completed responses, both queues eventually discover the target. Sharing a cursor lets one queue repeatedly consume the other queue’s window. Disabling rotation or fallback also breaks progress. The other mutations check the probe budget, false acceptance and permanent loss of the index.

This guarantee concerns discovery alone. Admission and refunds still need their own checks. It assumes stable positions, recurring scans of that page and retained per-queue cursors. A restart or eviction from the 256-entry per-indexer cache resets that cursor. Ordering changes and early exits from selection can change which positions a scan reaches. The model abstracts bisection and does not specify a real-time deadline.

**Renewal.** Executor gets the first window. A clear watch permits fallback ten minutes later. Pending or unknown watches give way after another ten minutes. The keeper must re-read the same outpoint and expiry. The model allows a competing Executor completion between observation and claim. It assumes one final supervisor inspection and a response before cutoff, an available sponsor and a functioning renewal path. The `Late` and `Operator` configurations show expiry when those assumptions fail. A registered watch alone guarantees nothing. [Keeper tests](../../packages/e2e/src/beacon-api.unit.test.ts) exercise unresolved watches, restart and independent maintenance during blocked settlement.

### Following a refusal through restart and renewal

[ProofHistory](ProofHistory.tla) covers one funded round, one possible renewal and a process restart. The prior keeper lost the submission hashes and time interval on restart or any later transient failure. The [repository](../../packages/server/src/beacon/rejection-history.ts) now holds one compact trace per lane. [The service](../../packages/server/src/beacon/service.ts) only asks for it on the current funded outpoint and round.

| Model | Evidence in the implementation |
| --- | --- |
| `Reject`, `Transient`, `Restart` | [Lane storage](../../packages/e2e/src/lane-storage.unit.test.ts) checks matched attempts, duplicate windows, changed bytes and invalid rows. [The API](../../packages/e2e/src/beacon-api.unit.test.ts) checks restart, a later transport failure and missing diagnostic storage. `CurrentIssue` models the volatile detailed rejection on the latest attempt. The separate persisted attempt summary can restore a UI status without a live trace. |
| `Renew`, `VisibleAt` | The same round can move to a new transaction. A history lookup must match the queried outpoint and round. The original batch hold survives. The [operator console](../../scripts/test-pool-setup.mjs) tests that moving to a different outpoint or going idle hides the trace. |
| `Settle`, `IndexReceipt`, `IndexSuccessor`, `Release` | The [funded six-game test](../../packages/e2e/src/beacon-arcade.test.ts) checks a captured refusal against the provider arguments, restores the stored trace on a new keeper and continues on an independent vault. Only verified indexed recovery may clear the failed batch. |

The model assumes durable admission holds, fair renewal when needed, and independent eventual receipt and successor visibility after settlement. It checks renewal even when the verifier never returns. Settlement progress requires verifier recovery. Diagnostic writes can be permanently unavailable. The nine mutations cover wrong-head or idle display, losing evidence, accepting unmatched data, misreporting a saved trace as current, clearing a hold prematurely, and tying progress to a working diagnostic store or verifier. It abstracts the actual signatures, counter arithmetic, wall-clock expiry and availability of renewal inputs.

### Keeper finalization after a lost reply

[KeeperFinalize](KeeperFinalize.tla) follows one keeper spend on each of two independent vaults. [The provider](../../packages/server/src/beacon/finalizer.ts) records the original transaction and checkpoints in [the vault's SQLite journal](../../packages/server/src/beacon/finalization-store.ts) before submission. A recovered row never authorizes another submission. The model starts with a single selected spend. It abstracts the keeper's earlier choice of inputs, transport errors before acceptance and the separate retry of a refused spend.

```mermaid
stateDiagram-v2
  [*] --> Prepared: persist original
  Prepared --> Accepted: submit once
  Accepted --> Signed: validated response or indexed signatures
  Signed --> Finalized: finalize original ID
  Finalized --> Finalized: same ID after lost reply
  Finalized --> Cleared: matching indexed successor
  Prepared --> Cleared: confirmed competing spend
  Cleared --> [*]
```

A crash loses the volatile reply and permission to send. The operator may have accepted the spend before the crash. The public index can show the same spent inputs before finalization and during a delay publishing the successor. [Input checks](../../packages/lib/src/pool-transactions.ts) match each previous output, amount, script, checkpoint and Ark transaction. [Signature checks](../../packages/lib/src/beacon-submit.ts) use the saved checkpoint leaf and previous output. A mismatched or unsigned response cannot advance an unsigned row. A successful finalize call alone cannot erase the entry.

The exhaustive check allows one crash. A healthy vault makes progress under fair scans, eventual accurate index reads, durable storage, available signatures, a responsive operator and idempotent finalization by transaction ID. An operator outage or withheld signature after a lost submit response can strand the affected spend. Recovery slots are bounded per vault. The model assumes at least one usable slot per healthy vault and does not model an unlimited backlog. The simulation allows three crashes and checks safety only.

Six fault configurations remove the write before submission, recover permission to submit, accept an unverified signature, erase the journal on acknowledgment, debit twice, or block a healthy vault behind a stalled one. The second submission counterexample reaches acceptance, crashes, restarts and sends again. [Funded restart tests](../../packages/e2e/src/keeper-finalizer.test.ts) interrupt both requests and replies. The [mixed test](../../packages/e2e/src/beacon-mixed.test.ts) recovers a deposit and two tickets together with the control input.

### Recovery under continuous arrivals

[FinalizationScan](FinalizationScan.tla) checks the scheduling assumption in KeeperFinalize. [RecoverySweep.scan](../../packages/server/src/beacon/finalizer.ts) starts with the highest existing sequence in its own queue. [SQLiteFinalizations.page](../../packages/server/src/beacon/finalization-store.ts) reads at most eight rows up to that boundary, even as more arrive.

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Sweep: capture last sequence
  Sweep --> Sweep: dispatch within capacity
  Sweep --> Sweep: defer new arrivals to next sweep
  Sweep --> Paused: no free slot
  Paused --> Sweep: slot becomes available
  Sweep --> Idle: scanned to boundary
  Sweep --> Restart: crash
  Paused --> Restart: crash
  Restart --> Idle: reopen journal
```

Without a fixed boundary, an unavailable target can become ready just after its first scan. Accept a new row after every completion and the scanner never wraps. The other mutations share capacity with a stalled queue or move past a ready row while all its slots are occupied. [Regression tests](../../packages/e2e/src/finalization-scan.unit.test.ts) append eight rows per turn, saturate each queue in turn and check the first unvisited row after capacity returns.

The exhaustive model has two queues, one worker each, two tail entries and one restart. The simulation has three queues, four tail entries and up to three restarts. The finite tail represents repeated arrivals. Progress requires fair scans, a finite snapshot, eventual availability of the target and a worker that eventually finishes in each healthy queue. A shared operator failure can still block every queue. The model omits the optional observation pass. [Funded tests](../../packages/e2e/src/keeper-finalizer.test.ts) hold both responses after finalization and check that observation can clear matching indexed returns while shutdown still waits for the real requests.

### New vault funding and manual resumption

[GenesisGate](GenesisGate.tla) follows [bootstrapPool](../../packages/lib/src/pool-game-vault.ts) through a saved signature, write-ahead intent, submission, indexing and activation. A refusal can arrive between saving the intent and sending. A crash can also leave a saved intent without any request. Both paths need a current [operator check](../../packages/lib/src/quicknet-check.ts) before sending. An input marked spent with a valid packet still needs its indexed return. The [funded test](../../packages/e2e/src/quicknet-check.test.ts) holds actual finalization and checks both proof and refund results. Five mutations skip the last check, trust intent alone, accept a pending proof, replace the plan or block recovery after funding.

Progress assumes fair retries, eventual acceptance and visibility, with one crash and one proof failure in the exhaustive run. Already indexed issuance and saved finalization checkpoints can progress even if proof support never returns. The model combines two-step acceptance and saving its returned checkpoints in one transition. It does not cover a lost two-step response before the checkpoint write. A missing output alone cannot authorize a duplicate finalization.

[ProofResume](ProofResume.tla) models [manual resumption](../../packages/server/src/beacon/service.ts), [operator history](../../packages/server/src/beacon/operator-proof.ts) and the [SQLite marker](../../packages/server/src/beacon/repository.ts). The lazy-read counterexample restarts at time 2, funds at 3 and reads the saved rejection at 5. Using 5 as the cutoff strands the valid proof. The timed row now uses the later of startup and rejection. An untimed row uses the first observation. [API regressions](../../packages/e2e/src/beacon-api.unit.test.ts) cover both cases and a sibling rejection.

The model considers one check, a fixed idle, renewing or funded vault, and one restart. The 11 mutations cover timestamps, history, unresolved batches, delayed loading, publication and restoration. Progress requires a stable freshness window, eventual history reads, sibling recovery and fair retries. The live keeper checks the gate again after the write. A completed marker survives restart as evidence of its pre-write authorization. SQLite writes are local to each vault. This model does not provide an atomic transaction across databases.

### Guest receipt reads during an outage

[ReceiptRead](ReceiptRead.tla) begins with a verified draw for each of two orders. The guest keeps this evidence while the [receipt view](../../src/views/BeaconTableView.vue) checks for settlement. A matching receipt advances the display after [local draw verification](../../src/services/beaconReceiptLookup.ts). A receipt with a verified draw can still require an [independent index check](../../src/composables/useSettlementCheck.ts) to confirm the Arkade settlement. The model treats cryptographic verification as an input.

~~~mermaid
stateDiagram-v2
  [*] --> Ready: verified draw retained
  Ready --> Reading: start within retry budget
  Reading --> Ready: temporary failure or deadline with attempts remaining
  Reading --> Finished: attempts exhausted
  Reading --> Finished: matching and verified receipt
  Finished --> Ready: refresh verified receipt
  Ready --> Ready: ignore response from expired attempt
  Reading --> Reading: ignore response from expired attempt
  Finished --> Finished: ignore response from expired attempt
~~~

The exhaustive check allows two attempts per lookup and one refresh after a verified receipt. A response that lacks usable evidence, a deadline or an expired reply cannot erase a verified draw or receipt. [Guest request deadlines](../../src/services/guestRequest.ts) and the [public API deadline](../../packages/server/src/beacon/routes.ts) let the caller return while work continues on the server. [Receipt recovery](../../packages/server/src/beacon/service.ts) shares in-flight work for the same order ID.

Progress assumes fair browser scheduling during an active inspection, a free upstream read slot for the healthy order, and a responsive operator and index in time for the last permitted attempt. The model allows one perpetually stalled order. Enough unrelated stalled lookups to exhaust shared infrastructure can also delay healthy receipts. The model abstracts the availability of network connections, continued polling across separate inspections and actual timeout durations.

The six mutations drop evidence during a miss, accept an expired reply after a newer verified result, share a slot with the hung order, drop the deadline, stop retrying early or display an unverified receipt. The simulation covers four IDs, four attempts and longer deadlines.

### Worker connections after lost replies

[WorkerConnect](WorkerConnect.tla) follows the initial Arkade handshake in [BeaconService.connect](../../packages/server/src/beacon/service.ts). Each of the keeper, wager refund, liquidity refund and guest roles has two slots in [PoolReads](../../packages/server/src/pool/reads.ts). Callers in a role share the current connection attempt. A timeout clears that attempt from the client cache. The unfinished getInfo call continues using its slot until it actually returns.

~~~mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Opening: free slot for this role
  Opening --> Ready: current handshake succeeds
  Opening --> Idle: caller times out and upstream keeps its slot
  Idle --> Idle: release slot when old request returns
  Opening --> Opening: release slot when old request returns
  Ready --> Ready: release slot when old request returns
  Ready --> Working: scan, refund or receipt read
  Working --> Working: release slot when old request returns
~~~

The exhaustive check allows one lost reply in each healthy role and two in the stalled role. Progress requires fair retries and an on-time response to a subsequent healthy attempt. A role whose two requests remain stuck cannot reconnect until one returns. A shared upstream outage can still block all four roles. The model covers connection and dispatch, with downstream index queries, writer locks and process restarts outside its scope.

Restoring the old shared four-slot limit produces a trace where two expired liquidity handshakes, one expired wager handshake and the expired keeper handshake occupy all four slots. The guest has already connected, but the keeper cannot reconnect. The other mutations exceed a role's capacity, launch an extra handshake while callers share one, or replace a connected client with a late result. The [server lifecycle regression](../../packages/e2e/src/beacon-api.unit.test.ts) holds all four first attempts open, verifies all four roles reconnect and releases the late replies afterward. A four-slot-per-role simulation checked 612,022 states over 20,000 traces at depth 100 with seed 34757129.

### Keeper turns after slow renewal scans

[MaintenanceTurn](MaintenanceTurn.tla) models a slow scan that returns after the keeper's deadline and takes at least one full interval. In [BeaconService](../../packages/server/src/beacon/service.ts), the interval begins when a scan settles. An unfinished scan and a durable active renewal each prevent a new keeper turn. The supervisor can run while the keeper is waiting on its own work. An inspection of a rejected batch can start during a scan and still be running when the scan finishes. The recurring keeper can resume during that inspection once both fences clear.

~~~mermaid
stateDiagram-v2
  [*] --> Due
  Due --> Scanning: supervisor or keeper starts a scan
  Scanning --> Scanning: start a bounded recovery inspection
  Scanning --> Cooldown: scan succeeds or fails
  Cooldown --> Cooldown: keeper turn if no active journal
  Cooldown --> Due: interval elapses
~~~

The two-lane check assumes slow scans eventually return, durable renewals eventually reconcile, and a healthy keeper runs in a recurring interval with no journal. The successful completion transition alternates opening and recovering a journal to model repeated renewals under those assumptions. The scheduler cannot guarantee progress if the operator refuses settlement or the index never reveals the required state. The model covers recurring keeper turns with at most one recovery inspection per lane in flight. Manual ticks may wait for inspection. Transaction validity, recovery publication and already submitted spends are covered separately.

Starting the clock at the beginning of each slow scan makes every completion immediately due for another scan. Even with the completion-based clock, waiting for the recovery inspection can consume the whole interval in which the journal is clear. TLC found recurring starvation under either mutation. Three other mutations drop the unresolved-scan fence, drop the active-journal fence or prevent the supervisor from starting when the keeper is stalled. The four-lane simulation with a five-step interval checked 4,468,364 states over 20,000 traces at depth 100 with seed 34757129.

## Wider checks

With the TLA+ skill runner, use `node <runner> sim spec/tla/<name> --cfg <name>_Sim.cfg --num 20000 --depth 100 --seed <seed>`. Seeds for CasinoProgress, RenewalWindow, RefundScheduling and SourceDiscovery are 34757129, 425, 593027 and 425. These runs examined 2,070,230, 389,174, 185,476 and 2,000,062 simulation states respectively. For a shortest safety failure use `node <runner> trace spec/tla/CasinoProgress --cfg CasinoProgress_Regress.cfg`. A changed guard should include its counterexample and a matching test against the owning code.

## Durable renewal of the pool head

`PoolRenewal.tla` bounds two maintenance workers competing with a capital or game transaction for one canonical head. Its durable claim survives a lost registration response and a process restart. A fresh proof cannot replace a saved uncertain proof. Sponsor reservation and saved intent must precede the external send. The model abstracts Arkd, cryptography and the durable MuSig implementation; it makes no claim that a lost signing session can always complete.

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Claimed: unique head CAS
  Claimed --> Held: reserve sponsor
  Held --> Prepared: save exact intent
  Prepared --> Registered: submit saved intent
  Prepared --> Recovery: crash or unknown result
  Registered --> Recovery: crash or unknown result
  Recovery --> Registered: resume same durable session
  Recovery --> Confirmed: exact indexed batch proof
  Registered --> Confirmed: exact indexed batch proof
  Claimed --> Idle: no saved intent and CAS fence
  Confirmed --> Idle: release holds
```

The exhaustive run reaches 70 distinct states at depth 12; every action is reachable. Four individual guard mutations violate their named invariant. The four-worker simulation checked 141,766 states over 20,000 traces, depth 100, seed 9251. The focused sweep used a task-local copy of these five configurations to avoid rerunning unrelated models. Logs are `outputs/coinflip/pool-renewal-model-*` outside the checkout.

| Action | Owning source |
| --- | --- |
| Claim / Save / reject unsigned | `pool/repository.ts`: `claimRenewal`, `saveRenewalJournal`, `rejectUnpreparedRenewal` |
| Hold / Send / Recover / Confirm | `pool/renewal.ts`: `PoolRenewalSupervisor` |
| Normal claim | Abstract competing spend of the current output. The live keeper checks the indexed conflict in `packages/lib/src/beacon-submit.ts` and re-reads in `executeBeaconStep`. |

```text
node <tla-model>/scripts/tla.mjs check spec/tla/PoolRenewal --coverage
node <tla-model>/scripts/tla.mjs sim spec/tla/PoolRenewal --cfg PoolRenewal_Sim.cfg --num 20000 --depth 100 --seed 9251
```

## Container liveness and pool startup

`PoolAvailability.tla` models a listener with separate startup for each vault.
Docker samples `/live` to determine whether the listener can answer. A successful
probe admits routing in the model. `/health` and `/api/network` can answer with
any ready lane. A lane can accept new writes after its wallet is open and its
startup holds are restored. An already saved receipt can be read locally as soon
as that lane's storage opens. Shutdown prevents new requests while existing work
drains.

```mermaid
stateDiagram-v2
  [*] --> Starting
  Starting --> Listening: bind listener
  Listening --> Stopped: stop accepting requests
  Stopped --> Starting: begin replacement

  state "Lane startup" as Lane {
    [*] --> Storage
    Storage --> Wallet: create wallet
    Wallet --> Ready: restore saved holds
  }
  note right of Listening
    Liveness and static UI
  end note
  note right of Storage
    Saved receipts
  end note
  note right of Ready
    Network, readiness and writes
  end note
```

The exhaustive instance has two lanes with one wallet that never opens, one
possible stop, and 86 reachable states with all actions covered. Liveness assumes
that a final listener binds, Docker continues sampling it, local storage opens,
and the healthy lane completes wallet creation and restores its holds. This covers
a routing layer modeled as honoring the probe. Proxy configuration, replacement
duration, route availability while both listeners are stopped, and upstream
network or proof acceptance are outside this model.

Six deliberate faults reproduce readiness-dependent Docker probes, missing saved
receipt access, requiring all lanes to restore, writes before hold restoration,
new writes after shutdown, and startup starvation when hold restoration is never
scheduled. With the old probe, TLC reaches failure by binding the listener and
immediately probing before either wallet opens. The four-lane simulation with
three possible stops examined 2,000,001 states at depth 100 over 20,000 traces
using seed 34757129.

| Action | Owning source |
| --- | --- |
| Listen / Stop / Restart | `packages/server/src/index.ts` `main` and `bootstrap.stop`, `packages/server/src/shutdown.ts` `createProcessShutdown`, container lifecycle |
| OpenStorage / CreateWallet / RestoreHolds | `packages/server/src/index.ts` `initialize` and `openPool`, `packages/server/src/pool/service.ts` `restoreStartupHolds` |
| Probe / ReadyLaneSuppliesNetwork | `Dockerfile` health check, `packages/server/src/index.ts` `/live`, `/health`, and `/api/network` |
| SavedReceipt / Write | `packages/server/src/index.ts` receipt route and `ready`, `packages/server/src/beacon/offline-receipts.ts` `OfflineReceipts.lookup` |

```text
node <tla-model>/scripts/tla.mjs check spec/tla/PoolAvailability --coverage
node <tla-model>/scripts/tla.mjs trace spec/tla/PoolAvailability --cfg PoolAvailability_ProbeUsesReadiness.cfg
node <tla-model>/scripts/tla.mjs sim spec/tla/PoolAvailability --cfg PoolAvailability_Sim.cfg --num 20000 --depth 100 --seed 34757129
```

## Finalization cleanup when recovery is full

`FinalizationCleanup.tla` starts after a restart with every normal recovery slot
occupied by an indexed transaction awaiting operator or checkpoint preflight.
If every normal read is stalled on the initial index lookup, the keeper avoids
adding more index work. The other queues still run. Some preflights can advance to an
operator POST that stays outstanding. An independent row already has indexed
completion. The inspector may skip a transaction with an active preflight and
may overlap an outstanding POST. It removes a row only after verifying its
indexed successor or replacement. The original slot stays occupied while its
request remains outstanding.

```mermaid
stateDiagram-v2
  [*] --> Full: all recovery slots held
  Full --> Inspect: next independent scan
  Inspect --> Full: completion cannot be verified
  Inspect --> Reconciled: verify indexed successor or replacement
  note right of Inspect
    Skip active preflight rows
    Inspect indexed state only
  end note
```

TLC explored 104 reachable states with two occupied normal slots and two
inspection slots. It caught six faults. The original cleanup guard requires an
outstanding POST. The counterexample has two stalled preflights, no outstanding
POST and an indexed third row. Repeated recovery turns leave that row in the
journal. Other mutations remove periodic scan fairness or completion of
inspection reads, attempt cleanup during preflight, remove a row without an
indexed successor, or permit cleanup to send.

Liveness assumes periodic recovery turns, fair traversal of a bounded journal,
and completion of inspection reads. The model starts with a fixed set of rows
and normal jobs that may remain occupied indefinitely. `FinalizationScan`
covers cursor movement and a growing journal. `KeeperFinalize` covers checkpoint
validation and transaction recovery. The [funded restart regression](../../packages/e2e/src/keeper-finalizer.test.ts)
holds two operator information reads after reopening the journal. It finalizes
the third transaction independently and verifies cleanup before releasing either
read.

| Action | Owning source |
| --- | --- |
| `BeginPost` | `KeeperFinalizer.reconcile` in `packages/server/src/beacon/finalizer.ts` |
| `StartInspection` | `KeeperFinalizer.recover`, `RecoverySweep.scan`, and `KeeperFinalizer.visit` in the same file |
| `Indexed`, `FinishInspection` | Operator and index visibility, `KeeperFinalizer.reconcile`, and `SQLiteFinalizations.remove` |

```text
node <tla-model>/scripts/tla.mjs check spec/tla/FinalizationCleanup --coverage
node <tla-model>/scripts/tla.mjs trace spec/tla/FinalizationCleanup --cfg FinalizationCleanup_OldGuard.cfg
node <tla-model>/scripts/tla.mjs sim spec/tla/FinalizationCleanup --cfg FinalizationCleanup_Sim.cfg --num 20000 --depth 100 --seed 34757129
```

## Reuse a coin after an abandoned renewal

[RenewalGeneration](RenewalGeneration.tla) follows a share coin and its
sponsor through two reviews using the same inputs. `owned` is the wallet's
actual reservation. `cached` identifies the handle remembered by the library.

```mermaid
stateDiagram-v2
  [*] --> Unknown: Registration reply lost
  Unknown --> Unknown: Check status
  Unknown --> Retired: Terminal record and owner release
  Retired --> Draft: Review the same coins
  Draft --> Saved: Save a new signed proof
  Saved --> Unknown: Register
  Draft --> Done: Abort before registration
  Saved --> Done: Abort before registration
```

- **Retire** assumes a correct terminal decision. A timeout alone cannot
  release a reservation. The [browser](../../src/services/fundedPoolInputRenewal.ts)
  remembers successful registration marker writes through a missing read.
- **Review** must acquire a new exclusive SDK reservation. **Save** binds
  it to the digest of the signed proof in [pool-input-renewal.ts](../../packages/lib/src/pool-input-renewal.ts).
  A delayed confirmation (**Late**) must match that digest. **Abort** checks
  the in-memory handle before clearing a reservation. Repeating the same
  restore preserves the original handle.
- Weak fairness of review assumes a willing caller and an available SDK.
  It permits a new review after retirement. The model cannot force an
  operator response or a terminal decision. Six mutations remove the fresh
  handle, proof or draft check, treat uncertainty as release, strand a draft
  or withhold review. [Unit regressions](../../packages/e2e/src/pool-input-renewal.unit.test.ts)
  and the [funded test](../../packages/e2e/src/beacon-input-renewal.test.ts)
  exercise signed proofs and same-input reuse.

## A commitment survives an unavailable index

[RenewalEvidence](RenewalEvidence.tla) starts after the keeper or wallet has saved the commitment returned by the batch handler. A saved commitment is enough to prevent another join or abandonment. Only the exact indexed successor can complete a renewal. The model treats index validation as one observation. Real vault validation checks the lineage of the control asset, the proof and the predecessor's commitment. The wallet verifies the original spent outpoints, their common commitment, outputs and asset amounts.

| Step | Implementation and regression |
| --- | --- |
| Start, Lose, Deadline, Late | [Read budgets](../../packages/lib/src/pool-renewal-reads.ts) use [shared read limits](../../packages/lib/src/pool-reads.ts). A caller that times out gives up its observation. A physical provider call retains its slot until it returns, including on failure. [Wallet regressions](../../packages/e2e/src/pool-input-renewal.unit.test.ts) exercise two lost replies and a cancelled draft. |
| OldWriter, Expire | The [SQLite repository](../../packages/server/src/pool/repository.ts) compares the saved journal and blocks abandonment after commitment. [IndexedDB](../../src/services/poolInputClaims.ts) rejects a stale registration, commitment or abort in one transaction. The wallet must record its expiry decision before releasing the corresponding hold. |
| Index, Observe | [Vault recovery](../../packages/lib/src/pool-game-vault.ts) follows the saved commitment into indexed history. [Wallet recovery](../../packages/lib/src/pool-input-renewal.ts) can inspect the output without rejoining or reopening the signing session. A failed receipt read does not skip the next disjoint record during browser refresh. |

The initial check found a repeating trace where the index was ready but every read timed out and only then replied. The model keeps that case as the **Timely** counterexample. Completion requires an eventually informative index, a fairly scheduled observer and at least one timely read among repeated opportunities. The progress case allows up to one of two slots to remain occupied indefinitely. The noisy case can exhaust both slots and checks safety only. It also assumes functioning local storage, operator information and the ability to reconstruct the contract. The model makes no claim that a permanently unavailable index can establish payment.

The check covered 28 states and 11 negative controls. A simulation with five slots visited 332,493 states in 20,000 traces at depth 100, seed 34757129. See the [funded vault](../../packages/e2e/src/beacon-mixed.test.ts), [funded wallet](../../packages/e2e/src/beacon-input-renewal.test.ts), [SQLite](../../packages/e2e/src/beacon-storage.unit.test.ts) and [browser](../../src/services/fundedPoolInputRenewal.spec.ts) tests.

## Renewal after a delayed operator response

[RenewalTransport](RenewalTransport.tla) follows one keeper or wallet registration. The aim is to return control for reconciliation while retaining the reservation. A timeout cannot tell us whether arkd registered an intent. The model permits a registration reply to arrive after the observer stops, and permits the registration, an event read or stream cleanup to stay silent forever.

| Model step | Corresponding behavior |
| --- | --- |
| Prepare, Flush, Send | [Vault](../../packages/lib/src/pool-game-vault.ts) and [wallet](../../packages/lib/src/pool-input-renewal.ts) save the attempt marker before sending. Cancellation during that write prevents the call. Recovery preserves a committed marker even if the request never left. |
| Reply, Read, Expire, Abort | [Renewal transport](../../packages/lib/src/pool-renewal-transport.ts) starts listening before registration. A timer or caller cancellation stops waiting on provider replies. No concurrent signer or journal writer is created. |
| Close | Abort the stream and request its closure without awaiting an iterator queued behind a stalled read. The underlying provider may still own a request. |
| ObserveLate, Retry | A delayed response may fill only a private slot. Recovery using the same reservation, proof and registration message may persist the ID. A changed request cannot use that response. [Browser recovery](../../src/services/fundedPoolInputRenewal.ts) reuses the whole quote's reservation across controllers. |

The initial check covered 29 states with up to two events. All ten mutations failed as expected. The larger simulation used 12 events, seed 34757129, 20,000 traces and depth 100. It visited 324,375 simulation states. The three stuck waits and a lost timer each violate `CanReconcile`. The safety checks cover cancellation, journaling, retention, matching replies and duplicate registration.

The progress claim ends when another local attempt can inspect the journal. It assumes fair local scheduling, a working timeout, exclusive ownership, intact persistence and completion of storage, signing callbacks and index operations. It does not imply that a lost ID can be recovered after restart, that missed batch events will be replayed, or that a rejecting operator will renew a vault. Existing expiry and indexed-successor checks remain separate. The [wallet](../../packages/e2e/src/beacon-input-renewal.test.ts) and [mixed vault](../../packages/e2e/src/beacon-mixed.test.ts) funded tests delay a real acknowledgement, revisit the unresolved marker, deliver the original response and require a single registration. [Provider regressions](../../packages/e2e/src/pool-input-renewal.unit.test.ts) exercise silent first and subsequent reads. [Browser tests](../../src/services/fundedPoolInputRenewal.spec.ts) cover recovery after disposal and refusal to rejoin after expiry.

## Distinguish signer warnings from serving evidence

[SignerWarning](SignerWarning.tla) scans up to three records. Each **Observe**
classifies an exact warning, a different source, a different transaction,
a different script failure or a different attempt. **Finish** can report
one candidate only when exactly one record matches.

```mermaid
stateDiagram-v2
  [*] --> Scan: Verified pending audit
  Scan --> Scan: Inspect a warning
  Scan --> None: No match
  Scan --> Candidate: Exactly one match
  Scan --> Ambiguous: Repeated matches
```

[The offline comparison](../../scripts/signer-warning.mjs) implements this
decision. The model assumes a finite parsed export and fair completion of
the scan. It makes no claim about completeness, clock synchronization,
authenticity of logs, measurement of a process or admission. Seven mutations
ignore one of the four match dimensions, accept duplicates, treat a match as
proof of the serving peer or remove the finish step's fairness.
[The parser and CLI tests](../../scripts/test-signer-input.mjs) also cover
malformed records, endpoint timestamps, output privacy and bounded input.

## Check a consistent restart window

[AuditWindow](AuditWindow.tla) puts two reads of the public pool registry around
the index checks. It holds the independent vault, original ticket, game coverage
and proof age checks true so that a mistake in the registry check is visible.

```mermaid
stateDiagram-v2
  [*] --> Initial: Read registry and proof history
  Initial --> Final: Inspect lanes and read registry again
  Final --> Blocked: Registry changed or history incomplete
  Final --> Blocked: Rejected batch or outdated check
  Final --> Eligible: Same process and fresh compatible proof
```

- **Read** corresponds to the two calls in [audit-pools.mjs](../../scripts/audit-pools.mjs).
  The initial record is chosen in `Init`. The two responses can come from
  different builds or instances. A missing or malformed response cannot count
  as a complete record. Failure to obtain the initial registry stops the command.
- **Decide** maps to [auditProofHistory](../../scripts/pool-audit-history.mjs).
  The compatibility funding time is 2 in a clock bounded at 3. Either active
  rejection, a decrease in the last rejection time, or a check no newer than
  that time blocks readiness. The real check also compares the lane lists.
- Fair completion of both reads and the decision gives a verdict. Seven
  model mutations exercise process, build, initial history, timestamp,
  active rejection, proof cutoff and scheduling assumptions. The
  [registry tests](../../scripts/test-public-read.mjs) check the corresponding
  report data. The model omits clock skew, lies by a server,
  changes between identical observations and failures after the audit.
  A matching process ID covers the CoinFlip registry responses only. It
  cannot establish which signer handled a request. The keeper must still
  recheck admission before spending.

## Follow local reservations through replacement

[WalletHoldReconcile](WalletHoldReconcile.tla) checks two generations of a
journal slot, an unrelated signing draft and a local SDK reservation. The
first tab can disappear after posting and never receive an answer.

```mermaid
stateDiagram-v2
  [*] --> Saved
  Saved --> Unknown: Send without a reply
  Saved --> Closed: Clear expired unsubmitted request
  Unknown --> Closed: Verified confirmation
  Closed --> Saved: Replacement transaction
```

- **Scan** re-reads both journals in [reconcilePoolHolds](../../src/services/fundedPoolJournal.ts).
  A current, unconfirmed stage holds its inputs. Cleanup uses the journal key
  and signed transaction ID. An SDK reservation still owned by an active
  signing call is separate. **ReadFailure** leaves the existing holds intact.
- **Late** represents old cleanup. A delayed storage notification only requests
  a new scan. The [wallet runtime](../../src/store/modules/ark/walletRuntime.ts)
  watches storage and visibility until disconnect. A table read or funding
  attempt repairs missed events. The [funded regression](../../src/services/beaconQueuedLiquidity.live.spec.ts)
  restores a real signed LP request in a second wallet and reuses the same
  input after the owner clears it without submitting.
- With a finite number of changes, an available wallet and fair successful
  scans, the local hold eventually matches the durable stage. The six
  mutations use stale notifications, clear the wrong generation, discard an
  unknown submission, release on failed reads, release a signing draft or
  withhold scans. Storage loss, other devices and non-cooperating writers
  are outside this model. Removal assumes the normal validated completion
  or unsubmitted expiry path. A timeout never authorizes removal.

## Reserve wallet inputs across tabs

[WalletInputClaim](WalletInputClaim.tla) follows a wager for coin 1, a renewal
using coins 1 and 2, and a deposit with separate funds. Both competing tabs can
see the same balance before either saves a signed request. The participant
that loses the race retains no part of the selection.

```mermaid
stateDiagram-v2
  [*] --> Selected: Select using wallet balance
  Selected --> Rejected: Claim finds overlap
  Selected --> Saved: Claim persists every input
  Saved --> Sent: Post
  Sent --> Unknown: Lose reply
  Unknown --> Done: Retire on verified completion
  Sent --> Done: Retire on verified completion
```

- **Select** maps to `availablePoolInputs` and wallet eligibility in
  [wager funding](../../src/services/beaconTable.ts),
  [LP transfers](../../src/services/beaconLiquidity.ts) and
  [renewal](../../src/services/fundedPoolInputRenewal.ts). The balance can go
  stale during signing.
- **Claim** maps to [inputTurn](../../src/services/poolInputClaims.ts).
  A short IndexedDB write transaction serializes the final check and first
  journal save across cooperating tabs. The callback reads local journals
  synchronously and saves the complete stage or the exact renewal proof.
  No network call or user prompt runs inside it. A transaction abort cannot
  undo a localStorage write. A saved stage stays recoverable in that case.
- **Post** requires a successful save. **Lose** leaves all inputs reserved.
  **Retire** abstracts verified completion. The model assumes spent inputs
  stay unavailable via the synchronized wallet and operator. It omits
  cancellation, separate devices, stale clients and storage loss.
- Weak fairness of selection, claiming and submission for the deposit, plus
  available storage and a responsive wallet, give eventual submission even
  if neither other request receives a reply. This does not imply acceptance
  or settlement. Six mutations remove the recheck, retain partial inputs,
  send before saving, release on a lost reply, lock the whole wallet or
  remove fair claim scheduling. See the [concurrent claim tests](../../src/services/poolInputClaims.spec.ts)
  and [funded wager and deposit test](../../src/services/beaconQueuedLiquidity.live.spec.ts).

## Recover only the displayed transfer

`TransferRevision.tla` follows a click in one tab and bounded changes in
another. Revision 1 is the shown transfer. Revision 2 represents a later stage
of that same order, such as a withdrawal ready for collection. Revision 3 is
a different request. Zero means the wallet read an empty journal. Losing
contact with the public service does not establish that the journal is empty.

```mermaid
stateDiagram-v2
  [*] --> Shown: read wallet journal
  Shown --> Connecting: click with displayed revision
  Connecting --> Checking: match wallet, vault and stage
  Connecting --> Done: changed or cleared
  Checking --> Done: changed during verification
  Checking --> Finishing: still current at commit
  Finishing --> Done: keep a newer displayed request
  Done --> [*]
```

With the display check removed, another tab can replace the journal after the
first tab renders its button. The first tab then reads, locks and acts on the
replacement. Checking only the order ID also fails when the new stage requires
a different action. A separate counterexample appears if the journal changes
during verification. The final UI check prevents a completed action from
hiding a newer request discovered by the refresh.

| Action | Implementation |
| --- | --- |
| Show, Click | `readLiquidityRequest` in `src/services/beaconLiquidity.ts` and `checkTransfer` / `recover` in `BeaconPoolView.vue` |
| Capture | `withLiquidityRecovery` and `captureLiquidityRequest` compare the digest of the storage key and exact saved stage |
| Apply | `guardJournal` checks the prior bytes at writes and removals. `submitPoolWalletStage` calls the supplied check before submit and finalize. |
| Publish | `finishTransfer` callers compare the displayed revision after the operation |
| Replace, Clear | Independent journal advances or cleanup in another tab |

TLC explored 153 states. Six mutations remove display identity, stage identity,
the post-read check, the completion check, refresh scheduling or verification
progress. After the other tab stops changing the journal, convergence assumes
a visible page, accessible storage, a scheduled refresh and a completed or
failed verification. The model treats each guarded commit as atomic. Web Locks
serialize cooperating tabs. Without Web Locks the byte comparisons detect
observed changes but cannot make separate browser storage operations atomic.
The model abstracts cryptography and transaction contents. The
[funded browser tests](../../src/services/beaconQueuedLiquidity.live.spec.ts)
change a real journal before recovery, during the ownership check and during
the input index check before finalization. The saved wager path separately
checks the order ID shown by the player before opening a client.

```text
node <tla-model>/scripts/tla.mjs check spec/tla/TransferRevision --coverage
node <tla-model>/scripts/tla.mjs trace spec/tla/TransferRevision --cfg TransferRevision_Display.cfg
node <tla-model>/scripts/tla.mjs sim spec/tla/TransferRevision --cfg TransferRevision_Sim.cfg --num 20000 --depth 100 --seed 34757129
```

## Wallet recovery during a stalled refresh

`WalletRecoveryRead.tla` models a wallet context with a saved wager or transfer
and its vault descriptor. A local projection can show the pending order while a
public state request, activation verification or spendable-output read is
unavailable. The local view carries recovery information only. Checking or
resuming the order still requires the corresponding vault verification.
New funding requires the normal verified table and funding checks.

```mermaid
stateDiagram-v2
  [*] --> Hidden
  Hidden --> Saved: load current wallet journal
  Hidden --> Ready: publish current verified table
  Saved --> Ready: publish current verified table
  Saved --> Saved: refresh fails or expires
  Ready --> Ready: discard stale reply
  Saved --> Hidden: change wallet context
  Ready --> Hidden: change wallet context
```

The exhaustive check covered 536 states and all nine actions. The model
groups wallet, network and lane into one identity and treats a successful
remote read as a verified result. An expired request or one older than the
published generation cannot update the view. A failure keeps the locally
published order visible. The view and recovery verification reset on a context
change. The model abstracts amounts, wallet connection, request capacity and
funded transaction execution. It assumes the browser still has the valid saved
journal for the current context, the wallet context eventually stabilizes, and
the local read receives a turn. Remote replies and recovery verification may
stall indefinitely. The liveness property concerns access to the saved order.
Settlement and refunds still need their own working dependencies.

The previous network dependency allows a counterexample where wallet context
changes, both refreshes time out, and late results are discarded while the
journal stays hidden. Mutations also catch lost local scheduling, an obsolete
reply, a reply for another wallet, funding from saved state, recovery before
verification and a rejected refresh clearing a visible order. The wider
simulation checked 2,357,062 states at depth 100 with up to four wallet contexts
and five reads.

```sh
node <tla-model>/scripts/tla.mjs check spec/tla/WalletRecoveryRead --coverage
node <tla-model>/scripts/tla.mjs trace spec/tla/WalletRecoveryRead --cfg WalletRecoveryRead_Generation.cfg
node <tla-model>/scripts/tla.mjs sim spec/tla/WalletRecoveryRead --cfg WalletRecoveryRead_Sim.cfg --num 20000 --depth 100 --seed 34757129
```

## Retaining the batch start during registration

`RenewalStart.tla` models a single registration, a live event connection and successive exclusive observers. Both event orders matter. An accepted intent can be selected before the registration call returns its ID. Closing the connection on early cancellation used to lose that selection. The operator does not replay it on a fresh connection.

```mermaid
stateDiagram-v2
  [*] --> Opening
  Opening --> Listening: StreamStarted
  Listening --> Waiting: save attempt then send once
  Waiting --> Parked: observer stops before join
  Parked --> Parked: receive start or ID without signing
  Parked --> Waiting: same request and exclusive owner
  Parked --> Closed: handoff window elapsed
  Waiting --> Joined: persist ID and observe matching start
```

The implementation is in `packages/lib/src/pool-renewal-transport.ts`, called by `renewPool` and `renewPoolInputs`. The real streams in `beacon-mixed.test.ts` and `beacon-input-renewal.test.ts` deliver the matching start while the RPC reply is deliberately withheld. The unit tests cover an absent readiness event, interrupted adoption and expiration without extending the original deadline. Durable replay filters starts by the hash of the intent ID before passing them to the SDK.

`CanJoin` means eventually joining or reaching the handoff deadline. While that deadline is not reached, progress assumes a working subscription, eventual ID and start delivery, a scheduled owner and successful persistence. Confirmation also requires the owner to reach arkd within its actual confirmation window. The model abstracts the RPC and stream down to one matching start, bounded handoffs, the availability of the saved ID and fair actions. A stopped process, late confirmation, connection loss, journal failure, signature checks and final settlement are outside this property. Closing the handoff never releases funds.

The nine variants remove subscription readiness, stream retention, exact matching, event delivery, acknowledgement, adoption, bounded lifetime, one-time registration or passive receipt. A lost-start trace is `Ready → Register → Cancel → Publish → Reply`. Without retention the connection has already closed and the start is lost.

## Finalization before commitment acknowledgement

The server and a browser can each see an expired renewal before a different observer saves the finalization transaction. The batch replay journal is persisted before the SDK receives each event. Expiry and appending that journal must have one order, even when either observer has stale information.

```mermaid
stateDiagram-v2
  Open --> ExpiryRead: time margin elapsed
  ExpiryRead --> Aborted: durable close before finalization
  ExpiryRead --> Finalizing: finalization saved first
  Open --> Finalizing: journal before forfeit handler
  Finalizing --> Uncertain: reply lost or BatchFailed
  Uncertain --> Uncertain: missing or mismatched index
  Uncertain --> Verified: exact indexed successor
  Finalizing --> Verified: exact indexed successor
  Aborted --> Released: acknowledge durable close
  Verified --> Released: acknowledge saved receipt
```

`RenewalFinalization.tla` models one registration with concurrent expiry reads and a second independent request. The finalization action covers the first irreversible point the observer must conservatively assume. The candidate transaction is not evidence of success. `Fail` can occur after submission, before the index is updated. Without the expiry guard, TLC finds `Lapse → Read → Append → Abort`. Without the owner check it finds `Lapse → Read → Abort → Append`. Neither history is legal in the fixed model.

| Promise | Code and test |
| --- | --- |
| Persist before invoking the handler | `createDurablePoolBatchReplay` in `pool-batch-replay.ts` validates the intent hash, tree, signing transaction and finalization before yielding. The replay tests retain that candidate across a failed batch. |
| Only one write can win | `SQLitePoolRepository` uses conditional updates against the same operation. `poolInputClaims.ts` reads and writes reservations and replay records in one IndexedDB transaction. The storage and browser tests cover both orderings. |
| Do not release a possibly spent input | `renewPool` and `renewPoolInputs` wait for the storage acknowledgement before releasing the hold. `beacon-mixed.test.ts` tries stale expiry before the real commitment save. `beacon-input-renewal.test.ts` exercises the missing acknowledgement with the index withheld past expiry. |
| Verify the exact outcome | The proposed transaction ID must match the indexed consumption and renewed outputs. A different transaction, missing index entry, or a late failure does not release the reservation. |

`VisibleCompletes` assumes that submission eventually produces exact, readable index evidence, with fair confirmation and release steps. Removing index availability or scheduling gives counterexamples. A transaction that was never broadcast after finalization may need authoritative reconciliation indefinitely. The model proves independent scheduling of a disjoint request and cleanup of an unfinished registration under fairness. It abstracts the transaction checks as an exact-match predicate. A shared physical vault output, failed operator, storage outage or stopped executor cannot be made live by these guards. The wider simulation uses six expiry observers.
