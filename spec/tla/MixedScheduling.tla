------------------------- MODULE MixedScheduling ---------------------------
EXTENDS Naturals, FiniteSets

\* Plan -> beacon-scheduling.ts: planMixedBatch
\* Commit, Reject, Invalidate -> beacon-vault.ts: executeBeaconStep
\* Restart -> a newly constructed keeper reading the same indexed orders.

CONSTANTS MaxDrops, AlwaysWagers, AlwaysLiquidity, SkipPostLimits,
          IgnoreVout, AllWagersVote, VolatileTurn, SkipRecheck, CoupleVaults
VARIABLES scenario, enabled, lanes
vars == <<scenario, enabled, lanes>>

Vaults == {1, 2}
Tickets == {1, 2}
Classes == {"wager", "lp"}
Scenarios == {"withdraw", "deposit", "standalone", "compatible", "expanded"}
Queues == {"timeLp", "timeWager", "txidLp", "txidWager", "voutLp", "voutWager", "onlyDisplaced"}
Idle == [tickets |-> {}, liquidity |-> FALSE]
Drafts == [tickets : SUBSET Tickets, liquidity : BOOLEAN]
EmptyLane == [remaining |-> Classes, draft |-> Idle, stale |-> FALSE, drops |-> 0,
              restarted |-> FALSE, turn |-> FALSE, firstUsed |-> FALSE,
              invalid |-> FALSE, wrongPriority |-> FALSE, wrongAfterRestart |-> FALSE]

Stake(w) == IF w = 1 THEN 5 ELSE 4
Exposure(w) == IF w = 1 THEN 7 ELSE 5
Total(values, selected) ==
  (IF 1 \in selected THEN values[1] ELSE 0) +
  (IF 2 \in selected THEN values[2] ELSE 0)

Fit(nav, selected) ==
  /\ Total([w \in Tickets |-> Stake(w)], selected) <= 100 - nav
  /\ Total([w \in Tickets |-> Exposure(w)], selected) <= nav \div 5

\* Replacement orders are younger than either target. Equal times use the outpoint.
FirstKey(lane) == IF scenario.queue = "onlyDisplaced" /\ ~lane.firstUsed THEN <<0, 0, 0>> ELSE <<3, 0, 0>>
TargetKey(lane) ==
  IF "wager" \notin lane.remaining THEN <<3, 1, 0>> ELSE
    CASE scenario.queue = "timeWager" -> <<1, 2, 0>>
      [] scenario.queue = "timeLp" -> <<2, 0, 0>>
      [] scenario.queue = "txidWager" -> <<1, 0, 0>>
      [] scenario.queue = "txidLp" -> <<1, 2, 0>>
      [] scenario.queue = "voutWager" -> <<1, 1, 0>>
      [] scenario.queue = "voutLp" -> <<1, 1, 2>>
      [] OTHER -> <<2, 0, 0>>

LiquidityKey(lane) == IF "lp" \notin lane.remaining THEN <<4, 0, 0>> ELSE <<1, 1, 1>>
OrderKey(lane, w) == IF w = 1 THEN FirstKey(lane) ELSE TargetKey(lane)
BeforeKey(a, b) ==
  \/ a[1] < b[1]
  \/ a[1] = b[1] /\ a[2] < b[2]
  \/ a[1] = b[1] /\ a[2] = b[2] /\ a[3] < b[3]

Select(lane, nav) ==
  LET first == IF BeforeKey(FirstKey(lane), TargetKey(lane)) THEN 1 ELSE 2
      second == 3 - first
  IN IF Fit(nav, Tickets) THEN Tickets
     ELSE IF Fit(nav, {first}) THEN {first}
     ELSE IF Fit(nav, {second}) THEN {second}
     ELSE {}

Before ==
  CASE scenario.budget = "deposit" -> 90
    [] scenario.budget = "expanded" -> 50
    [] OTHER -> 60
After ==
  CASE scenario.budget = "withdraw" -> 50
    [] scenario.budget = "deposit" -> 94
    [] scenario.budget = "standalone" -> 97
    [] scenario.budget = "compatible" -> 70
    [] scenario.budget = "expanded" -> 60

Ordinary(lane) == Select(lane, Before)
RealMixed(lane) == Select(lane, After)
Displaced(lane) == Ordinary(lane) \ RealMixed(lane)
OlderDisplaced(lane) ==
  \E w \in Displaced(lane) : BeforeKey(OrderKey(lane, w), LiquidityKey(lane))

