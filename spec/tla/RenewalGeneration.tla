----------------------------- MODULE RenewalGeneration -----------------------------
EXTENDS Naturals
\* A single real SDK reservation covers the same coins on each attempt.
\* A caller can release a lapsed reservation independently of the library.
\* A stale callback still has the first signed journal, never the new one.
CONSTANTS Generations, BreakReuse, BreakLate, BreakUnknown, BreakDraft,
          BreakRelease, BreakSchedule
VARIABLES gen, phase, owned, cached, terminal, stale, dropped, leaked
vars == <<gen, phase, owned, cached, terminal, stale, dropped, leaked>>
Init ==
  /\ gen = 1 /\ phase = "unknown" /\ owned = 1 /\ cached = 1
  /\ terminal = 0 /\ stale = FALSE /\ dropped = FALSE /\ leaked = FALSE
\* Loss of the reply is not evidence that the registration failed.
Check ==
  /\ phase = "unknown"
  /\ owned' = IF BreakUnknown THEN 0 ELSE owned
  /\ dropped' = (dropped \/ BreakUnknown)
  /\ UNCHANGED <<gen, phase, cached, terminal, stale, leaked>>
\* The owner obtains a terminal record and releases its own SDK handle.
Retire ==
  /\ phase = "unknown" /\ gen < Generations
  /\ phase' = "retired" /\ owned' = 0 /\ terminal' = gen /\ stale' = TRUE
  /\ UNCHANGED <<gen, cached, dropped, leaked>>
Review ==
  /\ phase = "retired" /\ owned = 0
  /\ gen' = gen + 1 /\ phase' = "draft" /\ owned' = gen + 1
  /\ cached' = IF BreakReuse THEN cached ELSE gen + 1
  /\ UNCHANGED <<terminal, stale, dropped, leaked>>
Save ==
  /\ phase = "draft" /\ phase' = "saved"
  /\ UNCHANGED <<gen, owned, cached, terminal, stale, dropped, leaked>>
Register ==
  /\ phase = "saved" /\ phase' = "unknown"
  /\ UNCHANGED <<gen, owned, cached, terminal, stale, dropped, leaked>>
Late ==
  /\ stale /\ stale' = FALSE
  /\ LET clear == cached = terminal \/ BreakLate \/ (BreakDraft /\ phase = "draft")
     IN /\ dropped' = (dropped \/ (clear /\ owned = gen /\ gen # terminal))
        /\ owned' = IF clear /\ cached = owned THEN 0 ELSE owned
        /\ cached' = IF clear THEN 0 ELSE cached
  /\ UNCHANGED <<gen, phase, terminal, leaked>>
\* Failure before registration may release this attempt, never its predecessor.
Abort ==
  /\ phase \in {"draft", "saved"}
  /\ phase' = "done"
  /\ LET clear == owned = cached /\ ~BreakRelease
     IN /\ owned' = IF clear THEN 0 ELSE owned
        /\ leaked' = (leaked \/ ~clear)
  /\ cached' = 0
  /\ UNCHANGED <<gen, terminal, stale, dropped>>
Next == Check \/ Retire \/ Review \/ Save \/ Register \/ Late \/ Abort
Spec == Init /\ [][Next]_vars /\ (BreakSchedule \/ WF_vars(Review))
TypeOK == /\ gen \in 1..Generations /\ owned \in 0..gen /\ cached \in 0..gen
          /\ terminal \in 0..gen /\ stale \in BOOLEAN /\ dropped \in BOOLEAN /\ leaked \in BOOLEAN
          /\ phase \in {"draft","saved","unknown","retired","done"}
CurrentHandle == phase \in {"draft","saved","unknown"} /\ ~dropped => cached = gen
KeepCurrent == ~dropped
NoStrandedDraft == ~leaked
CanReview == (phase = "retired") ~> (phase = "draft")
=============================================================================
