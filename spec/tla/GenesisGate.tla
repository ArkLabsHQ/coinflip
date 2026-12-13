----------------------------- MODULE GenesisGate -----------------------------
EXTENDS Naturals

\* Verify/SaveIntent/Send/Finalize/Reconcile/Activate:
\* packages/lib/src/pool-game-vault.ts, bootstrapPool and confirm.
\* Reject/Refresh: packages/server/src/beacon/operator-proof.ts, assertCurrent.
\*
\* One immutable signed genesis and one keeper at a time. Current compresses
\* verified scheme, recent funding, complete history and no unresolved batch.
\* An operator response may be lost before acceptance or after one-shot
\* finalization. The two-step path starts with durable finalization bytes.
\* Network lag hides an accepted spend until Observe. No decision uses
\* absence of an indexed output as definitive proof that a send failed.

CONSTANTS MaxCrashes, MaxFaults, BreakStaleGate, BreakIntentGate, BreakRecovery, BreakPlan, BreakPending
VARIABLES proof, recovery, faults, crashes, local, journal, operator, seen, plan, unsafe
vars == <<proof, recovery, faults, crashes, local, journal, operator, seen, plan, unsafe>>

\* Pending has a valid packet and spent input but no indexed return output.
\* quicknet-check.ts inspectReturn requires indexedPoolSpendInputs as well.
Current == proof = "current"
Compatible == Current \/ (BreakPending /\ proof = "pending")
Held == journal = "checkpoints"
Indexed == operator = "finalized" /\ seen

Init ==
  /\ proof \in {"current", "pending"} /\ recovery \in {"restores", "stays-down"}
  /\ faults = 0 /\ crashes = 0 /\ local = "start" /\ journal = "signed"
  /\ operator = "empty" /\ seen = FALSE /\ plan = "original" /\ unsafe = FALSE

ReadProof ==
  /\ local = "start" /\ journal \in {"signed", "intent"} /\ ~Indexed
  /\ (Compatible \/ (BreakIntentGate /\ journal = "intent" /\ crashes > 0))
  /\ local' = IF Compatible THEN "checked" ELSE "unchecked"
  /\ UNCHANGED <<proof, recovery, faults, crashes, journal, operator, seen, plan, unsafe>>

SaveIntent ==
  /\ local \in {"checked", "unchecked"} /\ journal \in {"signed", "intent"}
  /\ local' = IF local = "unchecked" THEN "bypassed" ELSE "ready"
  /\ journal' = "intent"
  /\ UNCHANGED <<proof, recovery, faults, crashes, operator, seen, plan, unsafe>>

LoseProof ==
  /\ Current /\ faults < MaxFaults
  /\ proof' \in {"rejected", "expired", "history-missing"} /\ faults' = faults + 1
  /\ UNCHANGED <<recovery, crashes, local, journal, operator, seen, plan, unsafe>>

Refresh ==
  /\ recovery = "restores" /\ ~Current
  /\ proof' = "current"
  /\ UNCHANGED <<recovery, faults, crashes, local, journal, operator, seen, plan, unsafe>>

Crash ==
  /\ crashes < MaxCrashes /\ local # "down" /\ journal # "active"
  /\ local' = "down" /\ crashes' = crashes + 1
  /\ UNCHANGED <<proof, recovery, faults, journal, operator, seen, plan, unsafe>>

Restart ==
  /\ local = "down" /\ local' = "start"
  /\ plan' = IF BreakPlan /\ journal = "intent" THEN "replacement" ELSE plan
  /\ UNCHANGED <<proof, recovery, faults, crashes, journal, operator, seen, unsafe>>

Send ==
  /\ journal = "intent" /\ local \in {"ready", "bypassed"} /\ ~Indexed
  /\ (Compatible \/ BreakStaleGate \/ local = "bypassed")
  /\ unsafe' = (unsafe \/ ~Current)
  \* Before acceptance a lost request can leave just the journal intent.
  \* After acceptance without a reply, the one-shot input is already spent.
  /\ operator' \in IF operator = "empty" THEN {"empty", "accepted", "finalized"}
                  ELSE {operator}
  /\ journal' = IF operator' = "accepted" THEN "checkpoints" ELSE journal
  /\ local' = "start"
  /\ UNCHANGED <<proof, recovery, faults, crashes, seen, plan>>

Finalize ==
  /\ local # "down" /\ Held /\ operator = "accepted"
  /\ (~BreakRecovery \/ Current)
  /\ operator' = "finalized" /\ local' = "start"
  /\ UNCHANGED <<proof, recovery, faults, crashes, journal, seen, plan, unsafe>>

Observe ==
  /\ operator = "finalized" /\ ~seen /\ seen' = TRUE
  /\ UNCHANGED <<proof, recovery, faults, crashes, local, journal, operator, plan, unsafe>>

Reconcile ==
  /\ local # "down" /\ journal \in {"intent", "checkpoints"} /\ Indexed
  /\ (~BreakRecovery \/ Current)
  /\ journal' = "confirmed" /\ local' = "start"
  /\ UNCHANGED <<proof, recovery, faults, crashes, operator, seen, plan, unsafe>>

Activate ==
  /\ local # "down" /\ journal = "confirmed"
  /\ (~BreakRecovery \/ Current)
  /\ journal' = "active"
  /\ UNCHANGED <<proof, recovery, faults, crashes, local, operator, seen, plan, unsafe>>

Next == ReadProof \/ SaveIntent \/ LoseProof \/ Refresh \/
        Crash \/ Restart \/ Send \/ Finalize \/ Observe \/ Reconcile \/ Activate

\* With finite crashes and proof failures, progress assumes eventual replay
\* of the plan and an available index. Arkade acceptance is fair for repeat
\* sends. Proof recovery is required only before a successful initial send.
Spec == Init /\ [][Next]_vars
        /\ WF_vars(Refresh) /\ WF_vars(Restart)
        /\ WF_vars(ReadProof) /\ WF_vars(SaveIntent)
        /\ SF_vars(Send /\ operator' # "empty")
        /\ WF_vars(Finalize) /\ WF_vars(Observe)
        /\ WF_vars(Reconcile) /\ WF_vars(Activate)

TypeOK ==
  /\ proof \in {"current", "pending", "rejected", "expired", "history-missing"}
  /\ recovery \in {"restores", "stays-down"} /\ faults \in 0..MaxFaults
  /\ crashes \in 0..MaxCrashes /\ local \in {"start", "checked", "ready", "unchecked", "bypassed", "down"}
  /\ journal \in {"signed", "intent", "checkpoints", "confirmed", "active"}
  /\ operator \in {"empty", "accepted", "finalized"} /\ seen \in BOOLEAN
  /\ plan \in {"original", "replacement"} /\ unsafe \in BOOLEAN

FreshAtSend == ~unsafe
ExactPlan == plan = "original"
IndexedBeforeActive == (journal \in {"confirmed", "active"}) => Indexed
ReachesActivation == (recovery = "restores" \/ operator # "empty") ~> (journal = "active")
=============================================================================
