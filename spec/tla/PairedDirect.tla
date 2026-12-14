---------------------------- MODULE PairedDirect ----------------------------
EXTENDS Integers, FiniteSets
(*
  Hint / Sign / Retry -> beacon/direct-routing.ts choose;
    beaconTable.ts playTable; direct-wager.ts stageDirectWager
  Admit -> direct-relay.ts relayDirectWager; beacon_arcade_paired.ark direct
  Settle -> beacon-vault.ts executeBeaconStep; beacon_arcade_paired.ark settle
  Renew -> beacon-executor.ts registerBeaconRenewals; beacon_arcade_paired.ark renew
  Queue / Quote / Fill -> liquidity-input.ts stageLiquidityOrder;
    paired-liquidity.ts buildPairedLiquidityFill; beacon_arcade_paired.ark liquidity
  Tick / Refund -> liquidity-input.ts refundLiquidityOrder; beacon_paired_liquidity.ark refund

  Two independent control outputs share one LP balance and one supply.
  Head revisions represent spends. A hint changes only local client state and
  router preference. Players sign against exact head revisions. A player can
  abandon an unsubmitted wager. A keeper settles using the committed proof.
  Vault 1 may never receive a valid proof. Vault 2's proof is assumed available.
  One LP queues one deposit, partial withdrawal or final withdrawal. A fill
  spends both authenticated idle heads. A timed-out order is refundable
  without spending either vault. One renewal per lane exercises replacement.

  Amounts and rounds are bounded. This assumes authorized wallet inputs,
  correct cryptography and eventual operator/index response for fair operations.
  It does not guarantee LP fills when games never leave both vaults idle, or
  exercise actual evaluator semantics, transport retries or large arithmetic.
*)
CONSTANTS Players, Healthy, Deadline, BreakFallback, BreakExactHead,
          BreakJointWrite, BreakIdle, BreakDeadline, BreakRefundIsolation, BreakPricing
VARIABLES players, heads, slot, nav, supply, preferred, renewed, clock, lp
vars == <<players, heads, slot, nav, supply, preferred, renewed, clock, lp>>

Lanes == {1, 2}
Other(lane) == 3 - lane
None == 0
InitialNav == 12
InitialSupply == 8
Stake == 1
Deposit == 6
Burn == 2
Kinds == {"deposit", "partial", "final"}
EmptyClient == [phase |-> "idle", lane |-> None, revision |-> None, spent |-> None, pnl |-> 0]
EmptyOrder == [status |-> "none", kind |-> "none", quoted |-> <<0, 0>>,
               paid |-> 0, minted |-> 0, burned |-> 0, basis |-> 0,
               wasIdle |-> TRUE, fillTime |-> 0]
Idle(lane) == slot[lane] = None
Open == supply[1] > 0
BothIdle == \A lane \in Lanes: Idle(lane)
Equity == nav[1] + nav[2]
Eligible(lane) == Open /\ Idle(lane) /\ 5 * Stake <= nav[lane]

Init ==
  /\ players = [player \in Players |-> EmptyClient]
  /\ heads = <<1, 1>>
  /\ slot = <<None, None>>
  /\ nav = <<InitialNav, InitialNav>>
  /\ supply = <<InitialSupply, InitialSupply>>
  /\ preferred = 1
  /\ renewed = <<FALSE, FALSE>>
  /\ clock = 0
  /\ lp = EmptyOrder

Hint(player) ==
  LET lane == IF BreakFallback THEN 1
              ELSE IF Eligible(preferred) THEN preferred ELSE Other(preferred) IN
  /\ players[player].phase = "idle"
  /\ Eligible(lane)
  /\ players' = [players EXCEPT ![player] =
       [phase |-> "hinted", lane |-> lane, revision |-> heads[lane], spent |-> None, pnl |-> 0]]
  /\ preferred' = Other(lane)
  /\ UNCHANGED <<heads, slot, nav, supply, renewed, clock, lp>>

Sign(player) ==
  /\ players[player].phase = "hinted"
  /\ players' = [players EXCEPT ![player].phase = "signed"]
  /\ UNCHANGED <<heads, slot, nav, supply, preferred, renewed, clock, lp>>

