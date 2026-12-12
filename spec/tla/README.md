# Arcade vault renewal

`PoolRenewal.tla` bounds two maintenance workers competing with a capital or game transaction for one canonical head. Its durable claim survives a lost registration response and a process restart. A fresh proof cannot replace a saved uncertain proof. Sponsor reservation and saved intent must precede the external send. The model abstracts Arkd, cryptography and the durable MuSig implementation; it makes no claim that a lost signing session can always complete.

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Claimed: unique head CAS
  Claimed --> Held: reserve sponsor
  Held --> Prepared: save exact intent
  Prepared --> Registered: submit saved intent
  Prepared --> Recovery: crash or unknown result
  Registered --> Recovery: crash or unknown result
  Recovery --> Registered: resume same durable session
  Recovery --> Confirmed: exact indexed batch proof
  Registered --> Confirmed: exact indexed batch proof
  Claimed --> Idle: no saved intent and CAS fence
  Confirmed --> Idle: release holds
```

The exhaustive run reaches 70 distinct states at depth 12; every action is reachable. Four individual guard mutations violate their named invariant. The four-worker simulation checked 141,766 states over 20,000 traces, depth 100, seed 9251. The focused sweep used a task-local copy of these five configurations to avoid rerunning unrelated models. Logs are `outputs/coinflip/pool-renewal-model-*` outside the checkout.

| Action | Owning source |
| --- | --- |
| Claim / Save / reject unsigned | `pool/repository.ts`: `claimRenewal`, `saveRenewalJournal`, `rejectUnpreparedRenewal` |
| Hold / Send / Recover / Confirm | `pool/renewal.ts`: `PoolRenewalSupervisor` |
| Normal claim | `pool/repository.ts`: `claimOperation` |

```text
node <tla-model>/scripts/tla.mjs check spec/tla/PoolRenewal --coverage
node <tla-model>/scripts/tla.mjs sim spec/tla/PoolRenewal --cfg PoolRenewal_Sim.cfg --num 20000 --depth 100 --seed 9251
```
