---------------------------- MODULE ElasticDirect ----------------------------
EXTENDS Integers, FiniteSets
(*
  Split / Merge    -> elastic-liquidity.ts buildElasticScale, beacon_elastic_bank.ark scale
  Admit / Settle   -> beacon_elastic_game.ark direct, settleDraw
  Renew            -> beacon_elastic_game.ark renew
  Queue / Refund   -> liquidity-input.ts stageLiquidityOrder, refundLiquidityOrder
  Fill             -> elastic-liquidity.ts buildElasticLiquidityFill, beacon_elastic_bank.ark liquidity
  Draining         -> Spellbook planElasticVault via beacon-vault.ts elasticStep
  Final redemption -> beacon_elastic_game.ark close

  Each spend consumes the current bank and/or slot output atomically. Duplicate
  delivery or a losing concurrent spend stutters. A signed LP minimum survives
  a change to the quote between queue and fill. Slot 2 may stay funded forever.
  All other draws, idle sweeps during a drain and acceptable orders get fair
  service. Expiry is possible but never forced to discharge the fill property.

  Bounds: one LP request, four distinct game controls, a bounded number of
  wagers, one renewal of the possibly stuck slot. Round verification, identity
  checks, outpoint replay and network recovery are separate abstractions.
*)
CONSTANTS MaxGames, BreakDebit, BreakCounter, BreakIdle, BreakPriority,
          BreakConsent, BreakMinimum, BreakPrice, BreakRetire, BreakIsolation,
          BreakSupply, BreakSplitCap
VARIABLES cash, deployed, game, pending, renewed, played, profit, shares, controls, lp
vars == <<cash, deployed, game, pending, renewed, played, profit, shares, controls, lp>>

Slots == 2..5
Healthy == Slots \ {2}
AllControls == Slots \cup {0}
Stake == 500
Prize == 990
Allocation == 5000
Capital == 5 * Allocation
Supply == 25000
Deposit == 5000
Burn == 2500
Kinds == {"deposit", "partial", "cash", "final", "highMinimum"}
EmptyOrder == [status |-> "none", kind |-> "none", quote |-> 0, basis |-> 0,
               count |-> 0, paid |-> 0, minted |-> 0, burned |-> 0, reserves |-> 0]

Live == {i \in Slots: game[i] > 0}
Equity == cash + game[2] + game[3] + game[4] + game[5] - Stake * Cardinality(pending)
Waiting == lp.status = "queued"
IdleEquity(i) == IF i \in pending THEN 0 ELSE game[i]
Free == cash + IdleEquity(2) + IdleEquity(3) + IdleEquity(4) + IdleEquity(5)
Fee(amount, bps) == (amount * bps + 9999) \div 10000
Minimum(k) == CASE k = "highMinimum" -> Capital
                [] k = "cash" -> 1000
                [] OTHER -> 1
Mint(k, price) == IF k = "deposit" THEN ((Deposit - Fee(Deposit, 50)) * Supply) \div price ELSE 0
Burned(k) == CASE k = "deposit" -> 0 [] k = "final" -> Supply [] OTHER -> Burn
Payout(k, price) ==
  LET gross == (price * Burn) \div Supply IN
  CASE k = "deposit" -> 0 [] k = "final" -> price [] OTHER -> gross - Fee(gross, 75)
Draining ==
  /\ Waiting /\ (lp.kind = "cash" \/ pending = {})
  /\ Mint(lp.kind, Free) + Payout(lp.kind, Free) >= Minimum(lp.kind)
Operating == lp.status = "none" \/ (Waiting /\ ~Draining)

Init ==
  /\ cash = Capital
  /\ deployed = 0
  /\ game = [i \in Slots |-> 0]
  /\ pending = {}
  /\ renewed = FALSE
  /\ played = 0
  /\ profit = 0
  /\ shares = Supply
  /\ controls = AllControls
  /\ lp = EmptyOrder

Split(i) ==
  /\ Operating \/ (BreakPriority /\ Waiting)
  /\ game[i] = 0 /\ Allocation < cash /\ (BreakSplitCap \/ 2 * Allocation <= cash)
  /\ game' = [game EXCEPT ![i] = Allocation]
  /\ cash' = IF BreakDebit THEN cash ELSE cash - Allocation
  /\ deployed' = IF BreakCounter THEN deployed ELSE deployed + 1
  /\ shares' = IF BreakSupply THEN shares + 1 ELSE shares
  /\ UNCHANGED <<pending, renewed, played, profit, controls, lp>>

Merge(i) ==
  /\ lp.status \in {"none", "queued"}
  /\ i \in Live /\ (BreakIdle \/ i \notin pending)
  /\ cash' = cash + game[i]
  /\ game' = [game EXCEPT ![i] = 0]
  /\ deployed' = deployed - 1
  /\ UNCHANGED <<pending, renewed, played, profit, shares, controls, lp>>

Admit(i) ==
  /\ Operating /\ played < MaxGames
  /\ i \notin pending /\ 5 * Stake <= game[i]
  /\ game' = [game EXCEPT ![i] = @ + Stake]
  /\ pending' = pending \cup {i}
  /\ played' = played + 1
  /\ UNCHANGED <<cash, deployed, renewed, profit, shares, controls, lp>>

