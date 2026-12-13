------------------------- MODULE MixedScheduling ---------------------------
EXTENDS Naturals, FiniteSets

(*
  beacon-vault.ts: executeBeaconStep reads queues and submits the winner.
  beacon-scheduling.ts: planMixedBatch chooses policy and records commits.
  The two visible wagers represent a replenished prefix in queue order.
  The LP request represents the first eligible queued transfer. Each lane
  has one target wager from the baseline and one target LP request. After a
  target fills, equivalent unrelated demand keeps that class nonempty.
  Settlement, renewal, quote validation and discovery are abstracted away.
  A ready lane keeps getting turns with valid inputs until its targets fill.
  A second lane may be blocked indefinitely waiting for its own settlement.
*)

CONSTANTS MaxDrops, AlwaysWagers, AlwaysLiquidity, SkipPostLimits,
          CountReject, SkipRecheck, CoupleVaults
VARIABLES scenario, enabled, lanes
vars == <<scenario, enabled, lanes>>

Vaults == {1, 2}
Tickets == {1, 2}
Classes == {"wager", "lp"}
Scenarios == {"withdraw", "deposit", "standalone", "compatible", "expanded"}
Idle == [tickets |-> {}, liquidity |-> FALSE]
Drafts == [tickets : SUBSET Tickets, liquidity : BOOLEAN]
EmptyLane == [preferWagers |-> FALSE, remaining |-> Classes, draft |-> Idle,
              stale |-> FALSE, drops |-> 0, invalid |-> FALSE,
              rejectionChangedTurn |-> FALSE]

Stake(w) == IF w = 1 THEN 5 ELSE 4
Exposure(w) == IF w = 1 THEN 7 ELSE 5
Total(values, selected) ==
  (IF 1 \in selected THEN values[1] ELSE 0) +
  (IF 2 \in selected THEN values[2] ELSE 0)

Fit(nav, selected) ==
  /\ Total([w \in Tickets |-> Stake(w)], selected) <= 100 - nav
  /\ Total([w \in Tickets |-> Exposure(w)], selected) <= nav \div 5

\* Bound the production queue selector to two tickets. Retain the oldest
\* individually eligible ticket, then include the second if both fit.
Select(nav) ==
  IF Fit(nav, Tickets) THEN Tickets
  ELSE IF Fit(nav, {1}) THEN {1}
  ELSE IF Fit(nav, {2}) THEN {2}
  ELSE {}

Before ==
  CASE scenario = "deposit" -> 90
    [] scenario = "expanded" -> 50
    [] OTHER -> 60
After ==
  CASE scenario = "withdraw" -> 50
    [] scenario = "deposit" -> 94
    [] scenario = "standalone" -> 97
    [] scenario = "compatible" -> 70
    [] scenario = "expanded" -> 60
Baseline == Select(Before)
Target == IF 2 \in Baseline THEN 2 ELSE 1
Mixed == IF SkipPostLimits THEN Baseline ELSE Select(After)
Conflict == ~(Baseline \subseteq Mixed)
Choose(lane) ==
  IF Conflict /\ (AlwaysWagers \/ (lane.preferWagers /\ ~AlwaysLiquidity))
  THEN [tickets |-> Baseline, liquidity |-> FALSE]
  ELSE [tickets |-> Mixed, liquidity |-> TRUE]

Init ==
  /\ scenario \in Scenarios
  /\ enabled \in {{1}, Vaults}
  /\ lanes = [v \in Vaults |-> EmptyLane]

Plan(v) ==
  /\ v \in enabled
  /\ ~CoupleVaults \/ enabled = Vaults
  /\ lanes[v].remaining # {}
  /\ lanes[v].draft = Idle
  /\ lanes' = [lanes EXCEPT ![v].draft = Choose(lanes[v])]
  /\ UNCHANGED <<scenario, enabled>>

\* A head or eligibility observation can change between plan and submit.
\* The saved plan then cannot authorize a spend.
Invalidate(v) ==
  /\ lanes[v].draft # Idle
  /\ ~lanes[v].stale
  /\ lanes[v].drops < MaxDrops
  /\ lanes' = [lanes EXCEPT ![v].stale = TRUE]
  /\ UNCHANGED <<scenario, enabled>>

Reject(v) ==
  /\ lanes[v].draft # Idle
  /\ lanes[v].drops < MaxDrops
  /\ LET advance == CountReject /\ Conflict /\ lanes[v].draft.liquidity
     IN lanes' = [lanes EXCEPT ![v].draft = Idle, ![v].stale = FALSE,
                 ![v].drops = @ + 1,
                 ![v].rejectionChangedTurn = @ \/ advance,
                 ![v].preferWagers = @ \/ advance]
  /\ UNCHANGED <<scenario, enabled>>

Commit(v) ==
  /\ LET draft == lanes[v].draft
         used == (IF Target \in draft.tickets THEN {"wager"} ELSE {}) \cup
                 (IF draft.liquidity THEN {"lp"} ELSE {})
         nav == IF draft.liquidity THEN After ELSE Before
     IN /\ draft # Idle
        /\ ~lanes[v].stale \/ SkipRecheck
        /\ lanes' = [lanes EXCEPT ![v].draft = Idle, ![v].stale = FALSE,
                     ![v].remaining = @ \ used,
                     ![v].preferWagers = IF draft.liquidity /\ ~(Baseline \subseteq draft.tickets)
                                       THEN TRUE ELSE IF draft.tickets # {} THEN FALSE ELSE @,
                     ![v].invalid = @ \/ ~Fit(nav, draft.tickets) \/ lanes[v].stale]
  /\ UNCHANGED <<scenario, enabled>>

Finish(v) == Commit(v) \/ Reject(v)
Next == \E v \in Vaults : Plan(v) \/ Invalidate(v) \/ Finish(v)
Spec ==
  /\ Init /\ [][Next]_vars
  /\ \A v \in Vaults : WF_vars(Plan(v))
  /\ \A v \in Vaults : WF_vars(Finish(v))

TypeOK ==
  /\ scenario \in Scenarios /\ enabled \in {{1}, Vaults}
  /\ lanes \in [Vaults -> [preferWagers : BOOLEAN, remaining : SUBSET Classes,
                          draft : Drafts, stale : BOOLEAN, drops : 0..MaxDrops,
                          invalid : BOOLEAN, rejectionChangedTurn : BOOLEAN]]
  /\ \A v \in Vaults : lanes[v].stale => lanes[v].draft # Idle
ValidCommit == \A v \in Vaults : ~lanes[v].invalid
TurnRequiresCommit == \A v \in Vaults : ~lanes[v].rejectionChangedTurn
ReadyLanesServed == \A v \in Vaults : v \in enabled => <>(lanes[v].remaining = {})
=============================================================================
