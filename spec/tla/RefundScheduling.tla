------------------------- MODULE RefundScheduling --------------------------
EXTENDS Naturals, FiniteSets

\* Auto: BeaconService.supervise; Start/Stop: BeaconService.start/stop.
\* Manual: beacon-vault.ts, refundNextBeaconOrder and funding order.
\* Send: BeaconOrderRetries and KeeperSpendMonitor. Drain is terminal.
\* Each class has one eligible target and disjoint inputs. A blocked class
\* can lose discovery forever or hold submissions forever. Healthy reads
\* and submits eventually complete after bounded failures and restarts.
\* A known rejection's backoff elapses before its next modeled scan.

CONSTANTS BreakRecovery, BreakFairness, BreakClock, BreakCancel, BreakPage,
          BreakCapacity, BreakScanIsolation, BreakRestart, MaxDrops, MaxRestarts
VARIABLES context, waiting, scans, drops, held, foreground, running, restarts,
          turn, wrongAfterRestart, drained
vars == <<context, waiting, scans, drops, held, foreground, running, restarts,
          turn, wrongAfterRestart, drained>>

Kinds == {"wager", "lp"}
Modes == {"recovery", "maintenance", "retired", "settlementFailure", "busy"}
Faults == {"none", "wagerScan", "lpScan", "wagerSend", "lpSend"}
Other(k) == IF k = "wager" THEN "lp" ELSE "wager"
BlockedScan(k) == context.fault = (IF k = "wager" THEN "wagerScan" ELSE "lpScan")
BlockedSend(k) == context.fault = (IF k = "wager" THEN "wagerSend" ELSE "lpSend")
Healthy == {k \in Kinds : ~BlockedScan(k) /\ ~BlockedSend(k)}
Manual == context.mode = "manual"
Cases == [class : Kinds, tie : {"time", "txid", "vout"}]
Rank(k) ==
  IF k = context.rank.class THEN <<1, 1, 0>> ELSE
    CASE context.rank.tie = "time" -> <<2, 0, 0>>
      [] context.rank.tie = "txid" -> <<1, 2, 0>>
      [] OTHER -> <<1, 1, 1>>
Older(a, b) ==
  \/ a[1] < b[1]
  \/ a[1] = b[1] /\ a[2] < b[2]
  \/ a[1] = b[1] /\ a[2] = b[2] /\ a[3] < b[3]
Due == {k \in waiting : scans[k] = "ready"}
Oldest ==
  IF "wager" \notin Due THEN "lp" ELSE
    IF "lp" \notin Due \/ Older(Rank("wager"), Rank("lp")) THEN "wager" ELSE "lp"
Pick ==
  IF BreakFairness THEN "wager" ELSE
    IF BreakRestart /\ restarts > 0 THEN turn ELSE Oldest

Init ==
  /\ context \in [mode : Modes, fault : Faults, rank : { [class |-> "wager", tie |-> "time"] }]
               \cup [mode : {"manual"}, fault : {"none"}, rank : Cases]
  /\ waiting = Kinds /\ held = [k \in Kinds |-> 0]
  /\ scans = [k \in Kinds |-> IF Manual THEN "ready" ELSE "idle"]
  /\ drops = [k \in Kinds |-> 0] /\ foreground = FALSE
  /\ running = TRUE /\ restarts = 0 /\ turn = "wager"
  /\ wrongAfterRestart = FALSE /\ drained = FALSE

Foreground ==
  /\ context.mode = "busy" /\ waiting # {} /\ running
  /\ foreground' = ~foreground
  /\ scans' = [k \in Kinds |->
       IF (BreakClock /\ scans[k] = "timer") \/ (BreakCancel /\ scans[k] = "scan")
       THEN "idle" ELSE scans[k]]
  /\ UNCHANGED <<context, waiting, held, drops, running, restarts,
                 turn, wrongAfterRestart, drained>>

Pulse(k) ==
  /\ ~Manual /\ running /\ k \in waiting /\ scans[k] = "idle"
  /\ ~BreakRecovery \/ context.mode \notin {"recovery", "retired"} \/ k = "wager"
  /\ scans' = [scans EXCEPT ![k] = "timer"]
  /\ UNCHANGED <<context, waiting, drops, held, foreground, running, restarts,
                 turn, wrongAfterRestart, drained>>

Scan(k) ==
  /\ running /\ scans[k] = "timer"
  /\ ~BreakScanIsolation \/ scans[Other(k)] # "scan"
  /\ scans' = [scans EXCEPT ![k] = "scan"]
  /\ UNCHANGED <<context, waiting, drops, held, foreground, running, restarts,
                 turn, wrongAfterRestart, drained>>

Read(k) ==
  /\ running /\ scans[k] = "scan" /\ ~BlockedScan(k)
  /\ scans' = [scans EXCEPT ![k] = "ready"]
  /\ UNCHANGED <<context, waiting, drops, held, foreground, running, restarts,
                 turn, wrongAfterRestart, drained>>

