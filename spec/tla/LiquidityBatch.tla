----------------------------- MODULE LiquidityBatch -----------------------------
EXTENDS Integers, FiniteSets

CONSTANTS Tickets, MaxSlots, BreakAtomic, BreakMinimum, BreakFee, BreakExposure, BreakPayout, BreakOwner

VARIABLES nav, supply, stakeLocked, ticketState, lpState, lpPaid, lpShares,
          lpStartNav, lpStartSupply, paid, gamePnl, partial, wrongDestinations
vars == <<nav, supply, stakeLocked, ticketState, lpState, lpPaid, lpShares,
          lpStartNav, lpStartSupply, paid, gamePnl, partial, wrongDestinations>>

StartNav == 10000
StartSupply == 10000
Deposit == 1200
Burn == 1000
Held == 1500
Carrier == 330
Capacity == 1000000
DepositFee == 50
WithdrawalFee == 75
Orders == {"deposit", "withdraw"}
DepositMinimum == 1190
WithdrawMinimum == 800
Stake(t) == IF t = 1 THEN 500 ELSE 575
Prize(t) == (Stake(t) * 99 * (IF t = 1 THEN 2 ELSE 4)) \div 100
Exposure(t) == IF Prize(t) - Stake(t) > Stake(t) THEN Prize(t) - Stake(t) ELSE Stake(t)
RECURSIVE Total(_, _)
Total(set, value) ==
    IF set = {} THEN 0
    ELSE LET item == CHOOSE x \in set : TRUE IN value[item] + Total(set \ {item}, value)
Fee(value, bps) == (value * bps + 9999) \div 10000
Mint(n, s, bps) == ((Deposit - Fee(Deposit, bps)) * s) \div n
Gross(n, s) == (Burn * n) \div s
Withdrawal(n, s, bps) == Gross(n, s) - Fee(Gross(n, s), bps)
AdjustedNav(order) ==
    CASE order = "deposit" -> nav + Deposit
      [] order = "withdraw" -> nav - Withdrawal(nav, supply, WithdrawalFee)
      [] OTHER -> nav
Admitted == {t \in Tickets : ticketState[t] = "admitted"}

Init ==
    /\ nav = StartNav
    /\ supply = StartSupply
    /\ stakeLocked = 0
    /\ ticketState = [t \in Tickets |-> "pending"]
    /\ lpState = [o \in Orders |-> "pending"]
    /\ lpPaid = [o \in Orders |-> 0]
    /\ lpShares = [o \in Orders |-> 0]
    /\ lpStartNav = [o \in Orders |-> 0]
    /\ lpStartSupply = [o \in Orders |-> 0]
    /\ paid = [t \in Tickets |-> 0]
    /\ gamePnl = 0
    /\ partial = FALSE
    /\ wrongDestinations = {}

EligibleLP(order) ==
    IF order = "none" THEN TRUE
    ELSE /\ lpState[order] = "pending"
       /\ IF order = "deposit"
          THEN /\ nav + Deposit <= Capacity
               /\ BreakMinimum \/ Mint(nav, supply, IF BreakFee THEN 0 ELSE DepositFee) >= DepositMinimum
          ELSE /\ Burn <= Held
               /\ Burn < supply
               /\ BreakMinimum \/ Withdrawal(nav, supply, IF BreakFee THEN 0 ELSE WithdrawalFee) >= WithdrawMinimum

(* A valid LP-only fill has no tickets. Each other accepted fill consumes one idle
   head and the selected ticket inputs. An LP order is the optional final input. *)
Fill(order, tickets) ==
    /\ Admitted = {}
    /\ order # "none" \/ tickets # {}
    /\ EligibleLP(order)
    /\ \A t \in tickets : ticketState[t] = "pending"
    /\ Cardinality(tickets) <= MaxSlots
    /\ AdjustedNav(order) + Total(tickets, [t \in Tickets |-> Stake(t)]) <= Capacity
    /\ BreakExposure \/ Total(tickets, [t \in Tickets |-> Exposure(t)]) <= (AdjustedNav(order) * 2000) \div 10000
    /\ LET wd == Withdrawal(nav, supply, IF BreakFee THEN 0 ELSE WithdrawalFee)
           minted == Mint(nav, supply, IF BreakFee THEN 0 ELSE DepositFee)
       IN /\ nav' = CASE order = "deposit" -> nav + Deposit
                      [] order = "withdraw" -> nav - wd
                      [] OTHER -> nav
          /\ supply' = CASE order = "deposit" -> supply + minted
                         [] order = "withdraw" -> supply - Burn
                         [] OTHER -> supply
          /\ IF order \in Orders
             THEN /\ lpState' = [lpState EXCEPT ![order] = "filled"]
                  /\ lpPaid' = [lpPaid EXCEPT ![order] = Carrier + IF order = "withdraw" THEN wd ELSE 0]
                  /\ lpShares' = [lpShares EXCEPT ![order] = IF order = "deposit" THEN minted ELSE Held - Burn]
                  /\ lpStartNav' = [lpStartNav EXCEPT ![order] = nav]
                  /\ lpStartSupply' = [lpStartSupply EXCEPT ![order] = supply]
             ELSE UNCHANGED <<lpState, lpPaid, lpShares, lpStartNav, lpStartSupply>>
    /\ wrongDestinations' = IF BreakOwner /\ order \in Orders THEN wrongDestinations \cup {order} ELSE wrongDestinations
    /\ partial' = BreakAtomic /\ order \in Orders /\ tickets # {}
    /\ stakeLocked' = IF partial' THEN 0 ELSE Total(tickets, [t \in Tickets |-> Stake(t)])
    /\ ticketState' = [t \in Tickets |-> IF t \in tickets /\ ~partial' THEN "admitted" ELSE ticketState[t]]
    /\ UNCHANGED <<paid, gamePnl>>

