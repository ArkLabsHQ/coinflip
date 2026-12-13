---------------------------- MODULE SignerWarning ----------------------------
EXTENDS Naturals
\* An exported record is classified after strict parsing. Repeated attempts
\* reuse the transaction ID. An in-window observation never attests a peer.
CONSTANTS Limit, BreakSource, BreakTx, BreakOpcode, BreakTime, BreakMany,
          BreakTrust, BreakSchedule
VARIABLES read, seen, exact, done, candidate, trusted
vars == <<read, seen, exact, done, candidate, trusted>>
Kinds == {"match","otherLog","otherTx","otherCheck","otherAttempt"}
Accept(k) ==
  \/ k = "match"
  \/ (k = "otherLog" /\ BreakSource)
  \/ (k = "otherTx" /\ BreakTx)
  \/ (k = "otherCheck" /\ BreakOpcode)
  \/ (k = "otherAttempt" /\ BreakTime)
Init ==
  /\ read = 0 /\ seen = 0 /\ exact = 0 /\ done = FALSE
  /\ candidate = FALSE /\ trusted = FALSE
Observe(k) ==
  /\ ~done /\ read < Limit
  /\ read' = read + 1
  /\ seen' = IF Accept(k) THEN seen + 1 ELSE seen
  /\ exact' = IF k = "match" THEN exact + 1 ELSE exact
  /\ UNCHANGED <<done, candidate, trusted>>
Finish ==
  /\ ~done /\ done' = TRUE
  /\ candidate' = (seen = 1 \/ (seen > 1 /\ BreakMany))
  /\ trusted' = (BreakTrust /\ seen = 1)
  /\ UNCHANGED <<read, seen, exact>>
Next == Finish \/ (\E k \in Kinds : Observe(k))
Spec == Init /\ [][Next]_vars /\ (BreakSchedule \/ WF_vars(Finish))
TypeOK == /\ read \in 0..Limit /\ seen \in 0..read /\ exact \in 0..read
          /\ done \in BOOLEAN /\ candidate \in BOOLEAN /\ trusted \in BOOLEAN
ExactWarning == candidate => (done /\ exact = 1)
DiagnosticOnly == ~trusted
Terminates == <>(done /\ (candidate = (exact = 1)))
=============================================================================
