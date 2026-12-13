----------------------------- MODULE ReceiptRead -----------------------------
EXTENDS Naturals

\* Start/Retry/Observe: src/views/BeaconTableView.vue lookup.
\* Advance/Expire: src/services/guestRequest.ts guestRequest and
\* packages/server/src/beacon/routes.ts createReceiptRoute.
\* DeliverLate: lookup revision and abort signal in BeaconTableView.vue.
\* Read isolation: packages/server/src/beacon/service.ts BeaconService.receipt
\* and packages/server/src/pool/reads.ts PoolReads.run.
\* Verified means the receipt matches the order and passes draw verification.
\* Guest index verification is a separate step outside this model.
CONSTANTS OrderCount, Budget, Deadline, BreakRetention, BreakRevision,
          BreakIsolation, BreakDeadline, BreakRetry, BreakProof
VARIABLES reads
vars == <<reads>>

Orders == 1..OrderCount
Hung == OrderCount
Phases == {"ready", "reading", "finished"}
Evidence == {"draw", "settled", "none"}

Init ==
  reads = [order \in Orders |-> [
    phase |-> "ready", attempt |-> 0, age |-> 0, late |-> FALSE,
    evidence |-> "draw", checked |-> TRUE, verifiedSettlement |-> FALSE, refreshed |-> FALSE
  ]]

Refresh(order) ==
  /\ reads[order].phase = "finished"
  /\ reads[order].verifiedSettlement /\ ~reads[order].refreshed
  /\ reads' = [reads EXCEPT ![order].phase = "ready", ![order].attempt = 0,
       ![order].age = 0, ![order].refreshed = TRUE]

Start(order) ==
  /\ reads[order].phase = "ready"
  /\ reads[order].attempt < Budget
  /\ ~BreakIsolation \/ \A other \in Orders \ {order} :
       reads[other].phase # "reading" /\ ~reads[other].late
  /\ reads' = [reads EXCEPT ![order].phase = "reading",
       ![order].attempt = @ + 1, ![order].age = 0]

Advance(order) ==
  /\ reads[order].phase = "reading"
  /\ reads[order].age < Deadline
  /\ reads' = [reads EXCEPT ![order].age = @ + 1]

Retry(order) ==
  IF reads[order].attempt < Budget /\ ~BreakRetry THEN "ready" ELSE "finished"

CanMiss(order) ==
  order = Hung \/ reads[order].attempt < Budget

Miss(order) ==
  /\ reads[order].phase = "reading"
  /\ CanMiss(order)
  /\ reads' = [reads EXCEPT ![order].phase = Retry(order),
       ![order].evidence = IF BreakRetention THEN "none" ELSE @]

Expire(order) ==
  /\ reads[order].phase = "reading"
  /\ reads[order].age = Deadline
  /\ CanMiss(order)
  /\ ~BreakDeadline
  /\ reads' = [reads EXCEPT ![order].phase = Retry(order), ![order].late = TRUE]

DeliverLate(order) ==
  /\ reads[order].late
  /\ reads' = [reads EXCEPT ![order].late = FALSE,
       ![order].evidence = IF BreakRevision THEN "none" ELSE @]

Observe(order) ==
  /\ reads[order].phase = "reading"
  /\ order # Hung
  /\ reads' = [reads EXCEPT ![order].phase = "finished", ![order].evidence = "settled",
       ![order].verifiedSettlement = TRUE, ![order].checked = TRUE]

RejectUnverified(order) ==
  /\ reads[order].phase = "reading"
  /\ CanMiss(order)
  /\ reads' = IF BreakProof
       THEN [reads EXCEPT ![order].phase = "finished", ![order].evidence = "settled",
              ![order].checked = FALSE]
       ELSE [reads EXCEPT ![order].phase = Retry(order)]

Next ==
  \E order \in Orders : Start(order) \/ Refresh(order) \/ Advance(order) \/ Miss(order) \/
    Expire(order) \/ DeliverLate(order) \/ Observe(order) \/ RejectUnverified(order)

Spec ==
  /\ Init /\ [][Next]_vars
  /\ \A order \in Orders : WF_vars(Start(order))
  /\ \A order \in Orders : WF_vars(Advance(order))
  /\ \A order \in Orders : WF_vars(Expire(order))
  /\ \A order \in Orders : WF_vars(Observe(order))

TypeOK ==
  reads \in [Orders -> [
    phase : Phases, attempt : 0..Budget, age : 0..Deadline, late : BOOLEAN,
    evidence : Evidence, checked : BOOLEAN, verifiedSettlement : BOOLEAN, refreshed : BOOLEAN
  ]]

PendingDrawRetained ==
  \A order \in Orders : reads[order].evidence \in {"draw", "settled"}

VerifiedSettlementRetained ==
  \A order \in Orders : reads[order].verifiedSettlement => reads[order].evidence = "settled"

OnlyVerifiedSettlement ==
  \A order \in Orders : reads[order].evidence = "settled" => reads[order].checked

HealthyFindsReceipt ==
  \A order \in Orders \ {Hung} : <> reads[order].verifiedSettlement

HungReadReturns == <> (reads[Hung].phase = "finished")
=============================================================================
