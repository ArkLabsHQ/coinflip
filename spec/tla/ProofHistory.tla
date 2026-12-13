----------------------------- MODULE ProofHistory ---------------------------
EXTENDS Naturals

(*
  Reject, Transient, Restart -> beacon/service.ts runTick and readState
  Capture -> beacon/repository.ts settlement rejection history storage
  VisibleAt -> beacon/service.ts public state and admin dashboard trace
  Renew -> beacon-executor.ts and pool/renewal.ts
  Settle -> beacon-vault.ts executeBeaconStep
  IndexReceipt, IndexSuccessor, Release -> beacon/service.ts recoverRejectedBatch

  One originally funded round, one successor from renewal, and repeat attempts.
  A head is the tuple <<txid, vout, round>>. The fund and its original round
  survive restart, and a durable hold survives even if diagnostic writes fail.
  Rejection matching abstracts the candidate, indexed input and script checks.
  In a recoverable configuration Quicknet and the operator allow settlement.
  For a persistent verifier outage, renewal can still proceed. The index eventually
  returns receipt and continuation, and renewal gets a turn if it is needed.
  No signature, payment or expiry calculation is modeled here.
*)

CONSTANTS MaxCrashes, RoundOnly, ShowOnIdle, ForgetHistory,
          TransientClearsHold, ReceiptOnly, HistoryRequired, AcceptUnmatched, PromoteHistory, RenewalRequiresOperator
VARIABLES head, funded, operatorReady, needsRenewal, repairable, canWrite,
          live, saved, captured, sawRejection, hold,
          receiptIndexed, successorIndexed, crashes

vars == <<head, funded, operatorReady, needsRenewal, repairable, canWrite,
          live, saved, captured, sawRejection, hold, receiptIndexed, successorIndexed, crashes>>

Original == <<"original", 0, 1>>
Renewed == <<"renewed", 0, 1>>
Heads == {Original, Renewed}
\* Include mismatched vout and round in the query domain independently of renewal.
Queries == Heads \cup {<<"original", 1, 1>>, <<"original", 0, 2>>}
NoHead == <<"missing", 0, 0>>
NoTrace == [point |-> NoHead, matched |-> FALSE]
Traces == [point : Heads, matched : BOOLEAN] \cup {NoTrace}
NoAttempt == [point |-> NoHead, issue |-> "none"]
Attempts == [point : Heads, issue : {"unsupported", "transient"}] \cup {NoAttempt}

Init ==
  /\ head = Original /\ funded = TRUE /\ operatorReady = FALSE
  /\ needsRenewal \in BOOLEAN /\ repairable \in BOOLEAN /\ canWrite \in BOOLEAN
  /\ live = NoAttempt /\ saved = NoTrace /\ captured = NoTrace
  /\ sawRejection = FALSE /\ hold = FALSE /\ receiptIndexed = FALSE /\ successorIndexed = FALSE
  /\ crashes = 0

\* A matched rejection sets the real hold even when diagnostics cannot be saved.
Reject(matched) ==
  /\ funded /\ ~operatorReady
  /\ live' = [point |-> head, issue |-> IF matched THEN "unsupported" ELSE "transient"]
  /\ sawRejection' = (sawRejection \/ matched)
  /\ hold' = (hold \/ matched)
  /\ LET trace == [point |-> head, matched |-> matched]
     IN /\ saved' = IF canWrite /\ (matched \/ AcceptUnmatched) THEN trace ELSE saved
        /\ captured' = IF canWrite /\ matched THEN trace ELSE captured
  /\ UNCHANGED <<head, funded, operatorReady, needsRenewal, repairable, canWrite,
                 receiptIndexed, successorIndexed, crashes>>

Transient ==
  /\ funded
  /\ live' = [point |-> head, issue |-> "transient"]
  /\ hold' = IF TransientClearsHold THEN FALSE ELSE hold
  /\ UNCHANGED <<head, funded, operatorReady, needsRenewal, repairable, canWrite, saved, captured,
                 sawRejection, receiptIndexed, successorIndexed, crashes>>

Restart ==
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ live' = NoAttempt
  /\ saved' = IF ForgetHistory THEN NoTrace ELSE saved
  /\ UNCHANGED <<head, funded, operatorReady, needsRenewal, repairable, canWrite, captured,
                 sawRejection, hold, receiptIndexed, successorIndexed>>

