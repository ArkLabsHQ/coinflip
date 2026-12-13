----------------------------- MODULE PoolAvailability -----------------------------
EXTENDS Naturals

\* Listen/Stop: index.ts main, bootstrap.stop, and shutdown.ts createProcessShutdown.
\* OpenStorage, CreateWallet, RestoreHolds: index.ts bootstrap.initialize and openPool.
\* Probe: Dockerfile HEALTHCHECK, with index.ts /live distinct from /health.
\* SavedReceipt: index.ts receipt fallback and beacon/offline-receipts.ts OfflineReceipts.lookup.
\* NetworkStatus and AllowWrite: index.ts network lookup, ready guard and lane registration.
CONSTANTS Lanes, MaxStops, BreakProbeUsesReadiness, BreakWriteFence,
          BreakShutdownFence, BreakStartupScheduling, BreakReceiptFallback,
          BreakIndependentReadiness
VARIABLES processState, stoppedCount, stage, probe, writeTurn, unsafeWrite
vars == <<processState, stoppedCount, stage, probe, writeTurn, unsafeWrite>>

Ids == 1..Lanes
Healthy == 1..(Lanes - 1)
Stages == {"closed", "storage", "wallet", "restored"}
Listening == processState = "listening"
LaneReady(i) == stage[i] = "restored"
AnyReady == \E i \in Ids : LaneReady(i)
HealthStatus == Listening /\ (IF BreakIndependentReadiness
                               THEN \A i \in Ids : LaneReady(i)
                               ELSE AnyReady)
LiveStatus == Listening /\ (~BreakProbeUsesReadiness \/ HealthStatus)
NetworkStatus == HealthStatus
Routed == Listening /\ probe = "good"
SavedReceipt(i) ==
  Routed /\ (LaneReady(i) \/ (~BreakReceiptFallback /\ stage[i] # "closed"))
AllowWrite(i) ==
  /\ Listening \/ (BreakShutdownFence /\ processState = "stopped")
  /\ LaneReady(i) \/ (BreakWriteFence /\ stage[i] = "wallet")

Init ==
  /\ processState = "starting"
  /\ stoppedCount = 0
  /\ stage = [i \in Ids |-> "closed"]
  /\ probe = "unknown"
  /\ writeTurn = FALSE
  /\ unsafeWrite = FALSE

Listen ==
  /\ processState = "starting"
  /\ processState' = "listening"
  /\ UNCHANGED <<stoppedCount, stage, probe, writeTurn, unsafeWrite>>

OpenStorage(i) ==
  /\ processState # "stopped"
  /\ stage[i] = "closed"
  /\ stage' = [stage EXCEPT ![i] = "storage"]
  /\ UNCHANGED <<processState, stoppedCount, probe, writeTurn, unsafeWrite>>

CreateWallet(i) ==
  /\ processState # "stopped"
  /\ i \in Healthy
  /\ stage[i] = "storage"
  /\ stage' = [stage EXCEPT ![i] = "wallet"]
  /\ UNCHANGED <<processState, stoppedCount, probe, writeTurn, unsafeWrite>>

RestoreHolds(i) ==
  /\ processState # "stopped"
  /\ stage[i] = "wallet"
  /\ stage' = [stage EXCEPT ![i] = "restored"]
  /\ UNCHANGED <<processState, stoppedCount, probe, writeTurn, unsafeWrite>>

Probe ==
  /\ Listening
  /\ probe # (IF LiveStatus THEN "good" ELSE "bad")
  /\ probe' = IF LiveStatus THEN "good" ELSE "bad"
  /\ UNCHANGED <<processState, stoppedCount, stage, writeTurn, unsafeWrite>>

Write ==
  \E i \in Ids :
    /\ AllowWrite(i)
    /\ writeTurn' = ~writeTurn
    /\ unsafeWrite' = (unsafeWrite \/ ~Listening \/ ~LaneReady(i))
    /\ UNCHANGED <<processState, stoppedCount, stage, probe>>

Stop ==
  /\ Listening
  /\ stoppedCount < MaxStops
  /\ processState' = "stopped"
  /\ stoppedCount' = stoppedCount + 1
  /\ probe' = "unknown"
  \* Storage and wallet references may still exist while previously started work drains.
  /\ UNCHANGED <<stage, writeTurn, unsafeWrite>>

Restart ==
  /\ processState = "stopped"
  /\ processState' = "starting"
  /\ stage' = [i \in Ids |-> "closed"]
  /\ UNCHANGED <<stoppedCount, probe, writeTurn, unsafeWrite>>

Next ==
  \/ Listen \/ Probe \/ Write \/ Stop \/ Restart
  \/ \E i \in Ids : OpenStorage(i) \/ CreateWallet(i) \/ RestoreHolds(i)

Spec ==
  /\ Init /\ [][Next]_vars
  /\ WF_vars(Listen)
  /\ WF_vars(Restart)
  /\ WF_vars(Probe)
  /\ \A i \in Ids : WF_vars(OpenStorage(i))
  /\ \A i \in Healthy : WF_vars(CreateWallet(i))
  /\ BreakStartupScheduling \/ (\A i \in Healthy : WF_vars(RestoreHolds(i)))

TypeOK ==
  /\ processState \in {"starting", "listening", "stopped"}
  /\ stoppedCount \in 0..MaxStops
  /\ stage \in [Ids -> Stages]
  /\ probe \in {"unknown", "good", "bad"}
  /\ writeTurn \in BOOLEAN
  /\ unsafeWrite \in BOOLEAN

ProbePreservesServingListener == Listening => probe # "bad"
WritesRequireReadyListener == ~unsafeWrite
SavedHistoryWhileWalletStarts ==
  \A i \in Ids : (Routed /\ stage[i] # "closed") => SavedReceipt(i)
ReadyLaneSuppliesNetwork == (Listening /\ AnyReady) => NetworkStatus
ServiceEventuallyAnswers ==
  <>[](Listening /\ Routed /\ HealthStatus /\ NetworkStatus /\
       (\A i \in Ids : SavedReceipt(i)))
================================================================================
