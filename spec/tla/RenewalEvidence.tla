------------------------- MODULE RenewalEvidence -------------------------
EXTENDS Naturals
\* A commitment is durably saved. An earlier reader may still try to
\* overwrite it. Index calls need not finish when their observer stops.
CONSTANTS Slots, BreakDeadline, BreakSlot, BreakCapacity, BreakWrite,
          BreakExpiry, BreakRetry, BreakLate, BreakVerify, BreakIndex, BreakSchedule, BreakTimely
VARIABLES phase, stalled, noise, indexed, saved, closed, repeated, stale
vars == <<phase, stalled, noise, indexed, saved, closed, repeated, stale>>
Init ==
  /\ phase = "idle" /\ stalled = 0 /\ noise \in BOOLEAN /\ indexed = FALSE
  /\ saved = TRUE /\ closed = FALSE /\ repeated = FALSE /\ stale = FALSE

\* A functioning dependency can still lose up to Slots-1 physical calls.
\* The noisy case has no progress assumption and can consume every slot.
CanStart == stalled < (IF BreakSlot THEN 1 ELSE Slots) \/ BreakCapacity
Start ==
  /\ phase = "idle" /\ CanStart
  /\ phase' = "read"
  /\ UNCHANGED <<stalled, noise, indexed, saved, closed, repeated, stale>>
Lose ==
  /\ phase = "read" /\ (noise \/ stalled < Slots - 1)
  /\ phase' = "waiting"
  /\ UNCHANGED <<stalled, noise, indexed, saved, closed, repeated, stale>>
Deadline ==
  /\ phase = "waiting" /\ ~BreakDeadline
  /\ phase' = "idle" /\ stalled' = stalled + 1
  /\ UNCHANGED <<noise, indexed, saved, closed, repeated, stale>>
Late ==
  /\ stalled > 0 /\ stalled' = stalled - 1
  /\ stale' = (stale \/ BreakLate)
  /\ UNCHANGED <<phase, noise, indexed, saved, closed, repeated>>
Index ==
  /\ ~indexed /\ ~BreakIndex /\ indexed' = TRUE
  /\ UNCHANGED <<phase, stalled, noise, saved, closed, repeated, stale>>
Observe ==
  /\ phase = "read"
  /\ phase' = IF indexed \/ BreakVerify THEN "confirmed" ELSE "idle"
  /\ closed' = (indexed \/ BreakVerify)
  /\ repeated' = (repeated \/ (~indexed /\ BreakRetry))
  /\ UNCHANGED <<stalled, noise, indexed, saved, stale>>
OldWriter ==
  /\ phase # "confirmed" /\ saved' = ~BreakWrite
  /\ UNCHANGED <<phase, stalled, noise, indexed, closed, repeated, stale>>
Expire ==
  /\ phase # "confirmed" /\ closed' = BreakExpiry
  /\ UNCHANGED <<phase, stalled, noise, indexed, saved, repeated, stale>>

Next == Start \/ Lose \/ Deadline \/ Late \/ Index \/ Observe \/ OldWriter \/ Expire
Spec == Init /\ [][Next]_vars /\ (BreakSchedule \/ WF_vars(Start))
        /\ WF_vars(Index) /\ WF_vars(Deadline) /\ WF_vars(Observe) /\ (BreakTimely \/ SF_vars(Observe))
TypeOK ==
  /\ phase \in {"idle","read","waiting","confirmed"} /\ stalled \in 0..Slots
  /\ {noise, indexed, saved, closed, repeated, stale} \subseteq BOOLEAN
Bounded == stalled + (IF phase \in {"read","waiting"} THEN 1 ELSE 0) <= Slots
KeepCommitment == saved
KeepReservation == closed => phase = "confirmed"
VerifyBeforeRelease == phase = "confirmed" => indexed
NoDuplicateJoin == ~repeated
LateCannotPublish == ~stale
CanConfirm == ~noise => <>(phase = "confirmed")
=============================================================================
