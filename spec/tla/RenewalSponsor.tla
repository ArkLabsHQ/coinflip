--------------------------- MODULE RenewalSponsor ---------------------------
EXTENDS Naturals, FiniteSets

\* Start: packages/server/src/pool/repository.ts claimRenewal.
\* Read/Advance/Expire/DeliverLate: packages/server/src/pool/renewal.ts sponsor discovery.
\* Reserve: packages/server/src/pool/adapter.ts synchronous wallet reservation.
\* Reject: packages/server/src/pool/repository.ts rejectUnpreparedRenewal.
\* Prepare/Confirm: packages/server/src/pool/renewal.ts renewal journal and finishRenewal.
CONSTANTS Attempts, Slots, Deadline, BreakDeadline, BreakLate, BreakStop,
          BreakPrepared, BreakIdentity
VARIABLES row, next, phase, age, reads, remaining, cleanup, running, hold, saved,
          released, forbidden, keeper
vars == <<row, next, phase, age, reads, remaining, cleanup, running, hold, saved,
          released, forbidden, keeper>>

Ids == 1..Attempts
Stages == {"idle", "claimed", "reading", "ready", "expired", "reserved", "prepared", "confirmed"}

Init ==
  /\ row = 0 /\ next = 1 /\ phase = "idle" /\ age = 0
  /\ reads = {} /\ remaining = [id \in Ids |-> 0] /\ cleanup = {}
  /\ running = TRUE /\ hold = {} /\ saved = {} /\ released = {}
  /\ forbidden = FALSE /\ keeper = FALSE

Start ==
  /\ running /\ phase = "idle" /\ next \in Ids
  /\ (next = 1 \/ keeper)
  /\ row' = next /\ next' = next + 1
  /\ phase' = "claimed" /\ age' = 0
  /\ UNCHANGED <<reads, remaining, cleanup, running, hold, saved, released, forbidden, keeper>>

Read ==
  /\ running /\ phase = "claimed" /\ Cardinality(reads) < Slots
  /\ reads' = reads \cup {row} /\ phase' = "reading"
  /\ UNCHANGED <<row, next, age, remaining, cleanup, running, hold, saved, released, forbidden, keeper>>

Advance ==
  /\ phase = "reading" /\ age < Deadline
  /\ age' = age + 1
  /\ UNCHANGED <<row, next, phase, reads, remaining, cleanup, running, hold, saved, released, forbidden, keeper>>

Expire ==
  \* The first read may never return. A healthy retry returns by its deadline.
  /\ phase = "reading" /\ row = 1 /\ age = Deadline /\ ~BreakDeadline
  /\ phase' = "expired" /\ remaining' = [remaining EXCEPT ![row] = 2]
  /\ UNCHANGED <<row, next, age, reads, cleanup, running, hold, saved, released, forbidden, keeper>>

Find ==
  /\ phase = "reading" /\ row # 1
  /\ reads' = reads \ {row} /\ phase' = "ready"
  /\ UNCHANGED <<row, next, age, remaining, cleanup, running, hold, saved, released, forbidden, keeper>>

DeliverLate(id) ==
  /\ id \in reads /\ (id # row \/ phase # "reading")
  /\ reads' = reads \ {id}
  /\ hold' = IF BreakLate THEN hold \cup {id} ELSE hold
  /\ forbidden' = (forbidden \/ BreakLate)
  /\ UNCHANGED <<row, next, phase, age, remaining, cleanup, running, saved, released, keeper>>

Reserve ==
  /\ phase = "ready" /\ (running \/ BreakStop)
  /\ hold' = {row} /\ phase' = "reserved"
  /\ forbidden' = (forbidden \/ ~running)
  /\ UNCHANGED <<row, next, age, reads, remaining, cleanup, running, saved, released, keeper>>

Prepare ==
  /\ running /\ phase = "reserved"
  /\ saved' = saved \cup {row} /\ phase' = "prepared"
  /\ UNCHANGED <<row, next, age, reads, remaining, cleanup, running, hold, released, forbidden, keeper>>

ReportFailure ==
  \* A prepared send may also report an error. It asks for the same conditional cleanup.
  /\ phase = "prepared" /\ row \notin cleanup
  /\ cleanup' = cleanup \cup {row} /\ remaining' = [remaining EXCEPT ![row] = 1]
  /\ UNCHANGED <<row, next, phase, age, reads, running, hold, saved, released, forbidden, keeper>>

Reject(id) ==
  /\ remaining[id] > 0
  /\ remaining' = [remaining EXCEPT ![id] = @ - 1]
  /\ IF row # 0 /\ (id = row \/ BreakIdentity) /\
         (phase = "expired" \/ (BreakIdentity /\ phase = "claimed") \/ (BreakPrepared /\ phase = "prepared"))
     THEN /\ phase' = "idle" /\ row' = 0 /\ hold' = hold \ {row}
          /\ released' = released \cup {<<row, id>>}
     ELSE UNCHANGED <<phase, row, hold, released>>
  /\ UNCHANGED <<next, age, reads, cleanup, running, saved, forbidden, keeper>>

KeeperTurn ==
  /\ running /\ ~keeper /\ phase = "idle" /\ <<1, 1>> \in released
  /\ keeper' = TRUE /\ UNCHANGED <<row, next, phase, age, reads, remaining, cleanup, running, hold, saved, released, forbidden>>

Confirm ==
  /\ running /\ phase = "prepared"
  /\ phase' = "confirmed" /\ hold' = {}
  /\ UNCHANGED <<row, next, age, reads, remaining, cleanup, running, saved, released, forbidden, keeper>>

Stop ==
  /\ running /\ running' = FALSE
  /\ UNCHANGED <<row, next, phase, age, reads, remaining, cleanup, hold, saved, released, forbidden, keeper>>

Next == Start \/ Read \/ Advance \/ Expire \/ Find \/ Reserve \/ Prepare \/
        ReportFailure \/ KeeperTurn \/ Confirm \/ Stop \/
        (\E id \in Ids : DeliverLate(id) \/ Reject(id))

Spec ==
  /\ Init /\ [][Next]_vars
  /\ WF_vars(Start) /\ WF_vars(Read) /\ WF_vars(Advance) /\ WF_vars(Expire)
  /\ WF_vars(Find) /\ WF_vars(Reserve) /\ WF_vars(Prepare) /\ WF_vars(KeeperTurn)
  /\ \A id \in Ids : WF_vars(Reject(id))

TypeOK ==
  /\ row \in 0..Attempts /\ next \in 1..(Attempts + 1) /\ phase \in Stages /\ age \in 0..Deadline
  /\ reads \subseteq Ids /\ Cardinality(reads) <= Slots /\ remaining \in [Ids -> 0..2]
  /\ cleanup \subseteq Ids /\ hold \subseteq Ids /\ saved \subseteq Ids /\ released \subseteq (Ids \X Ids)
  /\ running \in BOOLEAN /\ forbidden \in BOOLEAN /\ keeper \in BOOLEAN

ReservationFenced ==
  /\ ~forbidden /\ hold \subseteq {row}
  /\ (hold # {} => phase \in {"reserved", "prepared"})

OnlyUnpreparedReleased == \A event \in released : event[1] \notin saved
OnlyMatchingClaimReleased == \A event \in released : event[1] = event[2]
KeeperCanSettle == ([]running) => <>keeper
RetryCanPrepare == ([]running) => <>(2 \in saved)
=============================================================================
