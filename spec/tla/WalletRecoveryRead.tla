--------------------------- MODULE WalletRecoveryRead ---------------------------
EXTENDS Naturals, FiniteSets

\* Local and Reply: beaconTable.ts readTable and useBeaconTable.ts refresh.
\* Deadline and ChangeOwner: useBeaconTable.ts refresh generation and wallet watcher.
\* Verify and Recover: beaconTable.ts checkLiquidity, resumeLiquidity and saved-wager recovery.
\* Fund: beaconTable.ts fundingClient and liquidity policy.
\* Owner represents wallet, network and lane together. Each context has a valid durable
\* journal and saved vault. No network request is assumed to finish during a stable visit.

CONSTANTS MaxReads, MaxSwitches, BreakLocalDependency, BreakLocalScheduling,
          BreakGeneration, BreakOwner, BreakFundingFence, BreakRecoveryFence, BreakHideOnFailure
VARIABLES owner, nextRead, floor, jobs, view, lookup, verified, outcome, unsafe
vars == <<owner, nextRead, floor, jobs, view, lookup, verified, outcome, unsafe>>

Ids == 1..MaxReads
Owners == 0..MaxSwitches
Kinds == {"hidden", "saved", "ready"}
Stages == {"new", "pending", "expired", "done"}
ActionNames == {"none", "fund", "recover"}

EmptyView == [kind |-> "hidden", owner |-> 0, version |-> 0]
Shown(kind, context, version) == [kind |-> kind, owner |-> context, version |-> version]
CurrentView == view.kind # "hidden" /\ view.owner = owner

Init ==
  /\ owner = 0 /\ nextRead = 0 /\ floor = 0
  /\ jobs = [i \in Ids |-> [stage |-> "new", owner |-> 0]]
  /\ view = EmptyView /\ lookup = FALSE /\ verified = FALSE
  /\ outcome = "none" /\ unsafe = {}

Local ==
  /\ ~lookup /\ (~BreakLocalDependency \/ view.kind = "ready")
  /\ lookup' = TRUE
  /\ view' = IF CurrentView THEN view ELSE Shown("saved", owner, floor)
  /\ UNCHANGED <<owner, nextRead, floor, jobs, verified, outcome, unsafe>>

Start ==
  /\ nextRead < MaxReads
  /\ nextRead' = nextRead + 1
  /\ jobs' = [jobs EXCEPT ![nextRead'].stage = "pending", ![nextRead'].owner = owner]
  /\ UNCHANGED <<owner, floor, view, lookup, verified, outcome, unsafe>>

Deadline(i) ==
  /\ jobs[i].stage = "pending"
  /\ jobs' = [jobs EXCEPT ![i].stage = "expired"]
  /\ UNCHANGED <<owner, nextRead, floor, view, lookup, verified, outcome, unsafe>>

Reply(i) ==
  LET current == jobs[i].owner = owner
      fresh == jobs[i].stage = "pending" /\ i > floor
      accept == (current \/ BreakOwner) /\ (fresh \/ BreakGeneration)
  IN
  /\ jobs[i].stage \in {"pending", "expired"}
  /\ jobs' = [jobs EXCEPT ![i].stage = "done"]
  /\ view' = IF accept THEN Shown("ready", jobs[i].owner, i) ELSE view
  /\ floor' = IF accept /\ i > floor THEN i ELSE floor
  /\ unsafe' = IF accept /\ ~fresh THEN unsafe \cup {"late"} ELSE unsafe
  /\ UNCHANGED <<owner, nextRead, lookup, verified, outcome>>

ReadFailed(i) ==
  /\ jobs[i].stage = "pending"
  /\ jobs' = [jobs EXCEPT ![i].stage = "done"]
  /\ view' = IF BreakHideOnFailure /\ jobs[i].owner = owner /\ i > floor
               THEN EmptyView ELSE view
  /\ UNCHANGED <<owner, nextRead, floor, lookup, verified, outcome, unsafe>>

ChangeOwner ==
  /\ owner < MaxSwitches
  /\ owner' = owner + 1
  /\ view' = EmptyView /\ verified' = FALSE /\ lookup' = FALSE
  /\ UNCHANGED <<nextRead, floor, jobs, outcome, unsafe>>

Verify ==
  /\ CurrentView /\ ~verified
  /\ verified' = TRUE
  /\ UNCHANGED <<owner, nextRead, floor, jobs, view, lookup, outcome, unsafe>>

Fund ==
  /\ outcome # "fund" /\ CurrentView /\ (view.kind = "ready" \/ BreakFundingFence)
  /\ outcome' = "fund"
  /\ unsafe' = IF view.kind = "ready" THEN unsafe ELSE unsafe \cup {"fund"}
  /\ UNCHANGED <<owner, nextRead, floor, jobs, view, lookup, verified>>

Recover ==
  /\ outcome # "recover" /\ CurrentView /\ (verified \/ BreakRecoveryFence)
  /\ outcome' = "recover"
  /\ unsafe' = IF verified THEN unsafe ELSE unsafe \cup {"recover"}
  /\ UNCHANGED <<owner, nextRead, floor, jobs, view, lookup, verified>>

Next == Local \/ Start \/ ChangeOwner \/ Verify \/ Fund \/ Recover \/
        (\E i \in Ids : Deadline(i) \/ Reply(i) \/ ReadFailed(i))

Spec == Init /\ [][Next]_vars /\ (BreakLocalScheduling \/ WF_vars(Local))

TypeOK ==
  /\ owner \in Owners /\ nextRead \in 0..MaxReads /\ floor \in 0..nextRead
  /\ jobs \in [Ids -> [stage : Stages, owner : Owners]]
  /\ view \in [kind : Kinds, owner : Owners, version : 0..MaxReads]
  /\ lookup \in BOOLEAN /\ verified \in BOOLEAN /\ outcome \in ActionNames
  /\ unsafe \subseteq {"late", "fund", "recover"}
WalletOwnsView == view.kind = "hidden" \/ CurrentView
ObsoleteRepliesIgnored == "late" \notin unsafe
LocalViewCannotFund == "fund" \notin unsafe
RecoveryNeedsVerifiedVault == "recover" \notin unsafe
SavedOrdersStayVisible == lookup => CurrentView
SavedOrdersEventuallyVisible == <>[](lookup /\ CurrentView)
================================================================================