Retry(player) ==
  LET client == players[player] IN
  /\ client.phase \in {"hinted", "signed"}
  /\ client.revision # heads[client.lane]
  /\ players' = [players EXCEPT ![player] = EmptyClient]
  /\ UNCHANGED <<heads, slot, nav, supply, preferred, renewed, clock, lp>>

Abandon(player) ==
  /\ player # Healthy
  /\ players[player].phase \in {"hinted", "signed"}
  /\ players' = [players EXCEPT ![player].phase = "abandoned"]
  /\ UNCHANGED <<heads, slot, nav, supply, preferred, renewed, clock, lp>>

Admit(player) ==
  LET client == players[player] IN
  LET lane == client.lane IN
  /\ client.phase = "signed"
  /\ Eligible(lane)
  /\ (BreakExactHead \/ client.revision = heads[lane])
  /\ slot' = [slot EXCEPT ![lane] = player]
  /\ heads' = [heads EXCEPT ![lane] = @ + 1]
  /\ players' = [players EXCEPT ![player].phase = "admitted", ![player].spent = heads[lane]]
  /\ UNCHANGED <<nav, supply, preferred, renewed, clock, lp>>

Settle(lane) ==
  /\ ~Idle(lane)
  /\ \E payout \in {0, 2 * Stake}:
       /\ players' = [players EXCEPT ![slot[lane]].phase = "settled", ![slot[lane]].pnl = Stake - payout]
       /\ nav' = [nav EXCEPT ![lane] = @ + Stake - payout]
  /\ slot' = [slot EXCEPT ![lane] = None]
  /\ heads' = [heads EXCEPT ![lane] = @ + 1]
  /\ UNCHANGED <<supply, preferred, renewed, clock, lp>>

Renew(lane) ==
  /\ Open /\ ~renewed[lane]
  /\ heads' = [heads EXCEPT ![lane] = @ + 1]
  /\ renewed' = [renewed EXCEPT ![lane] = TRUE]
  /\ UNCHANGED <<players, slot, nav, supply, preferred, clock, lp>>

Queue ==
  /\ lp.status = "none" /\ Open /\ clock < Deadline
  /\ \E kind \in Kinds:
       lp' = [lp EXCEPT !.status = "pending", !.kind = kind]
  /\ UNCHANGED <<players, heads, slot, nav, supply, preferred, renewed, clock>>

Quote ==
  /\ lp.status = "pending" /\ Open /\ clock < Deadline
  /\ (BreakIdle \/ BothIdle)
  /\ lp.quoted # heads
  /\ lp' = [lp EXCEPT !.quoted = heads]
  /\ UNCHANGED <<players, heads, slot, nav, supply, preferred, renewed, clock>>

Fee(amount, bps) == ((amount * bps) + 9999) \div 10000
Minted(kind, equity) == IF kind = "deposit" THEN
  ((Deposit - Fee(Deposit, 50)) * InitialSupply) \div equity ELSE 0
Burned(kind) == CASE kind = "partial" -> Burn
                  [] kind = "final" -> InitialSupply
                  [] OTHER -> 0
Paid(kind, equity) ==
  LET gross == (Burn * equity) \div InitialSupply IN
  CASE kind = "final" -> equity
    [] kind = "partial" -> gross - Fee(gross, 75)
    [] OTHER -> 0

Fill ==
  /\ lp.status = "pending" /\ Open
  /\ (BreakDeadline \/ clock < Deadline)
  /\ (BreakIdle \/ BothIdle)
  /\ lp.quoted = heads
  /\ LET priceBase == IF BreakPricing THEN nav[1] ELSE Equity
         minted == Minted(lp.kind, priceBase)
         burned == Burned(lp.kind)
         payout == Paid(lp.kind, priceBase)
         nextEquity == Equity + (IF lp.kind = "deposit" THEN Deposit ELSE 0) - payout
         nextSupply == supply[1] + minted - burned
         first == nextEquity \div 2
     IN
       /\ (lp.kind # "deposit" \/ minted > 0)
       /\ (lp.kind = "deposit" \/ payout > 0)
       /\ nav' = IF BreakJointWrite THEN <<first, nav[2]>> ELSE <<first, nextEquity - first>>
       /\ supply' = IF BreakJointWrite THEN <<nextSupply, supply[2]>> ELSE <<nextSupply, nextSupply>>
       /\ heads' = IF BreakJointWrite THEN <<heads[1] + 1, heads[2]>> ELSE <<heads[1] + 1, heads[2] + 1>>
       /\ lp' = [lp EXCEPT !.status = "filled", !.paid = payout, !.minted = minted,
                         !.burned = burned, !.basis = Equity, !.wasIdle = BothIdle,
                         !.fillTime = clock]
  /\ UNCHANGED <<players, slot, preferred, renewed, clock>>

