------------------------- MODULE RenewalStart -------------------------
EXTENDS Naturals
CONSTANTS Attempts, BreakReady, BreakKeep, BreakMatch, BreakStart,
          BreakAck, BreakAdopt, BreakExpiry, BreakDuplicate, BreakPassive
VARIABLES stream, owner, sent, ack, start, saved, joined, expired, wrong
vars == <<stream, owner, sent, ack, start, saved, joined, expired, wrong>>
Init ==
  /\ stream = "opening" /\ owner = 1 /\ sent = 0 /\ start = "future"
  /\ ack = FALSE /\ saved = "absent" /\ joined = FALSE /\ expired = FALSE /\ wrong = "none"
Ready ==
  /\ stream = "opening" /\ stream' = "ready"
  /\ UNCHANGED <<owner, sent, ack, start, saved, joined, expired, wrong>>
Register ==
  /\ sent = 0 /\ (stream = "ready" \/ BreakReady)
  /\ sent' = 1
  /\ UNCHANGED <<stream, owner, ack, start, saved, joined, expired, wrong>>
Reply ==
  /\ sent > 0 /\ ~ack /\ ~BreakAck /\ ack' = TRUE
  /\ saved' = IF BreakPassive /\ stream = "parked" THEN "late" ELSE saved
  /\ UNCHANGED <<stream, owner, sent, start, joined, expired, wrong>>
Publish ==
  /\ sent > 0 /\ start = "future" /\ ~BreakStart
  /\ start' = IF stream \in {"ready", "parked"} THEN "held" ELSE "lost"
  /\ UNCHANGED <<stream, owner, sent, ack, saved, joined, expired, wrong>>
Cancel ==
  /\ sent > 0 /\ stream = "ready" /\ ~joined /\ owner < Attempts
  /\ stream' = IF BreakKeep THEN "closed" ELSE "parked"
  /\ UNCHANGED <<owner, sent, ack, start, saved, joined, expired, wrong>>
Adopt ==
  /\ stream = "parked" /\ ack /\ ~expired /\ ~BreakAdopt
  /\ owner' = owner + 1 /\ stream' = "ready"
  /\ sent' = IF BreakDuplicate THEN sent + 1 ELSE sent
  /\ UNCHANGED <<ack, start, saved, joined, expired, wrong>>
Foreign ==
  /\ stream = "parked" /\ wrong = "none"
  /\ wrong' = IF BreakMatch THEN "accepted" ELSE "rejected"
  /\ UNCHANGED <<stream, owner, sent, ack, start, saved, joined, expired>>
Persist ==
  /\ stream = "ready" /\ ack /\ saved = "absent" /\ saved' = "durable"
  /\ UNCHANGED <<stream, owner, sent, ack, start, joined, expired, wrong>>
Join ==
  /\ stream = "ready" /\ start = "held" /\ saved = "durable" /\ ~joined
  /\ joined' = TRUE /\ stream' = "closed"
  /\ UNCHANGED <<owner, sent, ack, start, saved, expired, wrong>>
Expire ==
  /\ stream = "parked" /\ ~expired /\ expired' = TRUE
  /\ stream' = IF BreakExpiry THEN "parked" ELSE "closed"
  /\ UNCHANGED <<owner, sent, ack, start, saved, joined, wrong>>
Next == Ready \/ Register \/ Reply \/ Publish \/ Cancel \/ Adopt \/ Foreign \/ Persist \/ Join \/ Expire
Spec == Init /\ [][Next]_vars /\ WF_vars(Ready) /\ WF_vars(Register) /\ WF_vars(Reply)
        /\ WF_vars(Publish) /\ WF_vars(Adopt) /\ WF_vars(Persist) /\ WF_vars(Join)
TypeOK ==
  /\ stream \in {"opening","ready","parked","closed"} /\ owner \in 1..Attempts
  /\ sent \in 0..Attempts /\ start \in {"future","held","lost"}
  /\ saved \in {"absent","late","durable"} /\ {ack, joined, expired} \subseteq BOOLEAN /\ wrong \in {"none", "accepted", "rejected"}
Subscribed == sent > 0 => stream # "opening"
Once == sent <= 1
Exact == wrong # "accepted"
Passive == saved # "late"
Bounded == expired => stream = "closed"
JoinRequiresEvidence == joined => ack /\ saved = "durable" /\ start = "held"
CanJoin == <>(joined \/ expired)
=======================================================================
