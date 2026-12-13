----------------------------- MODULE FinalizationCleanup -----------------------------
EXTENDS Naturals, FiniteSets

\* StartInspection: KeeperFinalizer.recover, RecoverySweep.scan, and KeeperFinalizer.visit.
\* FinishInspection: KeeperFinalizer.reconcile, indexedPoolSpendProgress,
\* confirmedPoolReplacement, and SQLiteFinalizations.remove.
\* BeginPost: KeeperFinalizer.reconcile version/checkpoint checks and queue.writing.
\* Indexed: an outside finalizer or a previously sent POST reaches the index.
CONSTANTS NormalSlots, InspectionSlots, BreakOldGuard, BreakScheduling,
          BreakIndexRead, BreakOverlap, BreakEvidence, BreakInspectOnly

VARIABLES writing, indexed, journal, inspecting, unsafeOverlap, cleanupSent
vars == <<writing, indexed, journal, inspecting, unsafeOverlap, cleanupSent>>
Busy == 1..NormalSlots
Independent == NormalSlots + 1
Rows == Busy \cup {Independent}

\* Every normal slot is already held in preflight after restart. A POST may
\* start, but the normal slot stays occupied even after indexed reconciliation.
Init ==
  /\ writing = {}
  /\ indexed = {Independent}
  /\ journal = Rows
  /\ inspecting = {}
  /\ unsafeOverlap = FALSE
  /\ cleanupSent = FALSE

BeginPost(row) ==
  /\ row \in Busy \ writing
  /\ writing' = writing \cup {row}
  /\ UNCHANGED <<indexed, journal, inspecting, unsafeOverlap, cleanupSent>>

Indexed(row) ==
  /\ row \in writing \ indexed
  /\ indexed' = indexed \cup {row}
  /\ UNCHANGED <<writing, journal, inspecting, unsafeOverlap, cleanupSent>>

StartInspection(row) ==
  /\ ~BreakOldGuard \/ writing # {}
  /\ row \in journal \ inspecting
  /\ row \notin Busy \/ row \in writing \/ BreakOverlap
  /\ Cardinality(inspecting) < InspectionSlots
  /\ inspecting' = inspecting \cup {row}
  /\ unsafeOverlap' = (unsafeOverlap \/ row \in Busy \ writing)
  /\ UNCHANGED <<writing, indexed, journal, cleanupSent>>

FinishInspection(row) ==
  /\ row \in inspecting
  /\ ~BreakIndexRead
  /\ inspecting' = inspecting \ {row}
  /\ journal' = IF row \in indexed \/ BreakEvidence THEN journal \ {row} ELSE journal
  /\ cleanupSent' = (cleanupSent \/ (BreakInspectOnly /\ row \notin indexed))
  /\ UNCHANGED <<writing, indexed, unsafeOverlap>>

Next ==
  \E row \in Rows : BeginPost(row) \/ Indexed(row) \/ StartInspection(row) \/ FinishInspection(row)

Spec ==
  /\ Init /\ [][Next]_vars
  \* Periodic bounded sweeps give each eligible row a turn when capacity recurs.
  /\ BreakScheduling \/ (\A row \in Rows : SF_vars(StartInspection(row)))
  \* Occupied inspection slots eventually complete while the index responds.
  /\ \A row \in Rows : WF_vars(FinishInspection(row))

TypeOK ==
  /\ writing \subseteq Busy
  /\ indexed \subseteq Rows
  /\ journal \subseteq Rows
  /\ inspecting \subseteq journal
  /\ Cardinality(inspecting) <= InspectionSlots
  /\ unsafeOverlap \in BOOLEAN
  /\ cleanupSent \in BOOLEAN

PreflightHasExclusiveAccess == ~unsafeOverlap
CleanupCannotSend == ~cleanupSent
OnlyIndexedRowsRemoved == Rows \ journal \subseteq indexed
IndexedRowEventuallyClears == <>(Independent \notin journal)
================================================================================