\* Recovery has no diagnostic-storage dependency.
MayProgress == ~HistoryRequired \/ (saved.matched /\ saved.point = head)

Renew ==
  /\ funded /\ head = Original /\ MayProgress
  /\ ~RenewalRequiresOperator \/ operatorReady
  /\ head' = Renewed
  /\ UNCHANGED <<funded, operatorReady, needsRenewal, repairable, canWrite, live, saved, captured,
                 sawRejection, hold, receiptIndexed, successorIndexed, crashes>>

OperatorReturns ==
  /\ repairable /\ ~operatorReady /\ operatorReady' = TRUE
  /\ UNCHANGED <<head, funded, needsRenewal, repairable, canWrite, live, saved, captured,
                 sawRejection, hold, receiptIndexed, successorIndexed, crashes>>

Settle ==
  /\ funded /\ operatorReady /\ (~needsRenewal \/ head = Renewed) /\ MayProgress
  /\ funded' = FALSE
  /\ UNCHANGED <<head, operatorReady, needsRenewal, repairable, canWrite, live, saved, captured,
                 sawRejection, hold, receiptIndexed, successorIndexed, crashes>>

IndexReceipt ==
  /\ ~funded /\ ~receiptIndexed /\ receiptIndexed' = TRUE
  /\ UNCHANGED <<head, funded, operatorReady, needsRenewal, repairable, canWrite, live, saved, captured,
                 sawRejection, hold, successorIndexed, crashes>>

IndexSuccessor ==
  /\ ~funded /\ ~successorIndexed /\ successorIndexed' = TRUE
  /\ UNCHANGED <<head, funded, operatorReady, needsRenewal, repairable, canWrite, live, saved, captured,
                 sawRejection, hold, receiptIndexed, crashes>>

Release ==
  /\ hold /\ receiptIndexed /\ (ReceiptOnly \/ successorIndexed)
  /\ hold' = FALSE
  /\ UNCHANGED <<head, funded, operatorReady, needsRenewal, repairable, canWrite, live, saved, captured,
                 sawRejection, receiptIndexed, successorIndexed, crashes>>

Next ==
  (\E matched \in BOOLEAN : Reject(matched)) \/ Transient \/ Restart \/ Renew \/
  OperatorReturns \/ Settle \/ IndexReceipt \/ IndexSuccessor \/ Release

Spec ==
  /\ Init /\ [][Next]_vars
  /\ WF_vars(Renew) /\ WF_vars(OperatorReturns) /\ WF_vars(Settle)
  /\ WF_vars(IndexReceipt) /\ WF_vars(IndexSuccessor) /\ WF_vars(Release)

VisibleAt(point) ==
  IF (funded \/ ShowOnIdle) /\ saved # NoTrace /\
     (IF RoundOnly THEN saved.point[3] = point[3] ELSE saved.point = point)
  THEN saved ELSE NoTrace

CurrentIssue ==
  IF (funded /\ live.point = head /\ live.issue = "unsupported") \/ (PromoteHistory /\ VisibleAt(head) # NoTrace)
  THEN "unsupported" ELSE "none"

TypeOK ==
  /\ head \in Heads
  /\ {funded, operatorReady, needsRenewal, repairable, canWrite, sawRejection, hold,
      receiptIndexed, successorIndexed} \subseteq BOOLEAN
  /\ live \in Attempts /\ saved \in Traces /\ captured \in Traces
  /\ crashes \in 0..MaxCrashes

ExactTrace ==
  \A point \in Queries : VisibleAt(point) # NoTrace =>
    funded /\ VisibleAt(point).matched /\ VisibleAt(point).point = point

DurableTrace == saved = captured
HoldRequiresIndexedRecovery == sawRejection /\ ~(receiptIndexed /\ successorIndexed) => hold
RecoveryCannotPromoteHistory == CurrentIssue = "unsupported" => funded /\ live.point = head /\ live.issue = "unsupported" /\ sawRejection
NeededRenewalCompletes == needsRenewal ~> head = Renewed
EventuallyRecovers == repairable => <>(~funded /\ receiptIndexed /\ successorIndexed /\ ~hold)
=============================================================================