Renew ==
  /\ 2 \in pending /\ ~renewed
  /\ renewed' = TRUE
  /\ UNCHANGED <<cash, deployed, game, pending, played, profit, shares, controls, lp>>

Settle(i) ==
  /\ i \in pending
  /\ \E payout \in {0, Prize}:
       /\ game' = [game EXCEPT ![i] = @ - payout]
       /\ profit' = profit + Stake - payout
  /\ pending' = pending \ {i}
  /\ renewed' = IF i = 2 THEN FALSE ELSE renewed
  /\ UNCHANGED <<cash, deployed, played, shares, controls, lp>>

Queue ==
  /\ lp.status = "none"
  /\ \E kind \in Kinds:
       \* Only a faulty keeper retains a quote instead of re-reading the bank.
       lp' = [lp EXCEPT !.status = "queued", !.kind = kind,
                        !.quote = IF BreakPrice THEN cash ELSE 0]
  /\ UNCHANGED <<cash, deployed, game, pending, renewed, played, profit, shares, controls>>

Fill ==
  /\ Waiting
  /\ deployed = 0 \/ (~BreakIsolation /\ lp.kind = "cash" /\ Live = pending)
     \/ (BreakConsent /\ lp.kind = "partial")
  /\ LET k == lp.kind
         price == IF BreakPrice THEN lp.quote ELSE cash
         minted == Mint(k, price)
         payout == Payout(k, price)
         final == k = "final"
     IN
       /\ BreakMinimum \/ (IF k = "deposit" THEN minted ELSE payout) >= Minimum(k)
       /\ cash' = cash + (IF k = "deposit" THEN Deposit ELSE 0) - payout
       /\ shares' = shares + minted - Burned(k)
       /\ controls' = IF final THEN (IF BreakRetire THEN {5} ELSE {}) ELSE controls
       /\ lp' = [lp EXCEPT !.status = "filled", !.basis = cash, !.count = deployed,
                           !.paid = payout, !.minted = minted, !.burned = Burned(k),
                           !.reserves = IF final THEN 1650 ELSE 0]
  /\ UNCHANGED <<deployed, game, pending, renewed, played, profit>>

Expire ==
  /\ Waiting
  /\ lp' = [EmptyOrder EXCEPT !.status = "expired"]
  /\ UNCHANGED <<cash, deployed, game, pending, renewed, played, profit, shares, controls>>

Refund ==
  /\ lp.status = "expired"
  /\ lp' = [lp EXCEPT !.status = "refunded"]
  /\ UNCHANGED <<cash, deployed, game, pending, renewed, played, profit, shares, controls>>

Next ==
  \/ \E i \in Slots: Admit(i) \/ Settle(i) \/ Merge(i) \/ Split(i)
  \/ Renew \/ Queue \/ Fill \/ Expire \/ Refund

Spec ==
  /\ Init /\ [][Next]_vars
  /\ \A i \in Healthy: WF_vars(Settle(i))
  /\ \A i \in Slots: WF_vars(Draining /\ Merge(i))
  /\ WF_vars(Fill)
  /\ WF_vars(Refund)

TypeOK ==
  /\ cash \in Nat /\ game \in [Slots -> Nat]
  /\ deployed \in 0..4 /\ pending \subseteq Slots /\ renewed \in BOOLEAN
  /\ played \in 0..MaxGames /\ profit \in Int
  /\ shares \in Nat /\ controls \subseteq AllControls
  /\ lp.status \in {"none", "queued", "filled", "expired", "refunded"}
  /\ lp.kind \in Kinds \cup {"none"}
  /\ lp.paid \in Nat /\ lp.minted \in Nat /\ lp.burned \in Nat

BankCount == deployed = Cardinality(Live)
KeepLiquidReserve == lp.status # "filled" => cash >= Allocation
PreserveWagers == \A i \in pending: game[i] >= Prize
OneSupply == shares = Supply + lp.minted - lp.burned
Conservation ==
  Equity = Capital + profit + (IF lp.minted > 0 THEN Deposit ELSE 0) - lp.paid
ExitConsent ==
  lp.status = "filled" /\ lp.count > 0 => lp.kind = "cash" /\ shares > 0
SignedMinimum == lp.status = "filled" => lp.paid + lp.minted >= Minimum(lp.kind)
CurrentPrice ==
  lp.status = "filled" =>
    /\ lp.minted = Mint(lp.kind, lp.basis)
    /\ lp.paid = Payout(lp.kind, lp.basis)
    /\ lp.burned = Burned(lp.kind)
FinalExit ==
  IF shares = 0 THEN
    /\ controls = {} /\ pending = {} /\ deployed = 0 /\ cash = 0
    /\ lp.kind = "final" /\ lp.paid = lp.basis /\ lp.reserves = 1650
  ELSE controls = AllControls /\ cash > 0 /\ lp.reserves = 0

CashProgress == (Waiting /\ lp.kind = "cash") ~> (lp.status \in {"filled", "refunded"})

\* With bounded new games, a fair drain eventually has at most one jam.
\* Normal orders may then await that draw. The cash floor remains attainable.
Owed ==
  \/ pending \cap Healthy # {}
  \/ lp.status = "expired"
  \/ Waiting /\ (lp.kind = "cash" \/ (2 \notin pending /\ lp.kind # "highMinimum"))
Progress == Owed ~> ~Owed
=============================================================================
