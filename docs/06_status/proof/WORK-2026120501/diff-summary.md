# Diff summary: WORK-2026120501

| File | Change |
|---|---|
| `apps/api/src/stable-population-observation.ts` | New `observeStablePopulation`: count, read, count; re-observe (4 attempts, 5s/10s/15s backoff) only on a count change or the reader's own paging-drift error; throws `PersistentPopulationDriftError` if drift never settles. Never inspects the reader result. |
| `apps/api/src/t1-proof-work-2026110307-keyset-paging-live.test.ts` | The three population reads use the helper. Timeout 300s → 900s to fit retries. Adds 10 credential-free helper tests (drift tolerated; truncation, duplication, timeouts and persistent drift still fail). |
| `apps/api/src/t1-proof-utv2-1907-capper-attribution.test.ts` | WORK-2026101401: the full validated read and both slices are observed together; all assertions run on the stable window. |
| `apps/api/src/t1-proof-work-2026110705-provider-offer-reader-live.test.ts` | Scope addition: cleanup delete and leftover count bounded to the fixture's one-day `snapshot_at` window (1 partition instead of 365). |
| `apps/ingestor/src/t1-proof-utv2-1282-bounded-dedup.test.ts` | Scope addition: the event is chosen from rows at or before now, not from future-dated fixtures. |
| `.ops/work/WORK-2026120501.md` | Work order, including the 2026-12-07 scope addition. |
| lane manifest / sync / proof | Lane bookkeeping from `ops:lane-start`; proof bundle (verification.md, evidence.json, this file). |

No production code, workflow, gate or deploy control changed.

## SHA Binding

Merge SHA: 661bfbef13471ed488ffc00137d383ed70d3b427
PR: pending