(* A valid draw fixes winning slots. Each winner's payout is committed by the
   ticket and the other admitted slots pay zero. The action models a successful spend. *)
Settle(winners) ==
    /\ Admitted # {}
    /\ winners \subseteq Admitted
    /\ LET Award(t) == IF t \in winners THEN Prize(t) + IF BreakPayout THEN 1 ELSE 0 ELSE 0
           payouts == Total(winners, [t \in Tickets |-> Award(t)])
       IN /\ nav' = nav + stakeLocked - payouts
          /\ gamePnl' = gamePnl + stakeLocked - payouts
          /\ paid' = [t \in Tickets |-> IF t \in Admitted THEN Award(t) ELSE paid[t]]
    /\ stakeLocked' = 0
    /\ ticketState' = [t \in Tickets |-> IF t \in winners THEN "won" ELSE IF t \in Admitted THEN "lost" ELSE ticketState[t]]
    /\ UNCHANGED <<supply, lpState, lpPaid, lpShares, lpStartNav, lpStartSupply, partial, wrongDestinations>>

(* The expiry clock and eligibility are checked in the order's own script.
   This action starts at the spendable expiry branch and leaves the head alone. *)
Refund(order) ==
    /\ lpState[order] = "pending"
    /\ lpState' = [lpState EXCEPT ![order] = "refunded"]
    /\ lpPaid' = [lpPaid EXCEPT ![order] = Carrier + IF order = "deposit" THEN Deposit ELSE 0]
    /\ lpShares' = [lpShares EXCEPT ![order] = IF order = "withdraw" THEN Held ELSE 0]
    /\ UNCHANGED <<nav, supply, stakeLocked, ticketState, lpStartNav, lpStartSupply, paid, gamePnl, partial, wrongDestinations>>

Next ==
    \/ \E order \in Orders \cup {"none"}, tickets \in SUBSET Tickets : Fill(order, tickets)
    \/ \E winners \in SUBSET Tickets : Settle(winners)
    \/ \E order \in Orders : Refund(order)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ nav \in 1..Capacity
    /\ supply \in Nat /\ supply > 0
    /\ stakeLocked \in Nat
    /\ ticketState \in [Tickets -> {"pending", "admitted", "won", "lost"}]
    /\ lpState \in [Orders -> {"pending", "filled", "refunded"}]
    /\ lpPaid \in [Orders -> Nat]
    /\ lpShares \in [Orders -> Nat]
    /\ lpStartNav \in [Orders -> Nat]
    /\ lpStartSupply \in [Orders -> Nat]
    /\ paid \in [Tickets -> Nat]
    /\ gamePnl \in Int
    /\ partial \in BOOLEAN
    /\ wrongDestinations \in SUBSET Orders

AtomicFill == ~partial
CommittedOwner == wrongDestinations = {}
MinReturn ==
    /\ lpState["deposit"] = "filled" => lpShares["deposit"] >= DepositMinimum
    /\ lpState["withdraw"] = "filled" => lpPaid["withdraw"] - Carrier >= WithdrawMinimum
ExactLiquidity ==
    /\ lpState["deposit"] = "filled" =>
       /\ lpPaid["deposit"] = Carrier
       /\ lpShares["deposit"] = Mint(lpStartNav["deposit"], lpStartSupply["deposit"], DepositFee)
    /\ lpState["withdraw"] = "filled" =>
       /\ lpPaid["withdraw"] = Carrier + Withdrawal(lpStartNav["withdraw"], lpStartSupply["withdraw"], WithdrawalFee)
       /\ lpShares["withdraw"] = Held - Burn
    /\ lpState["deposit"] = "refunded" => lpPaid["deposit"] = Carrier + Deposit /\ lpShares["deposit"] = 0
    /\ lpState["withdraw"] = "refunded" => lpPaid["withdraw"] = Carrier /\ lpShares["withdraw"] = Held
CommittedExposure ==
    /\ Cardinality(Admitted) <= MaxSlots
    /\ Total(Admitted, [t \in Tickets |-> Exposure(t)]) <= (nav * 2000) \div 10000
    /\ nav + stakeLocked <= Capacity
    /\ stakeLocked = Total(Admitted, [t \in Tickets |-> Stake(t)])
ExactPayout ==
    \A t \in Tickets : paid[t] = IF ticketState[t] = "won" THEN Prize(t) ELSE 0
Conservation ==
    /\ LET appliedDeposit == IF lpState["deposit"] = "filled" THEN Deposit ELSE 0
           appliedWithdrawal == IF lpState["withdraw"] = "filled" THEN lpPaid["withdraw"] - Carrier ELSE 0
           played == {t \in Tickets : ticketState[t] \in {"won", "lost"}}
       IN /\ nav + stakeLocked = StartNav + appliedDeposit - appliedWithdrawal
                                    + Total(played \cup Admitted, [t \in Tickets |-> Stake(t)]) - Total(Tickets, paid)
          /\ gamePnl = Total(played, [t \in Tickets |-> Stake(t)]) - Total(Tickets, paid)
    /\ supply = StartSupply + (IF lpState["deposit"] = "filled" THEN lpShares["deposit"] ELSE 0)
                            - (IF lpState["withdraw"] = "filled" THEN Held - lpShares["withdraw"] ELSE 0)
=============================================================================
