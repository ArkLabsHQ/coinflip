# Renewal sponsor discovery and settlement progress

A renewal can claim the vault before it needs a sponsor coin. Sponsor discovery may depend on the wallet and the index. If a read never returns, the unprepared claim and its in-memory watchdog can keep settlement waiting even after the operator starts accepting proofs again.

Sponsor discovery reads candidate coins. Only a timely result for the current attempt can synchronously reserve one. The caller checks stop and claim ownership before taking a hold. An expired request still occupies a physical read slot and cannot reserve a coin when it returns. A separate slot lets a subsequent attempt proceed when one read is stuck. If both slots remain stuck, the keeper can still get a turn without gaining authority to spend through a prepared renewal.

~~~mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Claimed: claim indexed head
  Claimed --> Reading: use one free physical slot
  Reading --> Ready: timely response
  Reading --> Expired: response deadline
  Ready --> Reserved: current claim and running keeper
  Reserved --> Prepared: persist renewal journal
  Expired --> Idle: reject only the same unprepared claim
  Idle --> Idle: settlement turn before maintenance retry
  Prepared --> Prepared: failed transport or index observation
  Prepared --> Confirmed: matching indexed result
~~~

The exhaustive check allows two claims, two physical read slots, one permanently stalled response and a finite read deadline. An expired request can also return late to exercise the cleanup. Duplicate cleanup callbacks capture the original claim ID before the current row can advance. Stop may arrive at any step. The safety checks cover stop and late reservation, a prepared journal remaining fenced and stale rejection failing to remove a newer claim.

The liveness checks assume the keeper remains running, weakly fair scheduling, a settlement turn during the maintenance retry interval, and a response to the second discovery before its deadline. They assert that the keeper can get a settlement turn and that a healthy retry can prepare. They abstract operator availability, actual settlement execution, persistence I/O and sponsorship economics. Other renewal models cover intent registration, prepared-journal recovery and competing spends. The wider simulation varies the deadline and slot budget and keeps the same one-stall scenario.

| Action | Owning code |
| --- | --- |
| Claim renewal | [SQLitePoolRepository.claimRenewal](../../packages/server/src/pool/repository.ts) |
| Read, expire and handle late result | [PoolRenewalSupervisor.tick](../../packages/server/src/pool/renewal.ts) and [PoolReads.run](../../packages/server/src/pool/reads.ts) |
| Reserve current candidate | [makePoolAdapter](../../packages/server/src/pool/adapter.ts) |
| Reject the exact unprepared claim | [SQLitePoolRepository.rejectUnpreparedRenewal](../../packages/server/src/pool/repository.ts) |
| Give the keeper a turn | [BeaconService.renewalBusy](../../packages/server/src/beacon/service.ts) |
| Preserve the journal and confirm the indexed result | [PoolRenewalSupervisor.tick](../../packages/server/src/pool/renewal.ts) |

With the deadline removed, TLC can leave claim 1 in sponsor discovery forever. Separate mutations let an expired response reserve a coin, allow reservation after stop, release a saved renewal journal, or let duplicate cleanup for claim 1 clear claim 2. Run `npm run test:models` with the pinned TLC runner to reproduce all five.
