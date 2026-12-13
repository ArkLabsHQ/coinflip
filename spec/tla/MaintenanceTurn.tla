----------------------------- MODULE MaintenanceTurn -----------------------------
EXTENDS Naturals

\* BeginScan, ScanTime, CompleteScan, FailScan: BeaconService.renewalBusy and supervise.
\* RecoverRenewal: PoolRenewalSupervisor.tick and its durable journal.
\* KeeperTurn: BeaconService.runTick after renewalBusy and activeRenewal checks.
CONSTANTS Lanes, Interval, BreakStartClock, BreakScanFence, BreakJournalFence,
          BreakSupervisor
VARIABLES lane
vars == <<lane>>

Ids == 1..Lanes
Stalled == Lanes
Healthy == Ids \ {Stalled}

Init ==
  lane = [i \in Ids |-> [
    scan |-> "idle", elapsed |-> 0, cooldown |-> 0,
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
       ![i].cooldown = IF @ > 0 THEN @ - 1 ELSE 0]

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
  /\ lane' = [lane EXCEPT ![i].cooldown = @ - 1]

KeeperTurn(i) ==
  /\ i \in Healthy
  /\ \/ lane[i].scan = "idle" /\ lane[i].cooldown > 0
     \/ BreakScanFence /\ lane[i].scan = "reading"
  /\ BreakJournalFence \/ ~lane[i].journal
  /\ lane' = [lane EXCEPT ![i].keeper = ~@,
       ![i].crossedScan = @ \/ lane[i].scan = "reading",
       ![i].crossedJournal = @ \/ lane[i].journal]

Next ==
  \E i \in Ids : BeginScan(i) \/ ScanTime(i) \/ CompleteScan(i) \/
    FailScan(i) \/ CooldownTime(i) \/ KeeperTurn(i)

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
