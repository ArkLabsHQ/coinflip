----------------------------- MODULE KeeperFinalize -----------------------------
EXTENDS Naturals

\* Prepare/Promote/Clear: beacon/finalization-store.ts, immutable journal.
\* Submit/ReadAcceptance/Finalize/Retry: keeper provider and recovery pass.
\* Crash discards volatile replies and first-send authority. An unsigned
\* row can recover only by observing the accepted original with valid signed
\* checkpoints. The two lanes have disjoint control outputs and read budgets.
\* Exact checkpoint validation and successor/conflict lineage are abstract
\* predicates. No timeout proves an outcome. Finalize is idempotent on the
\* same accepted transaction, as in the pinned arkd v0.9.27 and v0.9.28 tags.
\* Each lane owns one spend. The model omits the optimizer that selects it,
\* SQLite failure before write acknowledgement, and signature verification.

CONSTANTS MaxCrashes, BreakJournal, BreakSigned, BreakResubmit, BreakEarlyClear,
          BreakIsolation, BreakRepeat
VARIABLES lanes, mode, crashed, running
vars == <<lanes, mode, crashed, running>>

Ids == {1, 2}
Other(lane) == 3 - lane
Modes == {"healthy", "withheld", "operator-down"}
Journal == {"none", "intent", "signed", "cleared"}
Operator == {"untouched", "accepted", "finalized", "conflict"}
Projection == {"none", "accepted", "mismatch", "signed", "successor", "conflict"}

Init ==
  /\ lanes = [lane \in Ids |-> [
       journal |-> "none", operator |-> "untouched", projection |-> "none",
       token |-> FALSE, reply |-> FALSE, same |-> TRUE, ack |-> FALSE, orphan |-> FALSE,
       submits |-> 0, debits |-> 0, unsafeSubmit |-> FALSE
     ]]
  /\ mode \in {<<"healthy", m>> : m \in Modes}
            \cup {<<m, "healthy">> : m \in Modes}
  /\ crashed = 0 /\ running = TRUE

Prepare(lane) ==
  /\ running /\ lanes[lane].journal = "none" /\ lanes[lane].operator = "untouched"
  /\ lanes' = [lanes EXCEPT ![lane].journal = "intent", ![lane].token = TRUE]
  /\ UNCHANGED <<mode, crashed, running>>

Submit(lane) ==
  LET r == lanes[lane] IN
  /\ running
  /\ r.token \/ (BreakJournal /\ r.journal = "none")
             \/ (BreakResubmit /\ r.orphan /\ r.journal = "intent" /\ r.submits = 1)
  /\ r.submits < 2 /\ r.operator \notin {"conflict", "finalized"}
  /\ \E reply \in BOOLEAN :
    lanes' = [lanes EXCEPT ![lane].operator = "accepted", ![lane].submits = @ + 1,
                ![lane].token = FALSE, ![lane].reply = reply,
                ![lane].unsafeSubmit = @ \/ r.journal # "intent" \/ ~r.token]
  /\ UNCHANGED <<mode, crashed, running>>

ReadAcceptance(lane) ==
  /\ running /\ lanes[lane].operator \in {"accepted", "finalized"}
  /\ lanes[lane].projection \in {"none", "mismatch"}
  /\ \E observed \in
       (IF mode[lane] = "withheld" THEN {"accepted"}
        ELSE IF lanes[lane].projection = "none" THEN {"mismatch", "signed"}
        ELSE {"signed"}) :
    lanes' = [lanes EXCEPT ![lane].projection = observed]
  /\ UNCHANGED <<mode, crashed, running>>

Promote(lane) ==
  LET r == lanes[lane] IN
  /\ running /\ r.journal = "intent"
  /\ r.reply \/ r.projection = "signed" \/ (BreakSigned /\ r.projection \in {"accepted", "mismatch"})
  /\ lanes' = [lanes EXCEPT ![lane].journal = "signed",
                ![lane].same = r.reply \/ r.projection = "signed"]
  /\ UNCHANGED <<mode, crashed, running>>

CanFinalize(lane) ==
  /\ running /\ mode[lane] # "operator-down" /\ lanes[lane].journal = "signed"
  /\ ~BreakIsolation \/ mode[Other(lane)] = "healthy"
                      \/ lanes[Other(lane)].journal = "cleared"

Finalize(lane) ==
  /\ CanFinalize(lane) /\ lanes[lane].operator = "accepted"
  /\ \E ack \in BOOLEAN :
    lanes' = [lanes EXCEPT ![lane].operator = "finalized", ![lane].ack = ack,
                ![lane].debits = @ + 1]
  /\ UNCHANGED <<mode, crashed, running>>

