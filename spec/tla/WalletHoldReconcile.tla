------------------------- MODULE WalletHoldReconcile -------------------------
EXTENDS Naturals
\* One original stage and a successor in the same journal slot. A cooperating
\* writer can remove an expired unsubmitted stage or confirm a send.
\* The SDK may hold a distinct in-flight operation not yet saved to storage.
CONSTANTS Generations, BreakStale, BreakLate, BreakLost, BreakFailure,
          BreakDraft, BreakSchedule
VARIABLES gen, phase, held, draft, stale, bad, draftLost
vars == <<gen, phase, held, draft, stale, bad, draftLost>>
Active == phase \in {"saved","unknown"}
Target == IF Active THEN gen ELSE 0
Init ==
  /\ gen = 1 /\ phase = "saved" /\ held = 1
  /\ draft = TRUE /\ stale = 0 /\ bad = FALSE /\ draftLost = FALSE
Send ==
  /\ phase = "saved"
  /\ phase' = "unknown"
  /\ UNCHANGED <<gen, held, draft, stale, bad, draftLost>>
Close ==
  /\ Active
  /\ phase' = "closed"
  /\ stale' = gen
  /\ UNCHANGED <<gen, held, draft, bad, draftLost>>
Replace ==
  /\ phase = "closed" /\ gen < Generations
  /\ gen' = gen + 1 /\ phase' = "saved"
  /\ UNCHANGED <<held, draft, stale, bad, draftLost>>
\* A late cleanup or storage event may carry a now obsolete generation.
Late ==
  /\ stale > 0
  /\ LET clear == held = stale \/ BreakLate IN
     /\ held' = IF clear THEN 0 ELSE held
     /\ bad' = (bad \/ (clear /\ Active /\ held = gen))
  /\ stale' = 0
  /\ UNCHANGED <<gen, phase, draft, draftLost>>
ReadFailure ==
  /\ held > 0
  /\ held' = IF BreakFailure THEN 0 ELSE held
  /\ bad' = (bad \/ (BreakFailure /\ Active /\ held = gen))
  /\ UNCHANGED <<gen, phase, draft, stale, draftLost>>
Scan ==
  /\ LET next == IF BreakStale /\ stale # 0 /\ held = gen THEN 0
                 ELSE IF BreakLost /\ phase = "unknown" THEN 0 ELSE Target
     IN /\ held' = next
        /\ bad' = (bad \/ (next # gen /\ Active /\ held = gen))
  /\ draftLost' = (draftLost \/ (draft /\ BreakDraft))
  /\ draft' = (draft /\ ~BreakDraft)
  /\ UNCHANGED <<gen, phase, stale>>
Next == Send \/ Close \/ Replace \/ Late \/ ReadFailure \/ Scan
Spec == Init /\ [][Next]_vars /\ (BreakSchedule \/ WF_vars(Scan))
TypeOK == /\ gen \in 1..Generations /\ held \in 0..Generations /\ stale \in 0..gen
          /\ phase \in {"saved","unknown","closed"}
          /\ draft \in BOOLEAN /\ bad \in BOOLEAN /\ draftLost \in BOOLEAN
KeepCurrent == ~bad
KeepDraft == ~draftLost
CatchUp == <>[](held = Target)
=============================================================================
