----------------------------- MODULE ProofResume ----------------------------
EXTENDS Naturals

\* RestoreHistory, RejectSibling, ResolveSibling: beacon/operator-proof.ts, OperatorProofGate.
\* ReadHold, Check, Publish, Rehold: beacon/service.ts, admissionPause and resumeAdmissions.
\* WriteMarker, Restart: beacon/repository.ts, setAdmissionHeld and admissionHold.
\* A completed marker retains the pre-write authorization across restart. The
\* running process rechecks the shared gate after the write. SQLite transactions
\* are atomic within a lane. No cross-database commit or live proof is modeled.

CONSTANTS MaxTime, MaxRestarts, FreshWindow, BreakLazyLoad, BreakStartup,
          BreakUnknown, BreakEquality, BreakFuture, BreakExpiry, BreakHistory,
          BreakBatch, BreakGlobal, BreakRecheck, BreakRestore

VARIABLES now, startedAt, loadedAt, rejectedAt, proofAt, vaultState, history,
          siblingRejectedAt, siblingBatch, phase, marker, approved, badPublish,
          restarts, stable, poll

vars == <<now, startedAt, loadedAt, rejectedAt, proofAt, vaultState, history,
          siblingRejectedAt, siblingBatch, phase, marker, approved, badPublish,
          restarts, stable, poll>>

Lanes == {"primary", "sibling"}
VaultStates == {"idle", "funded", "renewing"}
Phases == {"held", "checked", "written", "open"}
Max(a, b) == IF a > b THEN a ELSE b
LocalFloor == IF rejectedAt = 0 THEN loadedAt ELSE Max(startedAt, rejectedAt)
ChosenFloor ==
  IF rejectedAt = 0 THEN IF BreakUnknown THEN startedAt ELSE loadedAt
  ELSE IF BreakLazyLoad THEN Max(loadedAt, rejectedAt)
  ELSE IF BreakStartup THEN rejectedAt
  ELSE LocalFloor

Fresh == proofAt <= now /\ now <= proofAt + FreshWindow
PotentiallyFresh == (BreakFuture \/ proofAt <= now) /\ (BreakExpiry \/ now <= proofAt + FreshWindow)
OperatorReady == history = Lanes /\ ~siblingBatch /\ proofAt > siblingRejectedAt
AllowedOperator ==
  /\ BreakHistory \/ history = Lanes
  /\ BreakBatch \/ ~siblingBatch
  /\ BreakGlobal \/ proofAt > siblingRejectedAt

Init ==
  /\ now = 2 /\ startedAt = 1 /\ loadedAt = 0
  /\ rejectedAt \in 0..2 /\ proofAt \in 1..(MaxTime + 1)
  /\ vaultState \in VaultStates /\ history = {}
  /\ siblingRejectedAt \in 0..1 /\ siblingBatch = (siblingRejectedAt > 0)
  /\ phase = "held" /\ marker = FALSE /\ approved = FALSE /\ badPublish = FALSE
  /\ restarts = 0 /\ stable = FALSE /\ poll = FALSE

ReadHold ==
  /\ loadedAt = 0 /\ phase = "held"
  /\ loadedAt' = now
  /\ UNCHANGED <<now, startedAt, rejectedAt, proofAt, vaultState, history,
                 siblingRejectedAt, siblingBatch, phase, marker, approved, badPublish,
                 restarts, stable, poll>>

RestoreHistory(lane) ==
  /\ lane \notin history /\ history' = history \cup {lane}
  /\ UNCHANGED <<now, startedAt, loadedAt, rejectedAt, proofAt, vaultState,
                 siblingRejectedAt, siblingBatch, phase, marker, approved, badPublish,
                 restarts, stable, poll>>

RejectSibling ==
  /\ ~stable /\ siblingRejectedAt < 2
  /\ siblingRejectedAt' = now /\ siblingBatch' = TRUE
  /\ UNCHANGED <<now, startedAt, loadedAt, rejectedAt, proofAt, vaultState, history,
                 phase, marker, approved, badPublish, restarts, stable, poll>>

ResolveSibling ==
  /\ siblingBatch /\ siblingBatch' = FALSE
  /\ UNCHANGED <<now, startedAt, loadedAt, rejectedAt, proofAt, vaultState, history,
                 siblingRejectedAt, phase, marker, approved, badPublish, restarts, stable, poll>>

Check ==
  /\ phase = "held" /\ vaultState = "idle" /\ loadedAt > 0
  /\ IF BreakEquality THEN proofAt >= ChosenFloor ELSE proofAt > ChosenFloor
  /\ AllowedOperator /\ PotentiallyFresh
  /\ approved' = (proofAt > LocalFloor /\ OperatorReady /\ Fresh)
  /\ phase' = "checked"
  /\ UNCHANGED <<now, startedAt, loadedAt, rejectedAt, proofAt, vaultState, history,
                 siblingRejectedAt, siblingBatch, marker, badPublish, restarts, stable, poll>>

