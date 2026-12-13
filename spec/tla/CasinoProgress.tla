--------------------------- MODULE CasinoProgress ---------------------------
EXTENDS Naturals, FiniteSets
(*
  RejectInput / Submit -> beacon-recovery.ts failedAdmission, beacon-vault.ts executeBeaconStep
  Submit -> beacon_arcade_atomic.ark admit, beacon-vault.ts buildBeaconAdmission
  Publish / Settle -> beacon-receipt.ts readArcadeRound, beacon-vault.ts buildBeaconSettlement
  Refuse / Reconcile -> beacon/service.ts rejectProof, recoverRejectedBatch
  Refresh -> executeBeaconStep conflict return and BeaconOrderRetries.finally
  Renew -> beacon-executor.ts registerBeaconRenewals, pool/renewal.ts PoolRenewalSupervisor
  Check / Open -> beacon/operator-proof.ts OperatorProofGate, pool/service.ts bootstrapLocked

  Main begins with the already admitted immutable round. A different, already
  activated pool has one healthy player behind an explicitly refused input.
  Neither player returns to sign. A newer control output invalidates old reads.
*)
CONSTANTS Workers, BreakRefresh, CanRepair, BreakProbe, BreakFence, BreakDeferral, BreakLocality,
          BreakDraw, BreakClaim, BreakFreshCheck
VARIABLES main, sibling, operator, head, reads, poison, proof, held,
          history, check, opened, badAdmission, badDraw, originalRound, staleActivation
vars == <<main, sibling, operator, head, reads, poison, proof, held,
          history, check, opened, badAdmission, badDraw, originalRound, staleActivation>>

Init ==
  /\ main = "funded" /\ sibling = "queued" /\ operator \in {"ready", "unsupported"}
  /\ head = 0 /\ reads = [w \in Workers |-> 2] /\ poison = TRUE
  /\ proof = [i \in 1..2 |-> "waiting"] /\ held = FALSE /\ history = FALSE /\ check = "none" /\ opened = FALSE
  /\ badAdmission = FALSE /\ badDraw = FALSE /\ originalRound = 1 /\ staleActivation = FALSE

Read(w) ==
  /\ sibling = "queued" /\ reads[w] = 2
  /\ reads' = [reads EXCEPT ![w] = head]
  /\ UNCHANGED <<main, sibling, operator, head, poison, proof, held, history, check,
                 opened, badAdmission, badDraw, originalRound, staleActivation>>

Drop(w) ==
  /\ reads[w] = head
  /\ reads' = [reads EXCEPT ![w] = 2]
  /\ UNCHANGED <<main, sibling, operator, head, poison, proof, held, history, check,
                 opened, badAdmission, badDraw, originalRound, staleActivation>>

Refresh(w) ==
  /\ ~BreakRefresh /\ reads[w] # 2 /\ reads[w] # head
  /\ reads' = [reads EXCEPT ![w] = 2]
  /\ UNCHANGED <<main, sibling, operator, head, poison, proof, held, history, check,
                 opened, badAdmission, badDraw, originalRound, staleActivation>>

RejectInput ==
  /\ sibling = "queued" /\ poison /\ \E w \in Workers : reads[w] = head
  /\ poison' = BreakDeferral
  /\ reads' = [w \in Workers |-> 2]
  /\ UNCHANGED <<main, sibling, operator, head, proof, held, history, check,
                 opened, badAdmission, badDraw, originalRound, staleActivation>>

