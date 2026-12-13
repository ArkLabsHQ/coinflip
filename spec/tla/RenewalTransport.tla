------------------------- MODULE RenewalTransport -------------------------
EXTENDS Naturals
\* One pool or wallet renewal. No service fairness for RegisterIntent, any
\* event read or stream cleanup. Durable writes and local timers must run.
CONSTANTS Events, BreakMarker, BreakBeforeSend, BreakRegister, BreakRead,
          BreakClose, BreakHold, BreakLate, BreakRetry, BreakTimer, BreakMatch
VARIABLES cached, recovered, phase, timed, marked, sends, held, left, late, unsafe
vars == <<phase, timed, marked, sends, held, left, late, unsafe, cached, recovered>>
Init ==
  /\ phase = "prepare" /\ timed = FALSE /\ cached = FALSE /\ recovered = FALSE /\ marked = FALSE
  /\ sends = 0 /\ held = TRUE /\ left = Events /\ late = FALSE /\ unsafe = FALSE

Prepare ==
  /\ phase = "prepare" /\ ~timed /\ phase' = "write"
  /\ UNCHANGED <<cached, recovered, timed, marked, sends, held, left, late, unsafe>>
Flush ==
  /\ phase = "write" /\ phase' = "ready" /\ marked' = ~BreakMarker
  /\ UNCHANGED <<cached, recovered, timed, sends, held, left, late, unsafe>>
Send ==
  /\ phase = "ready" /\ (~timed \/ BreakBeforeSend)
  /\ phase' = "sending" /\ sends' = 1 /\ unsafe' = timed
  /\ UNCHANGED <<cached, recovered, timed, marked, held, left, late>>
Reply ==
  /\ phase = "sending" /\ ~timed /\ phase' = "reading"
  /\ UNCHANGED <<cached, recovered, timed, marked, sends, held, left, late, unsafe>>
Read ==
  /\ phase = "reading" /\ ~timed /\ left > 0
  /\ phase' = (IF left = 1 THEN "closing" ELSE "reading") /\ left' = left - 1
  /\ UNCHANGED <<cached, recovered, timed, marked, sends, held, late, unsafe>>
Expire ==
  /\ ~timed /\ phase # "review" /\ timed' = TRUE
  /\ UNCHANGED <<cached, recovered, phase, marked, sends, held, left, late, unsafe>>
Abort ==
  /\ timed /\ phase \in {"prepare", "ready", "sending", "reading"}
  /\ ~(BreakRegister /\ phase = "sending") /\ ~(BreakRead /\ phase = "reading")
  /\ phase' = "closing" /\ late' = (phase = "sending")
  /\ held' = (marked /\ ~BreakHold)
  /\ UNCHANGED <<cached, recovered, timed, marked, sends, left, unsafe>>
Close ==
  /\ phase = "closing" /\ ~BreakClose /\ phase' = "review"
  /\ UNCHANGED <<cached, recovered, timed, marked, sends, held, left, late, unsafe>>
ObserveLate ==
  /\ late /\ late' = FALSE /\ unsafe' = (unsafe \/ BreakLate)
  /\ cached' = TRUE
  /\ UNCHANGED <<recovered, phase, timed, marked, sends, held, left>>
Retry ==
  /\ phase = "review" /\ sends = 1 /\ ~recovered
  /\ sends' = IF BreakRetry THEN 2 ELSE sends
  /\ \E exact \in BOOLEAN :
       /\ recovered' = (cached /\ (exact \/ BreakMatch))
       /\ unsafe' = (unsafe \/ (recovered' /\ ~exact))
  /\ UNCHANGED <<phase, timed, marked, held, left, late, cached>>

Next == Prepare \/ Flush \/ Send \/ Reply \/ Read \/ Expire \/ Abort \/ Close \/ ObserveLate \/ Retry
Spec == Init /\ [][Next]_vars /\ (BreakTimer \/ WF_vars(Expire))
        /\ WF_vars(Flush) /\ WF_vars(Abort) /\ WF_vars(Close)
TypeOK ==
  /\ phase \in {"prepare","write","ready","sending","reading","closing","review"}
  /\ {timed, marked, held, late, unsafe, cached, recovered} \subseteq BOOLEAN
  /\ sends \in 0..2 /\ left \in 0..Events
JournalFirst == sends > 0 => marked
NoStaleRegistration == ~unsafe
KeepClaim == marked => held
AtMostOnce == sends <= 1
CanReconcile == <>(phase = "review")
=============================================================================