Choose(lane) ==
  LET baseline == Ordinary(lane)
      mixed == IF SkipPostLimits THEN baseline ELSE RealMixed(lane)
      compared == IF AllWagersVote THEN baseline ELSE baseline \ mixed
      old(w) == LET a == OrderKey(lane, w)
                    b == LiquidityKey(lane)
                IN IF IgnoreVout THEN BeforeKey(<<a[1], a[2], 0>>, <<b[1], b[2], 0>>)
                   ELSE BeforeKey(a, b)
      priority == /\ baseline \ mixed # {}
                  /\ CASE AlwaysWagers -> TRUE
                       [] AlwaysLiquidity -> FALSE
                       [] VolatileTurn -> lane.turn
                       [] OTHER -> \E w \in compared : old(w)
  IN IF priority THEN [tickets |-> baseline, liquidity |-> FALSE]
     ELSE [tickets |-> mixed, liquidity |-> TRUE]

Init ==
  /\ scenario \in [budget : Scenarios, queue : Queues]
  /\ enabled \in {{1}, Vaults}
  /\ lanes = [v \in Vaults |-> EmptyLane]

Plan(v) ==
  /\ v \in enabled
  /\ ~CoupleVaults \/ enabled = Vaults
  /\ lanes[v].remaining # {}
  /\ lanes[v].draft = Idle
  /\ lanes' = [lanes EXCEPT ![v].draft = Choose(lanes[v])]
  /\ UNCHANGED <<scenario, enabled>>

Restart(v) ==
  /\ v \in enabled
  /\ lanes[v].remaining # {}
  /\ ~lanes[v].restarted
  /\ lanes' = [lanes EXCEPT ![v].draft = Idle, ![v].stale = FALSE,
                            ![v].restarted = TRUE, ![v].turn = FALSE]
  /\ UNCHANGED <<scenario, enabled>>

Invalidate(v) ==
  /\ lanes[v].draft # Idle
  /\ ~lanes[v].stale
  /\ lanes[v].drops < MaxDrops
  /\ lanes' = [lanes EXCEPT ![v].stale = TRUE]
  /\ UNCHANGED <<scenario, enabled>>

Reject(v) ==
  /\ lanes[v].draft # Idle
  /\ lanes[v].drops < MaxDrops
  /\ lanes' = [lanes EXCEPT ![v].draft = Idle, ![v].stale = FALSE, ![v].drops = @ + 1]
  /\ UNCHANGED <<scenario, enabled>>

Commit(v) ==
  /\ LET lane == lanes[v]
         draft == lane.draft
         used == (IF 2 \in draft.tickets THEN {"wager"} ELSE {}) \cup
                 (IF draft.liquidity THEN {"lp"} ELSE {})
         nav == IF draft.liquidity THEN After ELSE Before
         wrong == draft.liquidity = OlderDisplaced(lane)
     IN /\ draft # Idle
        /\ ~lane.stale \/ SkipRecheck
        /\ lanes' = [lanes EXCEPT ![v].draft = Idle, ![v].stale = FALSE,
                     ![v].remaining = @ \ used,
                     ![v].firstUsed = @ \/ (scenario.queue = "onlyDisplaced" /\ 1 \in draft.tickets),
                     ![v].turn = VolatileTurn /\ draft.liquidity /\ Displaced(lane) # {},
                     ![v].invalid = @ \/ ~Fit(nav, draft.tickets) \/ lane.stale,
                     ![v].wrongPriority = @ \/ wrong,
                     ![v].wrongAfterRestart = @ \/ (lane.restarted /\ ~lane.wrongPriority /\
                                                   "lp" \notin lane.remaining /\ wrong)]
  /\ UNCHANGED <<scenario, enabled>>

Finish(v) == Commit(v) \/ Reject(v)
Next == \E v \in Vaults : Plan(v) \/ Restart(v) \/ Invalidate(v) \/ Finish(v)
Spec ==
  /\ Init /\ [][Next]_vars
  /\ \A v \in Vaults : WF_vars(Plan(v))
  /\ \A v \in Vaults : WF_vars(Finish(v))

TypeOK ==
  /\ scenario \in [budget : Scenarios, queue : Queues]
  /\ enabled \in {{1}, Vaults}
  /\ lanes \in [Vaults -> [remaining : SUBSET Classes, draft : Drafts,
                          stale : BOOLEAN, drops : 0..MaxDrops,
                          restarted : BOOLEAN, turn : BOOLEAN, firstUsed : BOOLEAN,
                          invalid : BOOLEAN, wrongPriority : BOOLEAN, wrongAfterRestart : BOOLEAN]]
  /\ \A v \in Vaults : lanes[v].stale => lanes[v].draft # Idle
ValidCommit == \A v \in Vaults : ~lanes[v].invalid
IndexedPriority == \A v \in Vaults : ~lanes[v].wrongPriority
RestartKeepsPriority == \A v \in Vaults : ~lanes[v].wrongAfterRestart
ReadyLanesServed == \A v \in Vaults : v \in enabled => <>(lanes[v].remaining = {})
=============================================================================
