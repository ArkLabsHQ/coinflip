--------------------------- MODULE DirectAdmission --------------------------
EXTENDS Naturals, FiniteSets
(*
  Prepare / Sign / Abandon -> direct-wager.ts stageDirectWager
  Claim -> direct-relay.ts relayDirectWager; beacon/service.ts directAdmission
  Admit -> direct-relay.ts submitTx; beacon_arcade_direct.ark direct
  ReleaseLease -> beacon/service.ts directAdmission
  Observe -> directAdmission.ts confirmDirectAdmission
  Settle -> beacon-vault.ts buildBeaconSettlement

  One idle vault head per generation. Each player has one logical wager and
  independent wallet inputs. The operator commits a fully signed spend, and
  the keeper can settle it without input from any player. A submitted request
  may remain outstanding after its relay lease expires. Wallet signing and
  authoritative confirmation are separate. A player may disappear before
  signing, or after submission when no more player signatures are needed.

  This model abstracts signature math, stake arithmetic, covenant scripts,
  drand compatibility and index replication. Under finite competition, assume
  a continuing eligible player's own valid submissions have a responsive
  operator, the keeper receives valid proofs and the index eventually replies.
  Lease expiry abstracts forward wall-clock progress across a hung relay.
*)
CONSTANTS Players, Healthy, BreakSignatures, BreakExclusive, BreakAtomic, BreakRecovery, BreakLease
VARIABLES clients, commits, head, funded, lease
vars == <<clients, commits, head, funded, lease>>

Heads == 1..Cardinality(Players)
NoLease == [player |-> 0, at |-> 0]
InitialClient == [phase |-> "idle", at |-> 0, proof |-> "missing"]
Phases == {"idle", "draft", "ready", "abandoned", "inflight", "unknown", "ack", "lost", "confirmed"}

Init ==
  /\ clients = [p \in Players |-> InitialClient]
  /\ commits = [h \in Heads |-> {}]
  /\ head = 1
  /\ funded = FALSE
  /\ lease = NoLease

Prepare(p) ==
  /\ head \in Heads /\ ~funded
  /\ \/ clients[p].phase = "idle"
     \/ /\ clients[p].phase \in {"draft", "ready", "inflight", "unknown"}
        /\ clients[p].at < head
     \/ BreakRecovery /\ clients[p].phase = "lost" /\ clients[p].at < head
  /\ clients' = [clients EXCEPT ![p] = [phase |-> "draft", at |-> head, proof |-> "missing"]]
  /\ UNCHANGED <<commits, head, funded, lease>>

Sign(p) ==
  /\ clients[p].phase = "draft"
  /\ \E proof \in (IF p = Healthy THEN {"valid"} ELSE {"valid", "invalid"}):
       clients' = [clients EXCEPT ![p].phase = "ready", ![p].proof = proof]
  /\ UNCHANGED <<commits, head, funded, lease>>

Abandon(p) ==
  /\ p # Healthy /\ clients[p].phase \in {"draft", "ready"}
  /\ clients' = [clients EXCEPT ![p].phase = "abandoned"]
  /\ UNCHANGED <<commits, head, funded, lease>>

Claim(p) ==
  /\ clients[p].phase = "ready" /\ clients[p].at = head /\ ~funded
  /\ lease.at # head
  /\ (BreakSignatures \/ clients[p].proof = "valid")
  /\ clients' = [clients EXCEPT ![p].phase = "inflight"]
  /\ lease' = [player |-> p, at |-> head]
  /\ funded' = BreakAtomic
  /\ UNCHANGED <<commits, head>>

ReleaseLease ==
  /\ ~BreakLease /\ lease # NoLease
  /\ lease' = NoLease
  /\ UNCHANGED <<clients, commits, head, funded>>

LoseRequest(p) ==
  /\ p # Healthy /\ clients[p].phase = "inflight"
  /\ clients' = [clients EXCEPT ![p].phase = "unknown"]
  /\ UNCHANGED <<commits, head, funded, lease>>

Admit(p) ==
  LET source == clients[p].at IN
  /\ clients[p].phase = "inflight"
  /\ (BreakExclusive \/ (source = head /\ ~funded))
  /\ \E reply \in {"ack", "lost"}: clients' = [clients EXCEPT ![p].phase = reply]
  /\ commits' = [commits EXCEPT ![source] = @ \cup {p}]
  /\ funded' = TRUE
  /\ UNCHANGED <<head, lease>>

Settle ==
  /\ funded /\ \E p \in commits[head]: TRUE
  /\ head' = head + 1
  /\ funded' = FALSE
  /\ UNCHANGED <<clients, commits, lease>>

Observe(p) ==
  /\ clients[p].phase \in {"ack", "lost"} /\ p \in commits[clients[p].at]
  /\ clients' = [clients EXCEPT ![p].phase = "confirmed"]
  /\ UNCHANGED <<commits, head, funded, lease>>

Next ==
  \/ \E p \in Players: Prepare(p) \/ Sign(p) \/ Abandon(p) \/ Claim(p)
                       \/ LoseRequest(p) \/ Admit(p) \/ Observe(p)
  \/ ReleaseLease
  \/ Settle

Spec ==
  /\ Init /\ [][Next]_vars
  /\ SF_vars(Prepare(Healthy))
  /\ WF_vars(Sign(Healthy))
  /\ SF_vars(Claim(Healthy))
  /\ SF_vars(Admit(Healthy))
  /\ WF_vars(ReleaseLease)
  /\ WF_vars(Settle)
  /\ WF_vars(Observe(Healthy))

TypeOK ==
  /\ clients \in [Players -> [phase: Phases, at: Heads \cup {0}, proof: {"missing", "invalid", "valid"}]]
  /\ commits \in [Heads -> SUBSET Players]
  /\ head \in 1..(Cardinality(Players) + 1)
  /\ funded \in BOOLEAN
  /\ lease \in [player: Players \cup {0}, at: Heads \cup {0}]

OnlyCompleteSignatures ==
  \A p \in Players:
    ((lease.player = p /\ lease.at = head) \/ \E h \in Heads: p \in commits[h]) =>
      clients[p].proof = "valid"

AbandonedIsUnreserved ==
  \A p \in Players:
    clients[p].phase = "abandoned" =>
      ((lease.player # p \/ lease.at # head) /\ \A h \in Heads: p \notin commits[h])

OneAdmissionPerHead == \A h \in Heads: Cardinality(commits[h]) <= 1

AtomicFundingAndAdmission ==
  funded = (IF head \in Heads THEN commits[head] # {} ELSE FALSE)

OneChargePerWager == \A p \in Players: Cardinality({h \in Heads: p \in commits[h]}) <= 1

HealthyPlayerProgress == <> (clients[Healthy].phase = "confirmed")
AdmittedWagersSettle == funded ~> ~funded
=============================================================================
