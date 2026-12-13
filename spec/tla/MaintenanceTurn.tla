----------------------------- MODULE MaintenanceTurn -----------------------------
EXTENDS Naturals

\* BeginScan, ScanTime, CompleteScan, FailScan: BeaconService.renewalBusy and supervise.
\* CompleteScan alternates durable claim and recovery from PoolRenewalSupervisor.tick.
\* StartReplay: BeaconService.duringMaintenance.
\* KeeperTurn: BeaconService.runTick after renewalBusy and activeRenewal checks.
CONSTANTS Lanes, Interval, BreakStartClock, BreakScanFence, BreakJournalFence,
          BreakSupervisor, BreakAwaitReplay
VARIABLES lane
vars == <<lane>>

Ids == 1..Lanes
Stalled == Lanes
Healthy == Ids \ {Stalled}
ReplayDuration == Interval + 1
Decrement(n) == IF n > 0 THEN n - 1 ELSE 0

Init ==
  lane = [i \in Ids |-> [
    scan |-> "idle", elapsed |-> 0, cooldown |-> 0, replay |-> 0,
    journal |-> FALSE, keeper |-> FALSE, maintenance |-> FALSE,
    crossedScan |-> FALSE, crossedJournal |-> FALSE
  ]]

BeginScan(i) ==
  /\ lane[i].scan = "idle"
  /\ lane[i].cooldown = 0
  /\ ~BreakSupervisor \/ i # Stalled
  /\ lane' = [lane EXCEPT ![i].scan = "reading", ![i].elapsed = 0,
       ![i].cooldown = IF BreakStartClock THEN Interval ELSE 0]

ScanTime(i) ==
  /\ lane[i].scan = "reading"
  /\ lane[i].elapsed < Interval
  /\ lane' = [lane EXCEPT ![i].elapsed = @ + 1,
       ![i].cooldown = Decrement(@), ![i].replay = Decrement(@)]

StartReplay(i) ==
  /\ i \in Healthy
  /\ lane[i].scan = "reading"
  /\ lane[i].replay = 0
  /\ lane' = [lane EXCEPT ![i].replay = ReplayDuration]

CanFinish(i) ==
  /\ lane[i].scan = "reading"
  /\ lane[i].elapsed = Interval

CompleteScan(i) ==
  /\ CanFinish(i)
  /\ lane' = [lane EXCEPT ![i].scan = "idle", ![i].elapsed = 0,
       ![i].cooldown = IF BreakStartClock THEN @ ELSE Interval,
       ![i].journal = ~@, ![i].maintenance = ~@]

FailScan(i) ==
  /\ CanFinish(i)
  /\ lane' = [lane EXCEPT ![i].scan = "idle", ![i].elapsed = 0,
       ![i].cooldown = IF BreakStartClock THEN @ ELSE Interval,
       ![i].maintenance = ~@]

CooldownTime(i) ==
  /\ lane[i].scan = "idle"
  /\ lane[i].cooldown > 0
  /\ lane' = [lane EXCEPT ![i].cooldown = @ - 1, ![i].replay = Decrement(@)]

KeeperTurn(i) ==
  /\ i \in Healthy
  /\ \/ lane[i].scan = "idle" /\ lane[i].cooldown > 0
     \/ BreakScanFence /\ lane[i].scan = "reading"
  /\ BreakJournalFence \/ ~lane[i].journal
  /\ ~BreakAwaitReplay \/ lane[i].replay = 0
  /\ lane' = [lane EXCEPT ![i].keeper = ~@,
       ![i].crossedScan = @ \/ lane[i].scan = "reading",
       ![i].crossedJournal = @ \/ lane[i].journal]

Next ==
  \E i \in Ids : BeginScan(i) \/ ScanTime(i) \/ CompleteScan(i) \/
    FailScan(i) \/ StartReplay(i) \/ CooldownTime(i) \/ KeeperTurn(i)

Spec ==
  /\ Init /\ [][Next]_vars
  /\ \A i \in Ids : WF_vars(BeginScan(i))
  /\ \A i \in Ids : WF_vars(ScanTime(i))
  /\ \A i \in Ids : SF_vars(CompleteScan(i))
  /\ \A i \in Ids : WF_vars(CooldownTime(i))
  /\ \A i \in Healthy : SF_vars(KeeperTurn(i))

TypeOK ==
  lane \in [Ids -> [
    scan : {"idle", "reading"}, elapsed : 0..Interval, cooldown : 0..Interval,
    replay : 0..ReplayDuration,
    journal : BOOLEAN, keeper : BOOLEAN, maintenance : BOOLEAN,
    crossedScan : BOOLEAN, crossedJournal : BOOLEAN
  ]]

NoTurnDuringScan == \A i \in Ids : ~lane[i].crossedScan
NoTurnDuringRenewal == \A i \in Ids : ~lane[i].crossedJournal
HealthyKeeperKeepsProgressing ==
  \A i \in Healthy : []<>(lane[i].keeper) /\ []<>(~lane[i].keeper)
SupervisorKeepsProgressing ==
  []<>(lane[Stalled].maintenance) /\ []<>(~lane[Stalled].maintenance)
================================================================================
