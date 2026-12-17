----------------------------- MODULE ElasticPartial ----------------------------
EXTENDS Integers, FiniteSets
\* Quote -> quoteElasticPartialFill. Fill -> buildElasticLiquidityFill and carry.
\* Resolve -> settleDraw. Four simultaneous wagers, slot 1 may never resolve.
CONSTANTS Fault, Slots
VARIABLES pending, delta, state, basis, paid, burned, returned, requested, minimum, cash, supply
vars == <<pending, delta, state, basis, paid, burned, returned, requested, minimum, cash, supply>>
Initial == 10000
Reserve == 2000
Nav == Initial + delta
Burn(price) == IF (requested * price) \div Initial < Reserve THEN requested
               ELSE LET limit == (Reserve * Initial - 1) \div price
                        gross == (limit * price) \div Initial
                    IN (gross * Initial + price - 1) \div price
Pay(b, price) == LET gross == (b * price) \div Initial IN gross - (gross * 75 + 9999) \div 10000
Init ==
    /\ pending = 1..Slots /\ delta = 0 /\ state = "ready"
    /\ requested \in {1000, 4000} /\ minimum \in {500, 3999}
    /\ cash = Reserve /\ supply = Initial
    /\ basis = 0 /\ paid = 0 /\ burned = 0 /\ returned = 0
Resolve ==
    /\ \E i \in pending \ {1}:
        /\ pending' = pending \ {i}
        /\ delta' \in {delta - 98, delta + 100}
    /\ UNCHANGED <<state, basis, paid, burned, returned, requested, minimum, cash, supply>>
Quote ==
    /\ state = "ready"
    /\ state' = "quoted" /\ basis' = Nav
    /\ UNCHANGED <<pending, delta, paid, burned, returned, requested, minimum, cash, supply>>
Reprice ==
    /\ state = "quoted" /\ basis # Nav /\ Fault # "stale"
    /\ state' = "ready"
    /\ UNCHANGED <<pending, delta, basis, paid, burned, returned, requested, minimum, cash, supply>>
Fill ==
    /\ state = "quoted" /\ (basis = Nav \/ Fault = "stale")
    /\ (Fault # "stall" \/ pending = {})
    /\ LET price == CASE Fault = "discount" -> Reserve
                       [] Fault = "stakes" -> basis + Cardinality(pending) * 100
                       [] OTHER -> basis
           b == Burn(price)
           p == Pay(b, price)
       IN /\ Fault = "minimum" \/ p * requested >= minimum * b
          /\ paid' = p /\ burned' = b /\ returned' = IF Fault = "change" THEN 0 ELSE requested - b
          /\ cash' = cash - p /\ supply' = supply - b
    /\ pending' = IF Fault = "ticket" THEN {} ELSE pending
    /\ basis' = Nav /\ state' = "paid"
    /\ UNCHANGED <<delta, requested, minimum>>
Expire ==
    /\ state = "quoted" /\ minimum > requested \div 2
    /\ state' = "refunded" /\ returned' = requested
    /\ UNCHANGED <<pending, delta, paid, burned, basis, requested, minimum, cash, supply>>
Next == Resolve \/ Quote \/ Reprice \/ Fill \/ Expire
Spec == Init /\ [][Next]_vars /\ WF_vars(Quote) /\ WF_vars(Reprice) /\ WF_vars(Fill) /\ WF_vars(Expire)
TypeOK == pending \subseteq 1..Slots /\ cash > 0 /\ supply > 0 /\ state \in {"ready","quoted","paid","refunded"}
Conserved == cash + paid = Reserve /\ supply + burned = Initial
Tickets == 1 \in pending
Owner == state \in {"paid","refunded"} => returned + burned = requested
Exact == state = "paid" => paid = Pay(burned, basis) /\ burned = Burn(basis)
Minimum == paid * requested >= burned * minimum
Progress == <>(state \in {"paid","refunded"})
=============================================================================
