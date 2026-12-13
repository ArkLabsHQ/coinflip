------------------------- MODULE SourceDiscovery --------------------------
EXTENDS Naturals, FiniteSets

(*
  orderPages (beacon-vault.ts) and discoverLiquidityOrders (liquidity-input.ts)
    -> createOrderSourceReader (pool-transactions.ts).
  BeginScan: nextRecoveryWindow. ReadCleanPage: the initial page request.
  ReadSplitPage: singleton lookup when both halves refuse. DropRead: a
  transient failure also prevents discovery through fallback.
  Each queue scans one stable, full page. Its target can be any readable
  position. In the split case, each half contains one permanently unavailable
  source. Internal bisection and per-request timing are abstracted away.
  A completed lookup returns only its readable sources. Cursor entries must
  remain cached between scans. No spend is modeled.
*)

CONSTANTS Queues, SharedKey, Windows, Width, MaxDrops,
          BreakFallback, BreakRotation, BreakIsolation,
          BreakVerification, BreakBudget, PermanentOutage
VARIABLES cursor, pending, found, mode, target, drops, invalidSeen

vars == <<cursor, pending, found, mode, target, drops, invalidSeen>>
Positions == 1..(Windows * Width)
Phases == 1..Windows
Blocked == {1, (Windows * Width) \div 2 + 1}
Readable == IF mode = "split" THEN Positions \ Blocked ELSE Positions

Window(phase) == ((phase - 1) * Width + 1)..(phase * Width)
ProbePositions(phase) ==
  IF BreakFallback THEN {}
  ELSE IF BreakBudget THEN Positions ELSE Window(phase)
CursorKey(q) == IF BreakIsolation THEN SharedKey ELSE q

Init ==
  /\ mode \in {"clean", "split"}
  /\ target \in Readable
  /\ cursor = [q \in Queues |-> 1]
  /\ pending = [q \in Queues |-> 0]
  /\ found = {}
  /\ drops = 0
  /\ invalidSeen = FALSE

\* Reserve once per scan, before any response from the index. The same phase
\* applies to all pages in a scan. Other queues may start or complete meanwhile.
BeginScan(q) ==
  /\ pending[q] = 0
  /\ LET key == CursorKey(q)
     IN /\ pending' = [pending EXCEPT ![q] = cursor[key]]
        /\ cursor' = [cursor EXCEPT ![key] = IF BreakRotation THEN @ ELSE (@ % Windows) + 1]
  /\ UNCHANGED <<found, mode, target, drops, invalidSeen>>

ReadCleanPage(q) ==
  /\ pending[q] # 0
  /\ mode = "clean"
  /\ found' = found \cup {q}
  /\ pending' = [pending EXCEPT ![q] = 0]
  /\ UNCHANGED <<cursor, mode, target, drops, invalidSeen>>

\* When both halves reject, look up individual sources in the reserved window.
\* Each singleton can supply only its own independently decoded transaction.
ReadSplitPage(q) ==
  /\ pending[q] # 0
  /\ mode = "split"
  /\ LET attempted == ProbePositions(pending[q])
         accepted == IF BreakVerification THEN attempted ELSE attempted \cap Readable
     IN /\ found' = IF target \in accepted THEN found \cup {q} ELSE found
        /\ invalidSeen' = (invalidSeen \/ ~(accepted \subseteq Readable))
  /\ pending' = [pending EXCEPT ![q] = 0]
  /\ UNCHANGED <<cursor, mode, target, drops>>

DropRead(q) ==
  /\ pending[q] # 0
  /\ drops < MaxDrops \/ PermanentOutage
  /\ drops' = IF drops < MaxDrops THEN drops + 1 ELSE drops
  /\ pending' = [pending EXCEPT ![q] = 0]
  /\ UNCHANGED <<cursor, found, mode, target, invalidSeen>>

FinishScan(q) == ReadCleanPage(q) \/ ReadSplitPage(q) \/ DropRead(q)
Next == \E q \in Queues : BeginScan(q) \/ FinishScan(q)
Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ \A q \in Queues : WF_vars(BeginScan(q))
  /\ \A q \in Queues : WF_vars(FinishScan(q))

TypeOK ==
  /\ mode \in {"clean", "split"} /\ target \in Readable
  /\ cursor \in [Queues -> Phases] /\ pending \in [Queues -> Phases \cup {0}]
  /\ found \subseteq Queues /\ drops \in 0..MaxDrops /\ invalidSeen \in BOOLEAN

OnlyReadable == ~invalidSeen
ProbeBudget ==
  \A q \in Queues : pending[q] # 0 =>
    Cardinality(ProbePositions(pending[q])) <= Width
EveryQueueFindsTarget == <>(found = Queues)
=============================================================================
