---------------------- MODULE RenewalFinalization ----------------------
EXTENDS Naturals
CONSTANTS Observers, BreakExpiry, BreakAppend, BreakOrder, BreakLate,
          BreakRelease, BreakMatch, BreakReceipt, BreakIndex, BreakRetry,
          BreakCleanup, BreakIsolation
VARIABLES row, replay, clock, observer, handler, failed, index, hold, other
vars == <<row, replay, clock, observer, handler, failed, index, hold, other>>
Init ==
  /\ row = "open" /\ replay = FALSE /\ clock = FALSE /\ observer = 0
  /\ handler = FALSE /\ failed = FALSE /\ index = "absent"
  /\ hold = TRUE /\ other = "pending"
Lapse ==
  /\ ~clock /\ clock' = TRUE
  /\ UNCHANGED <<row, replay, observer, handler, failed, index, hold, other>>
Read ==
  /\ clock /\ row = "open" /\ ~replay /\ observer < Observers
  /\ observer' = observer + 1
  /\ hold' = IF BreakRelease THEN FALSE ELSE hold
  /\ UNCHANGED <<row, replay, clock, handler, failed, index, other>>
Abort ==
  /\ observer > 0 /\ row = "open" /\ ~BreakCleanup
  /\ (~replay \/ BreakExpiry \/ (failed /\ BreakLate))
  /\ row' = "aborted"
  /\ UNCHANGED <<replay, clock, observer, handler, failed, index, hold, other>>
Append ==
  /\ ~replay /\ (row = "open" \/ BreakAppend)
  /\ replay' = TRUE
  /\ UNCHANGED <<row, clock, observer, handler, failed, index, hold, other>>
Submit ==
  /\ row = "open" /\ (replay \/ BreakOrder) /\ ~handler
  /\ handler' = TRUE
  /\ UNCHANGED <<row, replay, clock, observer, failed, index, hold, other>>
Fail ==
  /\ handler /\ ~failed /\ row = "open" /\ failed' = TRUE
  /\ UNCHANGED <<row, replay, clock, observer, handler, index, hold, other>>
Mismatch ==
  /\ handler /\ index = "absent" /\ index' = "different"
  /\ UNCHANGED <<row, replay, clock, observer, handler, failed, hold, other>>
Observe ==
  /\ handler /\ index # "exact" /\ ~BreakIndex /\ index' = "exact"
  /\ UNCHANGED <<row, replay, clock, observer, handler, failed, hold, other>>
Confirm ==
  /\ row = "open" /\ replay /\ ~BreakRetry
  /\ (index = "exact" \/ (BreakMatch /\ index = "different") \/ BreakReceipt)
  /\ row' = "verified"
  /\ UNCHANGED <<replay, clock, observer, handler, failed, index, hold, other>>
Release ==
  /\ row # "open" /\ hold /\ hold' = FALSE
  /\ UNCHANGED <<row, replay, clock, observer, handler, failed, index, other>>
Independent ==
  /\ other = "pending" /\ (~BreakIsolation \/ row # "open")
  /\ other' = "done"
  /\ UNCHANGED <<row, replay, clock, observer, handler, failed, index, hold>>
Next == Lapse \/ Read \/ Abort \/ Append \/ Submit \/ Fail \/ Mismatch
        \/ Observe \/ Confirm \/ Release \/ Independent
Spec == Init /\ [][Next]_vars /\ WF_vars(Lapse) /\ WF_vars(Read) /\ WF_vars(Abort)
        /\ WF_vars(Observe) /\ WF_vars(Confirm) /\ WF_vars(Release) /\ WF_vars(Independent)
TypeOK ==
  /\ row \in {"open","aborted","verified"} /\ observer \in 0..Observers
  /\ {replay, clock, handler, failed, hold} \subseteq BOOLEAN
  /\ index \in {"absent","different","exact"} /\ other \in {"pending","done"}
FinalizationSurvives == replay => row # "aborted"
PersistBeforeHandler == handler => replay
HoldUntilTerminal == ~hold => row # "open"
ExactReceipt == row = "verified" => index = "exact"
VisibleCompletes == handler ~> ~hold
IncompleteClears == <>(replay \/ ~hold)
OtherProgress == <>(other = "done")
=======================================================================
