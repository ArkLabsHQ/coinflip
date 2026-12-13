----------------------------- MODULE WorkerConnect -----------------------------
EXTENDS Naturals

\* Begin/Resolve/Expire: packages/server/src/beacon/service.ts BeaconService.connect.
\* HasCapacity/ReleaseLate: packages/server/src/pool/reads.ts PoolReads.run and waitForRead.
\* Work: BeaconService.runTick, supervise and recoverReceipt after a successful connection.
CONSTANTS Slots, SharedLimit, Stalled, BreakIsolation, BreakCapacity, BreakLate,
          BreakCoalescing
VARIABLES connections
vars == <<connections>>

Scopes == {"keeper", "wager", "liquidity", "guest"}
MaxLost(scope) == IF scope = Stalled THEN Slots ELSE Slots - 1
Stages == {"idle", "opening", "ready", "working", "late"}
Physical(scope) == connections[scope].opening + connections[scope].late

RECURSIVE Total(_)
Total(scopes) ==
  IF scopes = {} THEN 0
  ELSE LET scope == CHOOSE s \in scopes : TRUE
       IN Physical(scope) + Total(scopes \ {scope})

Init ==
  connections = [scope \in Scopes |-> [
    stage |-> "idle", opening |-> 0, late |-> 0, expired |-> 0
  ]]

HasCapacity(scope) ==
  /\ BreakCapacity \/ Physical(scope) < Slots
  /\ ~BreakIsolation \/ Total(Scopes) < SharedLimit

Begin(scope) ==
  \* Parallel callers wait on the same pending result. The mutation starts a second handshake.
  /\ \/ connections[scope].stage = "idle"
     \/ BreakCoalescing /\ connections[scope].stage = "opening"
  /\ HasCapacity(scope)
  /\ connections' = [connections EXCEPT ![scope].stage = "opening",
       ![scope].opening = @ + 1]

Expire(scope) ==
  /\ connections[scope].stage = "opening"
  /\ connections[scope].expired < MaxLost(scope)
  /\ connections' = [connections EXCEPT ![scope].stage = "idle", ![scope].opening = 0,
       ![scope].late = @ + 1, ![scope].expired = @ + 1]

Resolve(scope) ==
  /\ connections[scope].stage = "opening"
  /\ connections' = [connections EXCEPT ![scope].stage = "ready", ![scope].opening = 0]

ReleaseLate(scope) ==
  /\ connections[scope].late > 0
  /\ connections' = [connections EXCEPT ![scope].late = @ - 1,
       ![scope].stage = IF BreakLate /\ @ \in {"ready", "working"} THEN "late" ELSE @]

Work(scope) ==
  /\ connections[scope].stage = "ready"
  /\ connections' = [connections EXCEPT ![scope].stage = "working"]

Next ==
  \E scope \in Scopes : Begin(scope) \/ Expire(scope) \/
    Resolve(scope) \/ ReleaseLate(scope) \/ Work(scope)

Spec ==
  /\ Init /\ [][Next]_vars
  /\ \A scope \in Scopes : WF_vars(Begin(scope))
  /\ \A scope \in Scopes : WF_vars(Expire(scope))
  /\ \A scope \in Scopes \ {Stalled} : WF_vars(Resolve(scope))
  /\ \A scope \in Scopes : WF_vars(Work(scope))

TypeOK ==
  connections \in [Scopes -> [
    stage : Stages, opening : 0..(Slots + 1), late : 0..Slots, expired : 0..Slots
  ]]

PhysicalCapacity == \A scope \in Scopes : Physical(scope) <= Slots
OneHandshakePerScope == \A scope \in Scopes : connections[scope].opening <= 1
PriorReplyCannotReplaceClient == \A scope \in Scopes : connections[scope].stage # "late"

KeeperWorks == <> (connections["keeper"].stage = "working")
HealthyScopesWork ==
  \A scope \in Scopes \ {Stalled} : <> (connections[scope].stage = "working")
================================================================================
