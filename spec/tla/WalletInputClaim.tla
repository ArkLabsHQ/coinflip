----------------------------- MODULE WalletInputClaim -----------------------------
EXTENDS Naturals, FiniteSets
\* Select: browser sees an SDK balance before another tab saves its intent.
\* Claim: serialized check and first journal write in the renewal store's turn.
\* Post: only after successful persistence. Lose: reply lost, journal survives.
\* Retire: verified completion. Other keys and pre-existing recovery are outside
\* this model. A terminal input stays spent even if the SDK still reports it.
CONSTANTS Coins, BreakRecheck, BreakPartial, BreakLost, BreakPersist,
          BreakGlobal, BreakSchedule
VARIABLES phase, held, spent, sent, unowned, partial
vars == <<phase, held, spent, sent, unowned, partial>>
Actors == {"wager", "renew", "deposit"}
Funds == 1..Coins
\* A renewal includes a plain sponsor also wanted by a wager. A separate
\* deposit uses the remaining coins. No actor is required to answer a POST.
Needs(a) == CASE a = "wager" -> {1}
              [] a = "renew" -> {1, 2}
              [] OTHER -> Funds \ {1, 2}
Taken == UNION {held[a] : a \in Actors}
Init ==
  /\ phase = [a \in Actors |-> "idle"]
  /\ held = [a \in Actors |-> {}]
  /\ spent = {} /\ sent = {} /\ unowned = FALSE /\ partial = FALSE

Select(a) ==
  /\ phase[a] = "idle"
  /\ Needs(a) \cap (Taken \cup spent) = {}
  /\ phase' = [phase EXCEPT ![a] = "selected"]
  /\ UNCHANGED <<held, spent, sent, unowned, partial>>

Claim(a) ==
  /\ phase[a] = "selected"
  /\ ~BreakGlobal \/ Taken = {}
  /\ Needs(a) \cap spent = {}
  /\ LET overlap == Needs(a) \cap Taken # {}
         conflict == overlap /\ ~BreakRecheck
         keep == IF conflict THEN (IF BreakPartial THEN Needs(a) \ Taken ELSE {}) ELSE Needs(a)
     IN /\ held' = [held EXCEPT ![a] = keep]
        /\ phase' = [phase EXCEPT ![a] = IF conflict THEN "rejected" ELSE "saved"]
        /\ partial' = (partial \/ (conflict /\ keep # {}))
  /\ UNCHANGED <<spent, sent, unowned>>

Post(a) ==
  /\ phase[a] = "saved" \/ (BreakPersist /\ phase[a] = "selected")
  /\ phase' = [phase EXCEPT ![a] = "sent"]
  /\ unowned' = (unowned \/ held[a] # Needs(a))
  /\ sent' = sent \cup {a}
  /\ UNCHANGED <<held, spent, partial>>

Lose(a) ==
  /\ phase[a] = "sent"
  /\ phase' = [phase EXCEPT ![a] = "unknown"]
  /\ held' = IF BreakLost THEN [held EXCEPT ![a] = {}] ELSE held
  /\ UNCHANGED <<spent, sent, unowned, partial>>

Retire(a) ==
  /\ phase[a] \in {"sent", "unknown"}
  /\ phase' = [phase EXCEPT ![a] = "done"]
  /\ held' = [held EXCEPT ![a] = {}]
  /\ spent' = spent \cup Needs(a)
  /\ UNCHANGED <<sent, unowned, partial>>

Next == \E a \in Actors : Select(a) \/ Claim(a) \/ Post(a) \/ Lose(a) \/ Retire(a)
Spec ==
  /\ Init /\ [][Next]_vars
  /\ WF_vars(Select("deposit"))
  /\ BreakSchedule \/ WF_vars(Claim("deposit"))
  /\ WF_vars(Post("deposit"))

TypeOK ==
  /\ phase \in [Actors -> {"idle", "selected", "rejected", "saved", "sent", "unknown", "done"}]
  /\ held \in [Actors -> SUBSET Funds] /\ spent \subseteq Funds /\ sent \subseteq Actors
  /\ unowned \in BOOLEAN /\ partial \in BOOLEAN
NoPartialReservation == ~partial
OneOwner == \A a,b \in Actors : a # b => held[a] \cap held[b] = {}
PersistBeforeSend == ~unowned
AmbiguousStillHeld == \A a \in Actors : phase[a] = "unknown" => held[a] = Needs(a)
IndependentProgress == <>("deposit" \in sent)
=============================================================================
