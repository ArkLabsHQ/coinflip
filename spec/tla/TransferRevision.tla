----------------------------- MODULE TransferRevision -----------------------------
EXTENDS Naturals

\* Show: readTable / savedRecovery, BeaconPoolView.savedOrder
\* Click: checkTransfer or recover. Capture: withLiquidityRecovery / captureLiquidityRequest
\* Apply: checkVaultLiquidity / recoverVaultLiquidity with exclusive and current
\* Publish: finishTransfer after a forced refresh. Replace: independent tab.
CONSTANTS MaxRevision, BreakDisplay, BreakPhase, BreakRaw, BreakCompletion,
          BreakSchedule, BreakVerify
VARIABLES journal, newest, view, clicked, bound, phase, wrongAction, staleWrite, hidden
vars == <<journal, newest, view, clicked, bound, phase, wrongAction, staleWrite, hidden>>
Revisions == 0..MaxRevision
\* Odd and following even revision refer to the same order in different stages.
\* Zero is an empty journal. A later order always has a distinct revision.
Order(r) == (r + 1) \div 2

Init ==
  /\ journal = 1 /\ newest = 1 /\ view = 1
  /\ clicked = 0 /\ bound = 0 /\ phase = "shown"
  /\ wrongAction = FALSE /\ staleWrite = FALSE /\ hidden = FALSE

Replace ==
  /\ newest < MaxRevision
  /\ newest' = newest + 1 /\ journal' = newest'
  /\ UNCHANGED <<view, clicked, bound, phase, wrongAction, staleWrite, hidden>>

Clear ==
  /\ journal # 0 /\ journal' = 0
  /\ UNCHANGED <<newest, view, clicked, bound, phase, wrongAction, staleWrite, hidden>>

Show ==
  /\ view # journal
  /\ view' = journal
  /\ UNCHANGED <<journal, newest, clicked, bound, phase, wrongAction, staleWrite, hidden>>

Click ==
  /\ phase = "shown" /\ view # 0
  /\ clicked' = view /\ phase' = "connecting"
  /\ UNCHANGED <<journal, newest, view, bound, wrongAction, staleWrite, hidden>>

Capture ==
  /\ phase = "connecting"
  /\ LET matches == journal # 0 /\ (BreakDisplay \/ clicked = journal \/
                                      (BreakPhase /\ Order(clicked) = Order(journal)))
     IN /\ bound' = IF matches THEN journal ELSE 0
        /\ phase' = IF matches THEN "checking" ELSE "done"
  /\ UNCHANGED <<journal, newest, view, clicked, wrongAction, staleWrite, hidden>>

Apply ==
  /\ phase = "checking" /\ ~BreakVerify
  /\ LET allowed == BreakRaw \/ (bound = journal)
     IN /\ wrongAction' = (allowed /\ clicked # bound)
        /\ staleWrite' = (allowed /\ bound # journal)
        /\ journal' = IF allowed THEN 0 ELSE journal
        /\ phase' = IF allowed THEN "finishing" ELSE "done"
  /\ UNCHANGED <<newest, view, clicked, bound, hidden>>

Publish ==
  /\ phase = "finishing"
  /\ phase' = "done"
  /\ LET dismiss == BreakCompletion \/ clicked = view
     IN /\ hidden' = (dismiss /\ view # 0 /\ view # clicked)
        /\ view' = IF dismiss THEN 0 ELSE view
  /\ UNCHANGED <<journal, newest, clicked, bound, wrongAction, staleWrite>>

Next == Replace \/ Clear \/ Show \/ Click \/ Capture \/ Apply \/ Publish

Spec ==
  /\ Init /\ [][Next]_vars
  /\ BreakSchedule \/ WF_vars(Show)
  /\ WF_vars(Capture) /\ WF_vars(Apply) /\ WF_vars(Publish)

TypeOK ==
  /\ {journal, newest, view, clicked, bound} \subseteq Revisions
  /\ phase \in {"shown", "connecting", "checking", "finishing", "done"}
  /\ {wrongAction, staleWrite, hidden} \subseteq BOOLEAN
DisplayedRequestOnly == ~wrongAction
GuardAfterRead == ~staleWrite
PreserveReplacement == ~hidden
RecoveryProgress == <>[](view = journal /\ phase \in {"shown", "done"})
=============================================================================
