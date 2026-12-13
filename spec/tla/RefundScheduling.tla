------------------------- MODULE RefundScheduling --------------------------
EXTENDS Naturals
(*
  executeBeaconStep -> refundNextBeaconOrder -> chooseRefund.
  Two expired, unspent orders on distinct inputs, each at the front of its
  class. After one completes, a steady backlog can keep that class nonempty.
  A worker can lose its read before dispatch. No vault spend is available.
*)
CONSTANTS BreakRecovery, BreakFairness, MaxDrops
VARIABLES waiting, first, chosen, mode, drops
vars == <<waiting, first, chosen, mode, drops>>
Kinds == {"wager", "lp"}
Other(k) == IF k = "wager" THEN "lp" ELSE "wager"

Init ==
  /\ waiting = Kinds /\ first = "wager" /\ chosen = "none" /\ drops = 0
  /\ mode \in {"recovery", "maintenance", "retired", "settlementFailure"}

Scan ==
  /\ chosen = "none" /\ waiting # {}
  /\ chosen' = IF BreakRecovery /\ mode \in {"recovery", "retired"} THEN "wager" ELSE first
  /\ UNCHANGED <<waiting, first, mode, drops>>

LoseRead ==
  /\ chosen # "none" /\ drops < MaxDrops
  /\ drops' = drops + 1 /\ chosen' = "none"
  /\ UNCHANGED <<waiting, first, mode>>

Dispatch ==
  /\ chosen # "none"
  /\ waiting' = waiting \ {chosen}
  /\ first' = IF BreakFairness THEN "wager" ELSE Other(chosen)
  /\ chosen' = "none"
  /\ UNCHANGED <<mode, drops>>

Next == Scan \/ LoseRead \/ Dispatch
Spec == Init /\ [][Next]_vars /\ WF_vars(Scan) /\ WF_vars(Dispatch)

TypeOK ==
  /\ first \in Kinds /\ chosen \in Kinds \cup {"none"}
  /\ waiting \subseteq Kinds /\ drops \in 0..MaxDrops
  /\ mode \in {"recovery", "maintenance", "retired", "settlementFailure"}
BothServed == <>(waiting = {})
=============================================================================