LoseRead(k) ==
  /\ running /\ scans[k] = "scan" /\ (drops[k] < MaxDrops \/ BreakPage)
  /\ drops' = [drops EXCEPT ![k] = IF @ < MaxDrops THEN @ + 1 ELSE @]
  /\ scans' = [scans EXCEPT ![k] = "idle"]
  /\ UNCHANGED <<context, waiting, held, foreground, running, restarts,
                 turn, wrongAfterRestart, drained>>

Room(k) == IF BreakCapacity THEN held["wager"] + held["lp"] < 4 ELSE held[k] < 2

Send(k) ==
  /\ running /\ k \in Due /\ Room(k)
  /\ ~Manual \/ (k = Pick /\ held["wager"] + held["lp"] = 0)
  /\ BlockedSend(k) \/ held[k] = 0
  /\ ~BlockedSend(k) \/ held[k] < (IF BreakCapacity THEN 4 ELSE 2)
  /\ held' = [held EXCEPT ![k] = @ + 1]
  /\ scans' = [scans EXCEPT ![k] = IF Manual THEN "sent" ELSE "idle"]
  /\ wrongAfterRestart' = (wrongAfterRestart \/ (Manual /\ restarts > 0 /\ k # Oldest))
  /\ UNCHANGED <<context, waiting, drops, foreground, running, restarts, turn, drained>>

Observe(k) ==
  /\ held[k] > 0 /\ ~BlockedSend(k)
  /\ held' = [held EXCEPT ![k] = @ - 1]
  /\ waiting' = waiting \ {k}
  /\ scans' = [scans EXCEPT ![k] = "idle"]
  /\ UNCHANGED <<context, drops, foreground, running, restarts, turn, wrongAfterRestart, drained>>

Reject(k) ==
  /\ held[k] > 0 /\ ~BlockedSend(k) /\ ~drained /\ drops[k] < MaxDrops
  /\ held' = [held EXCEPT ![k] = @ - 1]
  /\ drops' = [drops EXCEPT ![k] = @ + 1]
  /\ scans' = [scans EXCEPT ![k] = IF Manual /\ running THEN "ready" ELSE "idle"]
  /\ UNCHANGED <<context, waiting, foreground, running, restarts, turn, wrongAfterRestart, drained>>

Stop ==
  /\ running /\ restarts < MaxRestarts
  /\ running' = FALSE
  /\ scans' = [k \in Kinds |-> IF Manual /\ held[k] > 0 THEN "sent" ELSE "idle"]
  /\ UNCHANGED <<context, waiting, drops, held, foreground, restarts,
                 turn, wrongAfterRestart, drained>>

Start ==
  /\ ~running /\ ~drained /\ restarts < MaxRestarts
  /\ running' = TRUE /\ restarts' = restarts + 1
  /\ scans' = [k \in Kinds |-> IF Manual /\ k \in waiting
       THEN IF held[k] = 0 THEN "ready" ELSE "sent" ELSE "idle"]
  /\ turn' = "wager"
  /\ UNCHANGED <<context, waiting, drops, held, foreground, wrongAfterRestart, drained>>

Drain ==
  /\ ~drained
  /\ drained' = TRUE /\ running' = FALSE
  /\ UNCHANGED <<context, waiting, scans, drops, held, foreground, restarts,
                 turn, wrongAfterRestart>>

Next == Foreground \/ Stop \/ Start \/ Drain \/
  \E k \in Kinds : Pulse(k) \/ Scan(k) \/ Read(k) \/ LoseRead(k) \/ Send(k) \/ Observe(k) \/ Reject(k)

Spec ==
  /\ Init /\ [][Next]_vars /\ WF_vars(Start)
  /\ \A k \in Kinds : WF_vars(Pulse(k))
  /\ \A k \in Kinds : WF_vars(Scan(k))
  /\ \A k \in Kinds : WF_vars(Read(k))
  /\ \A k \in Kinds : WF_vars(Send(k))
  /\ \A k \in Kinds : WF_vars(Observe(k))

TypeOK ==
  /\ waiting \subseteq Kinds /\ scans \in [Kinds -> {"idle", "timer", "scan", "ready", "sent"}]
  /\ drops \in [Kinds -> 0..MaxDrops] /\ held \in [Kinds -> 0..4]
  /\ restarts \in 0..MaxRestarts /\ turn \in Kinds
  /\ {foreground, running, wrongAfterRestart, drained} \subseteq BOOLEAN
  /\ held["lp"] + held["wager"] <= 4
ReservedCapacity == \A k \in Kinds : held[k] <= 2
RestartKeepsPriority == ~wrongAfterRestart
DrainStopsWork == drained => ~running
BothServed == <>(drained \/ waiting \cap Healthy = {})
=============================================================================
