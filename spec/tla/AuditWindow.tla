----------------------------- MODULE AuditWindow -----------------------------
EXTENDS Naturals
\* Two public registry observations surrounding the index and proof reads.
\* Other restart prerequisites are held true here. A proof is fresh at 2.
CONSTANTS Horizon, BreakInstance, BreakBuild, BreakFirst, BreakHistory,
          BreakActive, BreakCheck, BreakSchedule
VARIABLES phase, earlier, later, sameBuild, sameInstance, ready
vars == <<phase, earlier, later, sameBuild, sameInstance, ready>>
Report == [complete : BOOLEAN, active : BOOLEAN, last : 0..Horizon]
Init ==
  /\ phase = 0 /\ earlier \in Report /\ later = earlier
  /\ sameBuild = TRUE /\ sameInstance = TRUE /\ ready = FALSE
Read ==
  /\ phase = 0
  /\ later' \in Report /\ sameBuild' \in BOOLEAN /\ sameInstance' \in BOOLEAN
  /\ phase' = 1 /\ UNCHANGED <<earlier, ready>>
Eligible ==
  /\ earlier.complete /\ later.complete /\ sameBuild /\ sameInstance
  /\ ~earlier.active /\ ~later.active
  /\ earlier.last <= later.last /\ later.last < 2
Decide ==
  /\ phase = 1
  /\ ready' = ((sameBuild \/ BreakBuild) /\ (sameInstance \/ BreakInstance)
                /\ (earlier.complete \/ BreakFirst) /\ later.complete
                /\ (~earlier.active \/ BreakActive) /\ ~later.active
                /\ (earlier.last <= later.last \/ BreakHistory)
                /\ (later.last < 2 \/ BreakCheck))
  /\ phase' = 2
  /\ UNCHANGED <<earlier, later, sameBuild, sameInstance>>
Next == Read \/ Decide
Spec == Init /\ [][Next]_vars /\ WF_vars(Read) /\ (BreakSchedule \/ WF_vars(Decide))
TypeOK == /\ earlier \in Report /\ later \in Report /\ phase \in 0..2
          /\ ready \in BOOLEAN /\ sameBuild \in BOOLEAN /\ sameInstance \in BOOLEAN
NoFalseReady == ready => (phase = 2 /\ Eligible)
Completes == <>(phase = 2 /\ (ready = Eligible))
=============================================================================
