------------------------- MODULE RefundScheduling --------------------------
EXTENDS Naturals
(*
  BeaconService.start -> supervise -> refundNextBeaconOrder -> chooseRefund.
  Two expired, unspent orders on distinct inputs, each at the front of its
  class. After one completes, a steady backlog can keep that class nonempty.
  One other source in each discovery page may be unavailable indefinitely.
  Successful foreground transfers may occur more often than timer pulses.
*)
CONSTANTS BreakRecovery, BreakFairness, BreakClock, BreakCancel, BreakPage, MaxDrops
VARIABLES waiting, first, chosen, mode, drops, elapsed, parity
vars == <<waiting, first, chosen, mode, drops, elapsed, parity>>
Kinds == {"wager", "lp"}
Modes == {"recovery", "maintenance", "retired", "settlementFailure", "busy"}
Other(k) == IF k = "wager" THEN "lp" ELSE "wager"

Init ==
  /\ waiting = Kinds /\ first = "wager" /\ chosen = "none" /\ drops = 0
  /\ mode \in Modes /\ elapsed = 0 /\ parity = 0

\* A successful standalone LP fill does not consume an expired order.
\* A turn-scoped timer or AbortSignal loses the scheduled or pending read.
Foreground ==
  /\ mode = "busy" /\ waiting # {}
  /\ parity' = 1 - parity
  /\ elapsed' = IF BreakClock THEN 0 ELSE elapsed
  /\ chosen' = IF BreakCancel THEN "none" ELSE chosen
  /\ UNCHANGED <<waiting, first, mode, drops>>

Pulse ==
  /\ elapsed < 2 /\ chosen = "none" /\ waiting # {}
  /\ elapsed' = elapsed + 1
  /\ UNCHANGED <<waiting, first, chosen, mode, drops, parity>>

Scan ==
  /\ elapsed = 2 /\ chosen = "none" /\ waiting # {}
  /\ chosen' = IF BreakRecovery /\ mode \in {"recovery", "retired"} THEN "wager" ELSE first
  /\ elapsed' = 0
  /\ UNCHANGED <<waiting, first, mode, drops, parity>>

\* Healthy reads eventually complete. A rejected neighbour can otherwise
\* cause an infinite series of successful scans returning no usable orders.
LoseRead ==
  /\ chosen # "none" /\ (drops < MaxDrops \/ BreakPage)
  /\ drops' = IF drops < MaxDrops THEN drops + 1 ELSE drops
  /\ chosen' = "none"
  /\ UNCHANGED <<waiting, first, mode, elapsed, parity>>

Dispatch ==
  /\ chosen # "none"
  /\ waiting' = waiting \ {chosen}
  /\ first' = IF BreakFairness THEN "wager" ELSE Other(chosen)
  /\ chosen' = "none"
  /\ UNCHANGED <<mode, drops, elapsed, parity>>

Next == Foreground \/ Pulse \/ Scan \/ LoseRead \/ Dispatch
Spec == Init /\ [][Next]_vars /\ WF_vars(Pulse) /\ WF_vars(Scan) /\ WF_vars(Dispatch)

TypeOK ==
  /\ first \in Kinds /\ chosen \in Kinds \cup {"none"}
  /\ waiting \subseteq Kinds /\ drops \in 0..MaxDrops
  /\ mode \in Modes /\ elapsed \in 0..2 /\ parity \in 0..1
  /\ (chosen # "none" => elapsed = 0)
BothServed == <>(waiting = {})
=============================================================================
