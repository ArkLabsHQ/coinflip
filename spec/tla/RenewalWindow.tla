--------------------------- MODULE RenewalWindow ---------------------------
EXTENDS Naturals
(*
  One time-based funded output while its draw is rejected. Renewal must not
  consume its stake as a refund or require the original player.
  Tick -> pool-protocol.ts poolRenewalSchedule, poolKeeperPriorityAt
  Read / Decide -> beacon/service.ts watchTurn, canStartLocalRenewal
  Claim -> pool/renewal.ts PoolRenewalSupervisor.tick second indexed read
  Complete -> pool/adapter.ts renew, PoolRenewal.tla (abstract durable operation)
  Executor -> beacon-executor.ts registerBeaconRenewals
*)
CONSTANTS Deadline, BoundedService, CanRenew, BreakPriority, BreakRecheck, BreakHandoff, BreakWatch
VARIABLES time, head, status, work, sampled, pending, passed, claim
vars == <<time, head, status, work, sampled, pending, passed, claim>>

Init ==
  /\ time = 0 /\ head = "original" /\ status \in {"clear", "unknown", "pending"}
  /\ work = "free" /\ sampled = 0 /\ pending = FALSE /\ passed = FALSE
  /\ claim = "none"

(* Time 1 opens Executor eligibility. Time 2 permits a clear fallback.
   Time 3 ends the extra handoff window. A scheduled final inspection must
   complete before cutoff under the bounded service assumption, even when
   it decides to skip or receives a refusal. *)
Tick ==
  /\ time < Deadline
  /\ (~BoundedService \/ time # Deadline - 1 \/ passed \/ head # "original")
  /\ time' = time + 1 /\ passed' = FALSE
  /\ UNCHANGED <<head, status, work, sampled, pending, claim>>

Observe ==
  /\ time >= 1 /\ time < Deadline /\ head = "original" /\ work = "free"
  /\ sampled' = time /\ work' = "read"
  /\ pending' = (status # "clear")
  /\ UNCHANGED <<time, head, status, passed, claim>>

Watch ==
  /\ time < Deadline /\ head = "original"
  /\ status' \in ({"clear", "unknown", "pending"} \ {status})
  /\ UNCHANGED <<time, head, work, sampled, pending, passed, claim>>

Allow == (sampled >= 2 /\ ~pending) \/ (sampled >= 3 /\ ~BreakPriority) \/ BreakHandoff

Decide ==
  /\ work = "read" /\ time < Deadline
  /\ work' = IF Allow /\ ~BreakWatch THEN "authorized" ELSE "free"
  /\ passed' = (passed \/ (sampled = time /\ work' = "free"))
  /\ UNCHANGED <<time, head, status, sampled, pending, claim>>

Claim ==
  /\ work = "authorized" /\ time < Deadline
  /\ work' = IF head = "original" \/ BreakRecheck THEN "registered" ELSE "free"
  /\ claim' = IF work' = "free" THEN "none"
              ELSE IF head # "original" THEN "stale"
              ELSE IF sampled < 2 \/ (sampled < 3 /\ pending) THEN "early"
              ELSE "current"
  /\ UNCHANGED <<time, head, status, sampled, pending, passed>>

Complete ==
  /\ work = "registered" /\ time < Deadline
  /\ work' = "free" /\ passed' = TRUE
  /\ head' = IF CanRenew /\ head = "original" THEN "keeper" ELSE head
  /\ UNCHANGED <<time, status, sampled, pending, claim>>

Executor ==
  /\ time >= 1 /\ time < Deadline /\ head = "original" /\ CanRenew
  /\ head' = "executor"
  /\ UNCHANGED <<time, status, work, sampled, pending, passed, claim>>

Next == Tick \/ Observe \/ Watch \/ Decide \/ Claim \/ Complete \/ Executor
Spec == Init /\ [][Next]_vars /\ WF_vars(Tick) /\ WF_vars(Observe)
        /\ WF_vars(Decide) /\ WF_vars(Claim) /\ WF_vars(Complete)

TypeOK ==
  /\ time \in 0..Deadline /\ head \in {"original", "keeper", "executor"}
  /\ status \in {"clear", "unknown", "pending"} /\ sampled \in 0..Deadline
  /\ work \in {"free", "read", "authorized", "registered"}
  /\ claim \in {"none", "stale", "early", "current"}
  /\ {pending, passed} \subseteq BOOLEAN
NoStaleRegistration == claim # "stale"
RespectHandoff == claim # "early"
NoExpiry == time = Deadline => head # "original"
TimeAdvances == <>(time = Deadline)
=============================================================================