Submit(w) ==
  /\ reads[w] # 2 /\ ~poison
  /\ (~BreakLocality \/ ~held)
  /\ (BreakFence \/ (sibling = "queued" /\ reads[w] = head))
  /\ (BreakProbe \/ operator # "unsupported")
  /\ badAdmission' = (badAdmission \/ operator = "unsupported" \/ sibling # "queued" \/ reads[w] # head)
  /\ sibling' = "funded"
  /\ reads' = [reads EXCEPT ![w] = 2]
  /\ UNCHANGED <<main, operator, head, poison, proof, held, history, check,
                 opened, badDraw, originalRound, staleActivation>>

Renew ==
  /\ head = 0
  /\ head' = 1
  /\ originalRound' = IF BreakClaim /\ main = "funded" THEN 2 ELSE originalRound
  /\ UNCHANGED <<main, sibling, operator, reads, poison, proof, held, history, check,
                 opened, badAdmission, badDraw, staleActivation>>

Publish(pool) ==
  /\ (IF pool = 1 THEN main ELSE sibling) = "funded"
  /\ proof[pool] # "exact"
  /\ \E value \in (IF proof[pool] = "waiting" THEN {"wrong", "exact"} ELSE {"exact"}) :
       proof' = [proof EXCEPT ![pool] = value]
  /\ UNCHANGED <<main, sibling, operator, head, reads, poison, held, history, check,
                 opened, badAdmission, badDraw, originalRound, staleActivation>>

Degrade ==
  /\ operator = "ready" /\ operator' = "unsupported"
  /\ UNCHANGED <<main, sibling, head, reads, poison, proof, held, history, check,
                 opened, badAdmission, badDraw, originalRound, staleActivation>>

Refuse ==
  /\ operator = "unsupported" /\ main = "funded" /\ proof[1] = "exact" /\ ~held
  /\ held' = TRUE /\ check' = IF check = "fresh" THEN "stale" ELSE check
  /\ UNCHANGED <<main, sibling, operator, head, reads, poison, proof, history,
                 opened, badAdmission, badDraw, originalRound, staleActivation>>

Repair ==
  /\ CanRepair /\ operator = "unsupported" /\ operator' = "repaired"
  /\ UNCHANGED <<main, sibling, head, reads, poison, proof, held, history, check,
                 opened, badAdmission, badDraw, originalRound, staleActivation>>

Settle(pool) ==
  /\ (IF pool = 1 THEN main ELSE sibling) = "funded"
  /\ operator # "unsupported" /\ (proof[pool] = "exact" \/ (BreakDraw /\ proof[pool] = "wrong"))
  /\ main' = IF pool = 1 THEN "paid" ELSE main
  /\ sibling' = IF pool = 2 THEN "paid" ELSE sibling
  /\ badDraw' = (badDraw \/ proof[pool] # "exact")
  /\ UNCHANGED <<operator, head, reads, poison, proof, held, history, check,
                 opened, badAdmission, originalRound, staleActivation>>

Reconcile ==
  /\ held /\ main = "paid" /\ held' = FALSE
  /\ UNCHANGED <<main, sibling, operator, head, reads, poison, proof, history,
                 check, opened, badAdmission, badDraw, originalRound, staleActivation>>

RestoreHistory ==
  /\ ~history /\ history' = TRUE
  /\ UNCHANGED <<main, sibling, operator, head, reads, poison, proof, held,
                 check, opened, badAdmission, badDraw, originalRound, staleActivation>>

Check ==
  /\ operator # "unsupported" /\ check # "fresh" /\ check' = "fresh"
  /\ UNCHANGED <<main, sibling, operator, head, reads, poison, proof, held,
                 history, opened, badAdmission, badDraw, originalRound, staleActivation>>

ExpireCheck ==
  /\ check = "fresh" /\ check' = "stale"
  /\ UNCHANGED <<main, sibling, operator, head, reads, poison, proof, held,
                 history, opened, badAdmission, badDraw, originalRound, staleActivation>>

CanOpen == history /\ ~held /\ check = "fresh"
Open ==
  /\ ~opened /\ (CanOpen \/ (BreakFreshCheck /\ check = "stale"))
  /\ staleActivation' = ~CanOpen /\ opened' = TRUE
  /\ UNCHANGED <<main, sibling, operator, head, reads, poison, proof, held,
                 history, check, badAdmission, badDraw, originalRound>>

Next ==
  \/ \E w \in Workers : Read(w) \/ Drop(w) \/ Refresh(w) \/ Submit(w)
  \/ RejectInput \/ Renew \/ Publish(1) \/ Publish(2) \/ Degrade \/ Refuse \/ Repair
  \/ Settle(1) \/ Settle(2) \/ Reconcile \/ RestoreHistory \/ Check \/ ExpireCheck \/ Open

Spec == Init /\ [][Next]_vars
        /\ WF_vars(Publish(1)) /\ WF_vars(Publish(2)) /\ WF_vars(Repair)
        /\ WF_vars(Settle(1)) /\ WF_vars(Settle(2)) /\ WF_vars(Reconcile)
        /\ SF_vars(RejectInput)
        /\ (\A w \in Workers : WF_vars(Refresh(w)))
        /\ (\A w \in Workers : WF_vars(Read(w)))
        /\ (\A w \in Workers : SF_vars(Submit(w)))

TypeOK ==
  /\ main \in {"funded", "paid"} /\ sibling \in {"queued", "funded", "paid"}
  /\ operator \in {"ready", "unsupported", "repaired"}
  /\ originalRound \in 1..2 /\ head \in 0..1 /\ reads \in [Workers -> {2, 0, 1}]
  /\ proof \in [1..2 -> {"waiting", "wrong", "exact"}] /\ check \in {"none", "stale", "fresh"}
  /\ {poison, held, history, opened, badAdmission, badDraw, staleActivation} \subseteq BOOLEAN
OnlyCheckedCurrentHead == ~badAdmission
NoReroll == ~badDraw
ClaimSurvivesRenewal == originalRound = 1
FreshActivation == ~staleActivation
(* Deliberately too strong. A successful check cannot pin the future verifier. *)
SupportPersists == sibling = "funded" => operator # "unsupported"
OriginalCompletes == <>(main = "paid" /\ ~held)
OtherCompletes == <>(sibling = "paid")
LocalProgress == ((held /\ sibling = "queued" /\ ~poison /\ operator = "repaired" /\
                     (\E w \in Workers : reads[w] = head)) => ENABLED (\E w \in Workers : Submit(w)))
=============================================================================
