---------------------------- MODULE FinalizationScan ----------------------------
EXTENDS Naturals, FiniteSets

\* Begin/Wrap/PageTarget/PageTail: beacon/finalizer.ts KeeperFinalizer.recover.
\* Record: beacon/finalization-store.ts SQLiteFinalizations.prepare.
\* queued is the captured part of the journal. afterHorizon contains newer rows.
\* Tail rows represent distinct disposable entries, with up to TailLimit queued.
\* One worker slot per scope. The poisoned scope can hold a slot indefinitely.

CONSTANTS ScopeCount, TailLimit, MaxCrashes, BreakHorizon, BreakIsolation, BreakCursor
VARIABLES scans, running, crashes
vars == <<scans, running, crashes>>

Scopes == 1..ScopeCount
Poisoned == ScopeCount
Statuses == {"waiting", "ready", "running", "done"}
Jobs == {"free", "tail", "target"}

Init ==
  /\ running = TRUE /\ crashes = 0
  /\ scans = [s \in Scopes |-> [
       sweeping |-> FALSE, passedTarget |-> FALSE, queued |-> 1, afterHorizon |-> 0,
       target |-> "waiting", job |-> "free", skippedReady |-> FALSE
     ]]

HasSlot(s) ==
  /\ scans[s].job = "free"
  /\ ~BreakIsolation \/ \A other \in Scopes : scans[other].job = "free"

Record(s) ==
  LET r == scans[s] IN
  /\ running /\ r.queued + r.afterHorizon < TailLimit
  /\ scans' = IF r.sweeping /\ ~BreakHorizon
       THEN [scans EXCEPT ![s].afterHorizon = @ + 1]
       ELSE [scans EXCEPT ![s].queued = @ + 1]
  /\ UNCHANGED <<running, crashes>>

ReadAvailable(s) ==
  /\ running /\ s # Poisoned /\ scans[s].target = "waiting"
  /\ scans' = [scans EXCEPT ![s].target = "ready"]
  /\ UNCHANGED <<running, crashes>>

Begin(s) ==
  /\ running /\ ~scans[s].sweeping
  /\ scans' = [scans EXCEPT ![s].sweeping = TRUE, ![s].passedTarget = FALSE]
  /\ UNCHANGED <<running, crashes>>

PageTarget(s) ==
  LET r == scans[s] IN
  /\ running /\ r.sweeping /\ ~r.passedTarget
  /\ r.target # "ready" \/ HasSlot(s) \/ BreakCursor
  /\ scans' = [scans EXCEPT ![s].passedTarget = TRUE,
       ![s].skippedReady = @ \/ (r.target = "ready" /\ ~HasSlot(s)),
       ![s].target = IF r.target = "ready" /\ HasSlot(s) THEN "running" ELSE @,
       ![s].job = IF r.target = "ready" /\ HasSlot(s) THEN "target" ELSE @]
  /\ UNCHANGED <<running, crashes>>

PageTail(s) ==
  LET r == scans[s] IN
  /\ running /\ r.sweeping /\ r.passedTarget /\ r.queued > 0 /\ HasSlot(s)
  /\ scans' = [scans EXCEPT ![s].queued = @ - 1, ![s].job = "tail"]
  /\ UNCHANGED <<running, crashes>>

Finish(s) ==
  LET r == scans[s] IN
  /\ running /\ s # Poisoned /\ r.job # "free"
  /\ scans' = [scans EXCEPT ![s].job = "free",
       ![s].target = IF r.job = "target" THEN "done" ELSE @]
  /\ UNCHANGED <<running, crashes>>

Wrap(s) ==
  LET r == scans[s] IN
  /\ running /\ r.sweeping /\ r.passedTarget /\ r.queued = 0
  /\ scans' = [scans EXCEPT ![s].sweeping = FALSE, ![s].queued = r.afterHorizon,
       ![s].afterHorizon = 0]
  /\ UNCHANGED <<running, crashes>>

Crash ==
  /\ running /\ crashes < MaxCrashes
  /\ running' = FALSE /\ crashes' = crashes + 1
  /\ scans' = [s \in Scopes |->
       LET r == scans[s] IN
       [r EXCEPT !.sweeping = FALSE, !.passedTarget = FALSE, !.job = "free",
          !.queued = r.queued + r.afterHorizon, !.afterHorizon = 0,
          !.target = IF r.target = "running" THEN "ready" ELSE @]]

Restart ==
  /\ ~running /\ running' = TRUE
  /\ UNCHANGED <<scans, crashes>>

Next == Crash \/ Restart \/
  \E s \in Scopes : Record(s) \/ ReadAvailable(s) \/ Begin(s) \/
    PageTarget(s) \/ PageTail(s) \/ Finish(s) \/ Wrap(s)

Spec ==
  /\ Init /\ [][Next]_vars /\ WF_vars(Restart)
  /\ \A s \in Scopes : WF_vars(ReadAvailable(s))
  /\ \A s \in Scopes : WF_vars(Begin(s))
  /\ \A s \in Scopes : WF_vars(PageTarget(s))
  /\ \A s \in Scopes : WF_vars(PageTail(s))
  /\ \A s \in Scopes : WF_vars(Finish(s))
  /\ \A s \in Scopes : WF_vars(Wrap(s))

TypeOK ==
  /\ running \in BOOLEAN /\ crashes \in 0..MaxCrashes
  /\ scans \in [Scopes -> [sweeping : BOOLEAN, passedTarget : BOOLEAN,
       target : Statuses, job : Jobs, skippedReady : BOOLEAN,
       queued : 0..TailLimit, afterHorizon : 0..TailLimit]]
  /\ \A s \in Scopes : scans[s].queued + scans[s].afterHorizon <= TailLimit

ReadyRowPreserved == \A s \in Scopes : ~scans[s].skippedReady
FairRecovery == \A s \in Scopes \ {Poisoned} : <> (scans[s].target = "done")
=============================================================================