Retry(lane) ==
  /\ CanFinalize(lane) /\ lanes[lane].operator = "finalized" /\ ~lanes[lane].ack
  /\ lanes[lane].projection # "successor"
  /\ lanes' = [lanes EXCEPT ![lane].ack = TRUE,
                ![lane].debits = IF BreakRepeat THEN @ + 1 ELSE @]
  /\ UNCHANGED <<mode, crashed, running>>

ProjectSuccessor(lane) ==
  /\ lanes[lane].operator = "finalized" /\ lanes[lane].projection # "successor"
  /\ lanes' = [lanes EXCEPT ![lane].projection = "successor"]
  /\ UNCHANGED <<mode, crashed, running>>

Compete(lane) ==
  /\ lanes[lane].journal = "intent" /\ lanes[lane].operator = "untouched"
  /\ lanes' = [lanes EXCEPT ![lane].operator = "conflict", ![lane].token = FALSE]
  /\ UNCHANGED <<mode, crashed, running>>

ProjectConflict(lane) ==
  /\ lanes[lane].operator = "conflict" /\ lanes[lane].projection # "conflict"
  /\ lanes' = [lanes EXCEPT ![lane].projection = "conflict"]
  /\ UNCHANGED <<mode, crashed, running>>

Clear(lane) ==
  LET r == lanes[lane] IN
  /\ running /\ r.journal \in {"intent", "signed"}
  /\ r.projection \in {"successor", "conflict"} \/ (BreakEarlyClear /\ r.ack)
  /\ lanes' = [lanes EXCEPT ![lane].journal = "cleared"]
  /\ UNCHANGED <<mode, crashed, running>>

Crash ==
  /\ running /\ crashed < MaxCrashes
  /\ lanes' = [lane \in Ids |-> [lanes[lane] EXCEPT !.reply = FALSE, !.token = FALSE,
                                                  !.ack = FALSE, !.orphan = lanes[lane].operator = "accepted"]]
  /\ crashed' = crashed + 1 /\ running' = FALSE /\ UNCHANGED mode

Start == ~running /\ running' = TRUE /\ UNCHANGED <<lanes, mode, crashed>>

Next == Crash \/ Start \/
  \E lane \in Ids : Prepare(lane) \/ Submit(lane) \/ ReadAcceptance(lane)
    \/ Promote(lane) \/ Finalize(lane) \/ Retry(lane) \/ ProjectSuccessor(lane)
    \/ Compete(lane) \/ ProjectConflict(lane) \/ Clear(lane)

Spec ==
  /\ Init /\ [][Next]_vars /\ WF_vars(Start)
  /\ \A lane \in Ids : WF_vars(ReadAcceptance(lane))
  /\ \A lane \in Ids : WF_vars(Promote(lane))
  /\ \A lane \in Ids : WF_vars(Finalize(lane))
  /\ \A lane \in Ids : WF_vars(ProjectSuccessor(lane))
  /\ \A lane \in Ids : WF_vars(ProjectConflict(lane))
  /\ \A lane \in Ids : WF_vars(Clear(lane))

TypeOK ==
  /\ crashed \in 0..MaxCrashes /\ running \in BOOLEAN
  /\ mode \in [Ids -> Modes]
  /\ lanes \in [Ids -> [journal : Journal, operator : Operator, projection : Projection,
        token : BOOLEAN, reply : BOOLEAN, same : BOOLEAN, ack : BOOLEAN,
        orphan : BOOLEAN, submits : 0..2, debits : 0..2, unsafeSubmit : BOOLEAN]]

SendAfterJournal == \A lane \in Ids : ~lanes[lane].unsafeSubmit
SingleSubmit == \A lane \in Ids : lanes[lane].submits <= 1
ExactCheckpoints == \A lane \in Ids : lanes[lane].same
ObservedResolution == \A lane \in Ids :
  lanes[lane].journal = "cleared" => lanes[lane].projection \in {"successor", "conflict"}
SingleDebit == \A lane \in Ids : lanes[lane].debits <= 1

\* A send never accepted by the operator may remain unresolved until a
\* conflicting spend is indexed. Healthy accepted work gets its matching
\* checkpoints and eventually a return even with one sibling stalled.
Recoverable(lane) ==
  LET r == lanes[lane] IN
  \/ r.operator \in {"finalized", "conflict"}
  \/ r.operator = "accepted" /\ mode[lane] # "operator-down"
     /\ (mode[lane] = "healthy" \/ r.journal = "signed")

IndependentProgress == \A lane \in Ids : Recoverable(lane) ~> lanes[lane].journal = "cleared"
=============================================================================
