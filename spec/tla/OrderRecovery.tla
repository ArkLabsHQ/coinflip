----------------------------- MODULE OrderRecovery -----------------------------
EXTENDS Naturals, FiniteSets

(* Action anchors
   Save/Dispatch/Confirm/Resume    liquidity-input.ts stageLiquidityOrder
                                  beaconLiquidity.ts queueVaultLiquidity, resolveQueued
                                  pool-game-vault.ts submitPoolWalletStage
   Observe/Record                 beaconLiquidity.ts checkVaultLiquidity, resolveQueued
                                  beaconTable.ts checkSavedWager
                                  liquidity-input.ts recoverLiquidityOutcome
   Fill/Refund/Settle             beacon-vault.ts executeBeaconStep, refundNextBeaconOrder
                                  liquidity-input.ts refundLiquidityOrder
   Restart                        fundedPoolJournal.ts restorePoolHolds
   Collect                        beaconLiquidity.ts releaseShareCash
*)
CONSTANTS Orders, Observers, ClockLimit, Lifetime,
          BreakReplay, BreakExpiry, BreakEvidence, BreakComparison, BreakRefundIsolation

VARIABLES now, journal, used, deadline, phase, sends, prepared, index, observed,
          connected, blocked, early, stale, unverified
vars == <<now, journal, used, deadline, phase, sends, prepared, index, observed,
          connected, blocked, early, stale, unverified>>

Terminal == {"paid", "refunded", "collect"}
Available == {"empty", "unknown", "funded", "admitted"} \cup Terminal
Request == {"none", "saved", "dispatched", "confirmed", "collect"}
EmptyObservation == <<0, "none", "empty">>
ReceiptValues == Terminal \cup {"missing", "inconsistent"}
Change(f, o, val) == [f EXCEPT ![o] = val]

Init ==
  /\ now = 0 /\ journal = <<0, "none">> /\ used = {}
  /\ deadline = [o \in Orders |-> 0] /\ phase = [o \in Orders |-> "empty"]
  /\ sends = [o \in Orders |-> {}] /\ prepared = [o \in Orders |-> FALSE]
  /\ index = [o \in Orders |-> "missing"]
  /\ observed = [r \in Observers |-> EmptyObservation]
  /\ connected = TRUE /\ blocked = FALSE /\ early = {} /\ stale = FALSE /\ unverified = FALSE

Save(o) ==
  /\ connected /\ journal[1] = 0 /\ o \notin used /\ now + Lifetime <= ClockLimit
  /\ journal' = <<o, "saved">> /\ used' = used \cup {o}
  /\ deadline' = Change(deadline, o, now + Lifetime)
  /\ UNCHANGED <<now, phase, sends, prepared, index, observed, connected, blocked, early, stale, unverified>>

Dispatch(o) ==
  /\ connected /\ journal = <<o, "saved">> /\ now < deadline[o]
  /\ journal' = <<o, "dispatched">> /\ sends' = Change(sends, o, {1})
  /\ phase' = Change(phase, o, "unknown")
  /\ UNCHANGED <<now, used, deadline, prepared, index, observed, connected, blocked, early, stale, unverified>>

(* Resume can reissue the exact signed submit when its response was lost. *)
Retry(o) ==
  /\ connected /\ journal = <<o, "dispatched">> /\ ~prepared[o] /\ sends[o] = {1}
  /\ sends' = Change(sends, o, IF BreakReplay THEN {1, 2} ELSE {1})
  /\ prepared' = Change(prepared, o, TRUE)
  /\ UNCHANGED <<now, journal, used, deadline, phase, index, observed, connected, blocked, early, stale, unverified>>

SaveFinalize(o) ==
  /\ connected /\ journal = <<o, "dispatched">> /\ ~prepared[o]
  /\ prepared' = Change(prepared, o, TRUE)
  /\ UNCHANGED <<now, journal, used, deadline, phase, sends, index, observed, connected, blocked, early, stale, unverified>>

(* Funding can index before a response, or after explicit finalization. *)
OperatorFunds(o) ==
  /\ phase[o] = "unknown"
  /\ phase' = Change(phase, o, "funded")
  /\ UNCHANGED <<now, journal, used, deadline, sends, prepared, index, observed, connected, blocked, early, stale, unverified>>

Confirm(o) ==
  /\ connected /\ journal = <<o, "dispatched">> /\ phase[o] \in {"funded", "admitted"} \cup Terminal
  /\ journal' = <<o, "confirmed">>
  /\ UNCHANGED <<now, used, deadline, phase, sends, prepared, index, observed, connected, blocked, early, stale, unverified>>

DiscardUnsent(o) ==
  /\ connected /\ journal = <<o, "saved">> /\ now >= deadline[o]
  /\ journal' = <<0, "none">>
  /\ UNCHANGED <<now, used, deadline, phase, sends, prepared, index, observed, connected, blocked, early, stale, unverified>>

Fill(o, outcome) ==
  /\ phase[o] = "funded" /\ ~blocked /\ (now < deadline[o] \/ BreakExpiry)
  /\ phase' = Change(phase, o, outcome)
  /\ early' = IF now < deadline[o] THEN early ELSE early \cup {o}
  /\ UNCHANGED <<now, journal, used, deadline, sends, prepared, index, observed, connected, blocked, stale, unverified>>