Tick ==
  /\ clock < Deadline
  /\ clock' = clock + 1
  /\ UNCHANGED <<players, heads, slot, nav, supply, preferred, renewed, lp>>

Refund ==
  /\ lp.status = "pending" /\ clock = Deadline
  /\ (~BreakRefundIsolation \/ BothIdle)
  /\ lp' = [lp EXCEPT !.status = "refunded"]
  /\ UNCHANGED <<players, heads, slot, nav, supply, preferred, renewed, clock>>

Next ==
  \/ \E player \in Players: Hint(player) \/ Sign(player) \/ Retry(player)
                         \/ Abandon(player) \/ Admit(player)
  \/ \E lane \in Lanes: Settle(lane) \/ Renew(lane)
  \/ Queue \/ Quote \/ Fill \/ Tick \/ Refund

Spec ==
  /\ Init /\ [][Next]_vars
  /\ SF_vars(Hint(Healthy))
  /\ WF_vars(Sign(Healthy))
  /\ WF_vars(Retry(Healthy))
  /\ SF_vars(Admit(Healthy))
  /\ WF_vars(Settle(2))
  /\ WF_vars(Tick)
  /\ WF_vars(Refund)

TypeOK ==
  /\ players \in [Players -> [phase: {"idle", "hinted", "signed", "abandoned", "admitted", "settled"},
       lane: Lanes \cup {None}, revision: Nat, spent: Nat, pnl: (-Stake)..Stake]]
  /\ heads \in [Lanes -> Nat]
  /\ slot \in [Lanes -> Players \cup {None}]
  /\ nav \in [Lanes -> Nat]
  /\ supply \in [Lanes -> Nat]
  /\ preferred \in Lanes
  /\ renewed \in [Lanes -> BOOLEAN]
  /\ clock \in 0..Deadline
  /\ lp.status \in {"none", "pending", "filled", "refunded"}

AtomicAdmission ==
  /\ \A player \in Players:
       (players[player].phase = "admitted") = (\E lane \in Lanes: slot[lane] = player)
  /\ \A lane \in Lanes: ~Idle(lane) => players[slot[lane]].lane = lane

ExactSignedHead ==
  \A player \in Players: players[player].phase \in {"admitted", "settled"} =>
    players[player].revision = players[player].spent

JointSupply == supply[1] = supply[2] /\ supply[1] = InitialSupply + lp.minted - lp.burned
KnownEquityAtFill == lp.status = "filled" => lp.wasIdle
LiveDeadlineAtFill == lp.status = "filled" => lp.fillTime < Deadline

ExactLPPrice ==
  lp.status = "filled" =>
    /\ lp.minted = Minted(lp.kind, lp.basis)
    /\ lp.burned = Burned(lp.kind)
    /\ lp.paid = Paid(lp.kind, lp.basis)

RECURSIVE GameDelta(_)
GameDelta(remaining) ==
  IF remaining = {} THEN 0
  ELSE LET player == CHOOSE player \in remaining: TRUE IN
    players[player].pnl + GameDelta(remaining \ {player})

Conservation ==
  Equity = 2 * InitialNav + GameDelta(Players)
    + (IF lp.status = "filled" /\ lp.kind = "deposit" THEN Deposit ELSE 0) - lp.paid

FinalExitEmptiesBoth ==
  ~Open => BothIdle /\ nav = <<0, 0>> /\ lp.paid = lp.basis /\ lp.kind = "final"

HealthyPlayerCanAdmit == <> (players[Healthy].phase \in {"admitted", "settled"} \/ ~Open)
HealthyPeerCanSettle == (~Idle(2)) ~> Idle(2)
ExpiredOrderCanRefund == (lp.status = "pending" /\ clock = Deadline) ~> (lp.status = "refunded")
=============================================================================