WriteMarker ==
  /\ phase = "checked"
  /\ phase' = "written" /\ marker' = TRUE
  /\ UNCHANGED <<now, startedAt, loadedAt, rejectedAt, proofAt, vaultState, history,
                 siblingRejectedAt, siblingBatch, approved, badPublish, restarts, stable, poll>>

Publish ==
  /\ phase = "written"
  /\ BreakRecheck \/ (OperatorReady /\ Fresh)
  /\ phase' = "open"
  /\ badPublish' = (badPublish \/ ~(OperatorReady /\ Fresh))
  /\ UNCHANGED <<now, startedAt, loadedAt, rejectedAt, proofAt, vaultState, history,
                 siblingRejectedAt, siblingBatch, marker, approved, restarts, stable, poll>>

Rehold ==
  /\ phase = "written" /\ ~(OperatorReady /\ Fresh)
  /\ phase' = "held" /\ marker' = FALSE /\ approved' = FALSE
  /\ UNCHANGED <<now, startedAt, loadedAt, rejectedAt, proofAt, vaultState, history,
                 siblingRejectedAt, siblingBatch, badPublish, restarts, stable, poll>>

Restart ==
  /\ ~stable /\ restarts < MaxRestarts
  /\ restarts' = restarts + 1 /\ startedAt' = now /\ loadedAt' = 0 /\ history' = {}
  /\ phase' = IF marker /\ ~BreakRestore THEN "open" ELSE "held"
  /\ approved' = (marker /\ approved)
  /\ UNCHANGED <<now, rejectedAt, proofAt, vaultState, siblingRejectedAt, siblingBatch,
                 marker, badPublish, stable, poll>>

Tick ==
  /\ ~stable /\ now < MaxTime /\ now' = now + 1
  /\ UNCHANGED <<startedAt, loadedAt, rejectedAt, proofAt, vaultState, history,
                 siblingRejectedAt, siblingBatch, phase, marker, approved, badPublish,
                 restarts, stable, poll>>

Stabilize ==
  /\ ~stable /\ stable' = TRUE
  /\ UNCHANGED <<now, startedAt, loadedAt, rejectedAt, proofAt, vaultState, history,
                 siblingRejectedAt, siblingBatch, phase, marker, approved, badPublish, restarts, poll>>

Poll ==
  /\ stable /\ phase = "held" /\ poll' = ~poll
  /\ UNCHANGED <<now, startedAt, loadedAt, rejectedAt, proofAt, vaultState, history,
                 siblingRejectedAt, siblingBatch, phase, marker, approved, badPublish, restarts, stable>>

Next ==
  ReadHold \/ (\E lane \in Lanes : RestoreHistory(lane)) \/ RejectSibling \/ ResolveSibling \/
  Check \/ WriteMarker \/ Publish \/ Rehold \/ Restart \/ Tick \/ Stabilize \/ Poll

Spec ==
  /\ Init /\ [][Next]_vars
  /\ \A lane \in Lanes : WF_vars(RestoreHistory(lane))
  /\ WF_vars(ReadHold) /\ WF_vars(ResolveSibling)
  /\ WF_vars(Check) /\ WF_vars(WriteMarker) /\ WF_vars(Publish) /\ WF_vars(Rehold)

TypeOK ==
  /\ now \in 2..MaxTime /\ startedAt \in 1..now /\ loadedAt \in {0} \cup (startedAt..now)
  /\ rejectedAt \in 0..2 /\ proofAt \in 1..(MaxTime + 1)
  /\ vaultState \in VaultStates /\ history \subseteq Lanes
  /\ siblingRejectedAt \in 0..now /\ phase \in Phases
  /\ {siblingBatch, marker, approved, badPublish, stable, poll} \subseteq BOOLEAN
  /\ restarts \in 0..MaxRestarts

CheckedBeforeWrite == phase # "held" => approved
MarkerSurvivesRestart == marker = (phase \in {"written", "open"})
RecheckedBeforePublish == ~badPublish

\* Time remains within the observed proof window after Stabilize. History reads
\* and an outstanding sibling settlement eventually finish. No further failure
\* or restart occurs. The proof already funded after this timed hold's startup.
EligibleAfterLoad ==
  /\ stable /\ restarts > 0 /\ vaultState = "idle" /\ rejectedAt > 0
  /\ Fresh /\ proofAt > Max(startedAt, rejectedAt) /\ proofAt > siblingRejectedAt

EventuallyResumes == EligibleAfterLoad ~> phase = "open"
DelayedReadResumes == (EligibleAfterLoad /\ loadedAt > proofAt) ~> phase = "open"
=============================================================================