Settle(o) ==
  /\ phase[o] = "admitted" /\ ~blocked
  /\ phase' = Change(phase, o, "paid")
  /\ UNCHANGED <<now, journal, used, deadline, sends, prepared, index, observed, connected, blocked, early, stale, unverified>>

Refund(o) ==
  /\ phase[o] = "funded" /\ now >= deadline[o] /\ (~BreakRefundIsolation \/ ~blocked)
  /\ phase' = Change(phase, o, "refunded")
  /\ UNCHANGED <<now, journal, used, deadline, sends, prepared, index, observed, connected, blocked, early, stale, unverified>>

Index(o, value) ==
  /\ index[o] # value /\ (value = "inconsistent" \/ phase[o] = value)
  /\ index' = Change(index, o, value)
  /\ UNCHANGED <<now, journal, used, deadline, phase, sends, prepared, observed, connected, blocked, early, stale, unverified>>

Observe(r, o) ==
  /\ connected /\ journal = <<o, "confirmed">> /\ observed[r] = EmptyObservation
  /\ observed' = Change(observed, r, <<o, "confirmed", index[o]>>)
  /\ UNCHANGED <<now, journal, used, deadline, phase, sends, prepared, index, connected, blocked, early, stale, unverified>>

Record(r, o, outcome) ==
  /\ connected /\ observed[r] = <<o, "confirmed", outcome>>
  /\ (outcome \in Terminal \/ BreakEvidence)
  /\ (journal = <<o, "confirmed">> \/ BreakComparison)
  /\ journal' = IF outcome = "collect" THEN <<o, "collect">> ELSE <<0, "none">>
  /\ stale' = (stale \/ journal # <<o, "confirmed">>)
  /\ unverified' = (unverified \/ outcome \notin Terminal)
  /\ observed' = Change(observed, r, EmptyObservation)
  /\ UNCHANGED <<now, used, deadline, phase, sends, prepared, index, connected, blocked, early>>

ForgetObservation(r) ==
  /\ observed[r] # EmptyObservation
  /\ observed' = Change(observed, r, EmptyObservation)
  /\ UNCHANGED <<now, journal, used, deadline, phase, sends, prepared, index, connected, blocked, early, stale, unverified>>

Collect(o) ==
  /\ connected /\ journal = <<o, "collect">> /\ phase[o] = "collect"
  /\ journal' = <<0, "none">>
  /\ UNCHANGED <<now, used, deadline, phase, sends, prepared, index, observed, connected, blocked, early, stale, unverified>>

Restart ==
  /\ connected' = ~connected
  /\ observed' = [r \in Observers |-> EmptyObservation]
  /\ UNCHANGED <<now, journal, used, deadline, phase, sends, prepared, index, blocked, early, stale, unverified>>

BlockAdmission ==
  /\ ~blocked /\ blocked' = TRUE
  /\ UNCHANGED <<now, journal, used, deadline, phase, sends, prepared, index, observed, connected, early, stale, unverified>>

Tick ==
  /\ now < ClockLimit /\ now' = now + 1
  /\ UNCHANGED <<journal, used, deadline, phase, sends, prepared, index, observed, connected, blocked, early, stale, unverified>>

Next ==
  \/ \E o \in Orders:
      \/ Save(o) \/ Dispatch(o) \/ Retry(o) \/ SaveFinalize(o) \/ OperatorFunds(o) \/ Confirm(o)
      \/ DiscardUnsent(o) \/ Fill(o, "admitted") \/ Fill(o, "paid") \/ Fill(o, "collect")
      \/ Settle(o) \/ Refund(o) \/ Collect(o)
      \/ \E value \in Terminal \cup {"inconsistent"}: Index(o, value)
      \/ \E r \in Observers:
          \/ Observe(r, o)
          \/ \E outcome \in ReceiptValues: Record(r, o, outcome)
  \/ \E r \in Observers: ForgetObservation(r)
  \/ Restart \/ BlockAdmission \/ Tick

Spec == Init /\ [][Next]_vars /\ WF_vars(Tick)
        /\ \A o \in Orders: WF_vars(Refund(o))

TypeOK ==
  /\ now \in 0..ClockLimit /\ journal \in (Orders \cup {0}) \X Request /\ used \subseteq Orders
  /\ deadline \in [Orders -> 0..ClockLimit] /\ phase \in [Orders -> Available]
  /\ sends \in [Orders -> SUBSET {1, 2}] /\ prepared \in [Orders -> BOOLEAN]
  /\ index \in [Orders -> ReceiptValues]
  /\ observed \in [Observers -> ({EmptyObservation} \cup (Orders \X {"confirmed"} \X ReceiptValues))]
  /\ connected \in BOOLEAN /\ blocked \in BOOLEAN /\ early \subseteq Orders /\ stale \in BOOLEAN /\ unverified \in BOOLEAN

ExactReplay == \A o \in Orders: Cardinality(sends[o]) <= 1
FillBeforeExpiry == early = {}
ExactEvidenceBeforeClear == ~unverified
FreshObservationBeforeClear == ~stale
PreserveRecoverableOrder ==
  \A o \in Orders: phase[o] \in {"unknown", "funded", "admitted"} => journal[1] = o

RefundIndependent ==
  \A o \in Orders: (blocked /\ now >= deadline[o] /\ phase[o] = "funded") ~> (phase[o] = "refunded")

=============================================================================
