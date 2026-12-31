# Warehouse Archive Contract

**Status:** Active — implemented under WORK-2026092101
**Tier:** T2
**Supersedes:** nothing. Extends `docs/02_architecture/HISTORICAL_MARKET_DATA_WAREHOUSE.md`
(UTV2-1237), which was and remains the architecture recommendation; this document is the
contract for the implementation that now exists.

This contract governs how operational history leaves the hot Postgres database and becomes
a durable, queryable archive. It governs archiving and verification. **It does not authorize
a deletion of anything, ever.** What a removal requires is stated in §6 and §10. The one workflow that
can remove prices, `warehouse-price-removal.yml`, does nothing until the owner sets it up (§10).

---

## 1. What is hot and what is archived

| Class | Home | Why |
|---|---|---|
| sports, leagues, canonical teams and players, current rosters | Supabase | resolved on every submission |
| active and current events, current offers | Supabase | the pick surface reads them live |
| bounded recent odds history | Supabase | the hot window an operator can still act on |
| picks, lifecycle, settlement truth, delivery/outbox truth, audit/business truth | Supabase | operational and legal truth; never archived out |
| current feature summaries the runtime reads | Supabase | runtime dependency |
| old provider offer history, raw provider payloads, odds/line snapshots | object storage | volume, no operational read |
| historical player stats, team stats, game-level statistical history | object storage | research and training input |
| closing-line datasets, historical results for research | object storage | research input |
| telemetry beyond operational retention | object storage | volume |
| canonical modeling datasets, feature datasets, training datasets, model artifacts | object storage | reproducibility, not operations |

Picks, settlement, delivery and audit rows are **not archivable under this contract**. They are
operational truth, they are small, and moving them would put the evidence for a member-facing
claim behind an object store.

## 2. Object layout

Implemented in `scripts/warehouse/object-layout.ts`, `LAYOUT_VERSION = 1`.

```
raw/{provider}/{sport}/{season}/{date}/part-NNNN.parquet
canonical/markets/{sport}/{season}/{date}/part-NNNN.parquet
canonical/player_stats/{sport}/{season}/{date}/part-NNNN.parquet
canonical/team_stats/{sport}/{season}/{date}/part-NNNN.parquet
canonical/results/{sport}/{season}/{date}/part-NNNN.parquet
canonical/closing_lines/{sport}/{season}/{date}/part-NNNN.parquet
features/{feature_version}/{sport}/part-NNNN.parquet
training/{dataset_version}/part-NNNN.parquet
models/{model_version}/...
manifests/{domain}/{date}/{manifest_id}.json
```

Every segment is validated against `^[a-z0-9][a-z0-9_-]*$`, seasons against `^\d{4}(-\d{2})?$`,
and dates against the real calendar. A key is therefore incapable of carrying `..`, an absolute
path or a traversal. `parseDataObjectKey` is the exact inverse of `dataObjectKey`, which is what
lets a reader recover a partition's identity from the key alone.

**Sport partitioning is opt-in per source, and off by default.** A sport-partitioned policy must
enumerate its sports; any row whose sport is not on that list would then be archived by nothing
at all. That hole widens the moment a league is added. The default policy writes one object per
day per source and leaves sport as a column DuckDB filters on.

## 3. File format

Parquet, `COMPRESSION zstd`, `ROW_GROUP_SIZE 122880`. Enforced by `buildCopySql` and asserted
against `parquet_metadata` in `export-partition.test.ts`.

The manifest records `data_schema_version`, a SHA-256 over the ordered `name:type` column list.
Two objects under the same prefix with different schema versions are not two copies of one
partition, and a reader joining across them would be silently wrong. The read path passes
`union_by_name = true` so a column added later does not drop older partitions.

## 4. Bounded export

`scripts/warehouse/export-partition.ts`:

- one **half-open** window `[start, end)` per export, never `<=`;
- a deterministic `ORDER BY` is **required** — an export with no ordering cannot be sample-verified
  positionally, so it is refused rather than exported unverifiably;
- the source is counted **before** the copy and the result counted **from the written file**
  afterwards; comparing the writer's claim against itself would prove nothing;
- `MAX_WINDOW_ROWS = 20_000_000`. A window above the bound is refused **before anything is
  written**, so a mis-specified window cannot start an unbounded read of a production table;
- relation and column names are matched against strict patterns and quoted; nothing is
  interpolated unvalidated;
- the source database is attached `READ_ONLY`.

## 5. Archive manifest

`schema_version: 1`, written by `scripts/warehouse/manifest.ts`. Required content:

| Field | Meaning |
|---|---|
| `source.relation`, `source.partition` | what was exported |
| `source.window` | `{column, start, end}`, half-open |
| `source.domain`, `source.sport` | warehouse domain and sport, where applicable |
| `source.row_count` | rows the source held |
| `export.exported_row_count` | rows counted in the written file |
| `object.byte_size` | exported size |
| `object.checksum_sha256` | SHA-256 of the exported bytes |
| `export.exporter_repo_sha` | the repo SHA that produced it |
| `export.data_schema_version`, `export.columns` | schema fingerprint and column list |
| `export.exported_at` | export timestamp |
| `verification.verified_at` | verification timestamp |
| `verification.sample_readback_rows` / `_match` | bounded sample read-back result |

`manifest_id` is `sha256(data_key)` truncated — **a pure function of the target**. That is what
makes a re-run idempotent: a second run addresses the same manifest key and finds its own work.

## 6. Fail-closed verification, and the prune gate

**A production row or partition never becomes prune-eligible because an upload returned success.**
A 200 from a PUT says a request completed. It does not say the object is there, holds the rows
you think, is the bytes you hashed, or can be read at all.

Every check re-reads the object **from the store**, never the local file the exporter wrote —
verifying the local copy would step over the upload, which is the one step that can lose data.

All six must hold, each recorded independently:

1. the manifest is structurally valid;
2. `object_exists` — present, and its size is the size the manifest claims;
3. `checksum_verified` — SHA-256 of the **downloaded** bytes equals the manifest's;
4. `parquet_readable` — DuckDB opens it and counts it;
5. `row_count_match` — source, manifest and archive counts all agree;
6. `sample_readback_match` — a bounded sample read back from the archive matches the source
   **position by position**, under the export's own ordering. A non-empty partition that sampled
   zero rows is a failure, not a vacuous pass.

`verification.passed` is a conjunction computed by `applyVerification`; no caller can set it.

`isPruneEligible` re-compares the counts rather than trusting the booleans, so a manifest
hand-edited to flip a flag still cannot open the gate. A failed verification is written to
`*.failed.json` — a key the prune gate does not read.

**Any mismatch is an archive failure and confers no deletion eligibility.**

There is no `prune` subcommand in `scripts/warehouse/cli.ts` and no delete step in
`.github/workflows/warehouse-archive-conveyor.yml`. Both absences are asserted by tests.

## 7. Read path

`scripts/warehouse/query.ts`. DuckDB reads the archived Parquet directly over the S3-compatible
API. There is no standing query service and nothing to keep running between queries.

The claim being delivered is a negative one: **a research or model-training workload answers a
real question over the archive without a production database credential.** `query.test.ts`
proves it by answering a per-day, per-sport market question from a connection that has never
seen the source and an environment holding no Supabase variable.

Per the guardrail in `HISTORICAL_MARKET_DATA_WAREHOUSE.md` §11, the representative query makes
no CLV, ROI or edge claim, and a test asserts it never acquires one.

**The read path holds the reader key only.** `warehouse query` and `warehouse doctor --research`
resolve S3 credentials only from `UNIT_TALK_WAREHOUSE_S3_READ_ACCESS_KEY_ID` /
`UNIT_TALK_WAREHOUSE_S3_READ_SECRET_ACCESS_KEY` and never fall back to the writer names. They refuse
to start when the writer key, the source DSN, or a production database credential is present, and
the refusal names each variable, never its value.

## 8. Conveyor

`scripts/warehouse/conveyor.ts`, run by `.github/workflows/warehouse-archive-conveyor.yml` at
04:17 UTC daily.

- **What it archives** — `DEFAULT_RETENTION_POLICY`, one entry per table, each at the architecture's
  hot retention:

  | Relation | Window column | Hot days | Files under |
  |---|---|---:|---|
  | `public.provider_offer_history` | `snapshot_at` | 14 | `canonical/markets/` |
  | `public.raw_payloads` | `snapshot_at` | 21 | `raw/raw_payloads/` |
  | `public.odds_snapshots` | `snapshot_at` | 14 | `raw/odds_snapshots/` |
  | `public.system_runs` | `started_at` | 90 | `raw/system_runs/` |

  A table whose shape is not a canonical domain's files under `raw/{table}/`, so no two tables ever
  share a key. A canonical entry that names no domain is refused, never filed under a guessed one.
  Run telemetry windows on `started_at` because `finished_at` is null for a run that never finished,
  and those rows would otherwise belong to no window. Every archived table is also a backfill source,
  using the conveyor's own entry, so a backfilled day and a conveyor day are one key.
- **One closed day per source per run, plus catch-up** — `today - hotRetentionDays - 1`, and the 45
  days before it again, oldest first (`--catch-up-days N`, at most 62). A day already archived costs
  one manifest read. Without this, a day missed by a hung or failed run was never archived: that
  happened to `system_runs` for about 2026-07-08 to 2026-08-05, when one run hung and blocked the queue.
- **An archived day is never replaced by an empty one** — after a day has left Postgres, a run that
  finds no rows and no manifest refuses instead of writing an empty file over the only copy.
- **A finished day is never written over** — every write names the object it may replace, as the run
  found it before its export, and the store refuses it if that object has changed (`If-None-Match`,
  `If-Match`). A run first stores its manifest as unverified, which takes the day from any other run,
  then the data, then the verified manifest. So of two runs on one day at most one finishes, and the
  other fails and says so. Each run first checks that the store really refuses such a write, and
  uploads nothing if it doesn't. Hetzner doesn't support these writes on a versioned bucket.
- **Idempotent** — a run that finds an already-verified manifest for the target's key does nothing.
- **No corrupt intermediate state on retry** — whole-object PUT for the data, and the manifest is
  written **last**, only after verification passed against the uploaded object. A run killed between
  upload and verification leaves an object whose manifest says unverified: refused by the prune gate,
  and overwritten wholesale by the next attempt.
- **Observable** — every run writes `manifests/_conveyor/heartbeat.json`, **including a run that
  failed every window**. Conflating "failing" with "not running" is how a dead conveyor goes
  unnoticed. Staleness is read from the bucket, so it is answerable without a database credential
  and without access to the runner. A missing heartbeat is stale, never unknown.
- **Alerting** — a run with any failed window exits non-zero and carries an `alert` payload.
- **Unprovisioned is red, and says so** — `warehouse doctor` classifies the configuration as
  `not_provisioned` (no archive key set), `incomplete` (something set, but a key is missing or a
  placeholder) or `ready`, and exits 0 only for `ready`. A scheduled run before provisioning therefore
  fails at `doctor`, and its job summary states that no window was exported, uploaded, verified or
  manifested and that nothing became prune-eligible. It never exits cleanly: an archive that is not
  running is stale, never unknown.
- **The default policy names a key** — `season: 'window-year'` resolves to the window's own year, and
  key construction runs inside the per-item `try`, so a target whose key cannot be built is a failed
  window with a heartbeat, never a throw that escapes the run.
- **Prune hold** — a policy entry may carry `pruneHold`. A held source is archived and verified, and
  its result never reports prune-eligible. `decideRetentionEligibility` is the boundary any future
  prune must obey; it decides and deletes nothing.

### 8a. Historical backfill

`scripts/warehouse/backfill.ts`, run as `warehouse backfill --source … --from … --to …
[--max-windows N] [--dry-run]`, and by the same workflow as a `workflow_dispatch` with
`mode: backfill`. The schedule can never start one. Both jobs run in the `warehouse-archive`
environment and refuse unless the ref is `refs/heads/main`; dispatch inputs reach the shell only as
environment variables.

- **Bounded** — an inclusive range of UTC days, oldest first, at most 62 windows, and every window
  must already have left hot retention.
- **The conveyor's own guarantees** — each day runs as a one-item plan through `runConveyor`, so
  export, verification against the store, manifest-last and idempotency are unchanged.
- **Stop on first failure** — no later window is attempted after a failed one.
- **Its own heartbeat** — a running backfill cannot make a dead daily conveyor read as alive.
- **Progress ledger** — `manifests/_backfill/<source>/<from>_<to>.json`, an operator record the
  prune gate never reads.

Starting a production backfill is a PM-reserved action; see
`WAREHOUSE_HISTORICAL_BACKFILL_PLAN.md` §5.

## 9. What this contract does not do

- It does not activate SGO or any provider.
- It does not migrate Postgres off Supabase.
- It does not introduce a standing platform. DuckDB is a library invoked per run; there is no
  Kafka, ClickHouse, Redis, Spark or Temporal, per `HISTORICAL_MARKET_DATA_WAREHOUSE.md` §11.
- It does not schedule or authorize deleting production data or dropping a partition, or weaken a migration, proof or PR control.

## 10. Hot prices: 14 days, and removing a whole day

**Status: proposed by WORK-2026122521. It replaces the 45 days decided on 2026-09-24 and takes effect
only if the owner approves that change.**

### Why 14 days

The ingestor stops at 45 GB. The database held 19.8 GB on 2026-12-25 with no prices being collected.
Estimates at a 5-minute poll, from rows measured in April and June 2026 (NFL is an assumption):

| Leagues | Growth a day | Reaches 45 GB with no removal | Size with 14 days hot |
|---|---:|---:|---:|
| NBA | about 1.0 GB | about 26 days | about 35 GB, fits |
| NBA, NHL, NFL | about 2.2 GB | 11 to 12 days | about 54 GB, **does not fit** |
| All four (April) | about 3.0 to 3.6 GB | 7 to 8 days | about 77 GB, **does not fit** |

Measured on 2026-12-27 with NBA live: about 75 MB a game and 7 to 8 games a day, so about 0.56 GB a day,
less than the estimate above. NFL moneyline, spread and total add under 1%. Of the 21.3 GB in the
database, 15.3 GB was archived prices from April 23 to June 30. Without them, NBA plus those NFL lines
levels off near 12 GB. For every league, estimated from the same measurement, 7 days levels off near
15 to 19 GB and 14 days near 26 GB or more, so the window is reviewed before a full league is added.

The number is set in two places, held together by a test: `PRICE_HOT_DAYS` in `conveyor.ts`, and
`hot_days` in `warehouse_retention_source_config`.

### What reads prices older than 14 days

- Closing-price recovery reads the day of the game and the day before. A day can't be removed until
  recovery has recorded it as finished.
- A pick that isn't settled keeps the day of its game and the day either side, by every date the pick
  or its game carries. The game is found by its id, the feed's id or the pick's market link, trimmed
  the way grading trims them. A pick
  whose game can't be placed on a day keeps every day from the day before it was saved. A pick nobody
  settles or voids keeps those days for good, and one with no game or date stops the job at that
  point; the refusal names the pick.
- `findClosingLine` and `findOpeningLine` have no lower bound. An opening price posted more
  than 14 days before the game, or a settled pick graded again after its day was removed, finds no row
  and gets no CLV. It never gets a wrong one.
- `pick-truth-audit` mirrors that lookup, so it reports those picks as having no closing price.
- Command Center line movement shows only the days still in Postgres.
- Model research reads the warehouse (§7).

### Removing a day

`pnpm warehouse:retention <step> --date YYYY-MM-DD …`. Each step has its own database role:

| Step | Role | What it does |
|---|---|---|
| `plan-day` | planner | checks the archive, counts the day and fingerprints every column of every row |
| `prove-day` | recovery | loads the archived file into a scratch table and compares it with that fingerprint |
| `execute-day` | executor | refuses without the proof, fingerprints the day again, then drops its partition |
| `restore-day` | recovery | loads the archived file, compares it again, and attaches it as the day's partition |

A plan lasts 24 hours. A day is refused when it is inside hot retention, has no verified archive, has
unfinished closing prices, may still be needed by an unsettled pick, or changed after it was planned.
Picks are checked again at the start of a removal and once more just before the partition is dropped.
For that last look the removal already holds every lock it needs, and no pick, grade, game or market
can be saved until it ends. It only tries for those locks. If one is taken it lets go of them all
before it tries again, so it can't cancel the collector's work or a pick. While it tries it does keep
the old day locked against writes, and the receipt it has already written, which nothing else needs.
After 15 seconds of trying it refuses, and the receipt goes too; run it again. A vacuum or analyze of
those tables can cause that. The last look itself gets 5 seconds, then the removal gives up. The time is
checked between rows, so one slow step is noticed only when it ends.
A pick can name its game by id or market, or only by name, team or player and a date. For the second kind
the date of any game that started around the day counts, even when the start moved away from that date.
Each `prove-day` or `restore-day` fills a scratch table of its own. Starting another one clears the
copies left behind, so of two at once the slower one fails and changes nothing. Only the copy of another
day that is being put back stays, for an hour after it was opened. Until it is finished, dropped or an hour old,
no other copy can be opened, so no room is promised twice. A check that is refused for this can be run again later.
The newest settlement record decides, so a graded pick sent back for review counts as unsettled. If
several were saved at one moment, all have to be settled. A pick whose approval was refused still holds its
day until it is voided, because grading takes some of those too.
Dropping a partition returns its space at once.

**Prices from before 2026-08-01.** Closing-price recovery began in December 2026, so these days need no
finished record.

**The older `plan` and `execute`** (UTV2-1370, up to 10,000 rows) no longer remove prices of any date. They
compare only counts and don't look at picks. They still work for the other sources.

**The quarantine table** (April 23 to 29) isn't partitioned. Its days are planned and proved one by one
with `--source provider_offers_legacy_quarantine`, then emptied together. The database refuses if any
row belongs to a day that wasn't proved. The empty table stays, because `provider_offers`,
`sgo_replay_coverage` and a health check read it. `restore-day` puts a day back.

**Research hold.** `raw_payloads` and `odds_snapshots` before 2026-08-01 can't be planned for removal by
any path. Lifting the hold takes a migration.

### The scheduled job

`.github/workflows/warehouse-price-removal.yml` plans, proves and removes in one run. The schedule does
nothing unless the repository variable `UNIT_TALK_PRICE_REMOVAL` is exactly `daily`, starts twice a day,
takes the oldest removable day each time, and never picks one before 2026-08-01. The April to June prices take a run
started by hand with a named range. That run only checks unless `remove` is chosen.

**Who can start a removal.** The job picks one of three GitHub environments, each limited to `main`:

| Environment | Used by | Logins | Approval |
|---|---|---|---|
| `warehouse-retention-check` | a hand-started check | planner, recovery | none; it can't remove |
| `warehouse-retention-remove` | a hand-started removal | all three | the owner, as required reviewer |
| `warehouse-retention-daily` | the schedule | planner, recovery, and a removal login in `warehouse_retention_scheduled_executor` only | the owner's one decision to turn it on |

**What the scheduled login can do.** Nobody approves each scheduled run, so the database sets the limits. Its
role can call only `warehouse_retention_execute_scheduled_day`. That removes a day only if the same run
planned it, its copy was compared in the last two hours, it is from 2026-08-01 or later, and fewer than two
days of prices were removed that UTC day. Don't give the daily login `warehouse_retention_executor`: that
role has none of these limits, and can also remove small windows of `raw_payloads`, `odds_snapshots` and
`system_runs`.

**Load on the disk.** Each day is read in full to plan it, once more as the loaded copy, and again before it is
removed. On 2026-12-30 days of up to 3 million rows caused no trouble. The April table, 8.2 million rows in
one compare, made other queries time out for minutes and three collection cycles fail. So never compare more
than about 3 million rows at once while games are on, and keep a scheduled run at one day.

Don't put the executor login in `warehouse-retention-check` or in a repository secret. The branch limit is
the control, because a branch could change the workflow file.

**A stored day is replaced** only by exactly the same rows, no fewer and no more. A day that was removed and
only partly filled again therefore keeps its archive, whatever happened to its manifest, and a plan always
fits its archive. If a run stops with "refusing to replace an archived day", it says how many rows each side
has alone. Compare the two by hand. Only if the archive has none of its own, and
`warehouse_retention_executions` has no row for that day, may the stored file be moved aside, so that the next
run archives the day with its new rows. Otherwise it may be the only copy. A day archived again with the same
rows can still be restored: a restore compares the content with the plan, not the file.

**Known limits.** The local folder used in tests can't keep two processes apart the way the bucket does: one
can overwrite the other's archived day or manifest, and it is lost. Don't use it for real archives.
`sgo-r5-replay.ts` and `sgo-r5-clv-roi-replay.ts`, run by hand, read the April prices in pages without a
fixed order, so pages can repeat or skip rows and the first match can have other odds or another line.
Without the table's largest index that order can change, and their results with it. A sort
while an index is built writes temporary files, which the database's size doesn't show.

**Rollback.** The rollback file refuses once a whole day was planned, and while any plan for prices or odds
is still open, because the older executor doesn't check a plan's age. It rebuilds one 1.2 GB index of the
April table, so it needs over 2 GB free.

**Room.** The size is checked when a day is planned and again when it is loaded, with 100 MB kept free for
the collector. `prove-day` and `restore-day` need `--max-database-bytes`; `prove-days` uses the plan's limit.
A run refuses a day if a second copy of it, without indexes, could take the database to the
collector's own stop (`UNIT_TALK_INGESTOR_MAX_DATABASE_BYTES`). If the collector has already stopped, a
hand-started run can name a higher limit, up to 23,500,000,000 bytes on the 24 GB disk. All days of a run
are planned before any is removed, so one refused day ends the run: use small ranges, May first, and the
large June days last. A copy left by a failed check is cleared by the next load, so planning doesn't count it.
Putting a day back is counted at twice what its table and indexes took, measured before it was removed,
because every row and index entry may be written twice. An index added to the price table later isn't in it.

**The hard stop.** Those figures are an early look. Before each row is loaded, the copy with that row in it is
compared with the room there was when it was opened, up to 100 MB below the limit. The loading session can't
change that, and can't fill a copy in the transaction that opened it. After every 4 MB of rows, and at the end
of each statement, the database's real size is compared too, which also sees what others wrote. A session that
tampers with its own count of those 4 MB gives up only that look, not the room. So a load goes past that point by no more than the empty pages and page
headers around its last rows. Rows with a missing collection
run are written again 4 MB at a time with the same look. A quarantine day is put back in steps of 512 table
pages with that look. Its long texts and index entries come on top, so one step can add more than 4 MB. That is
why the whole day, with its long texts and indexes, is measured before the first step and refused if it doesn't fit.
Attaching a price day builds each index in one statement, which can't be stopped halfway. What the indexes
can take is therefore measured from the loaded rows before anything is written. The same is done before a
quarantine day is written back, because rows undone there keep their room until the table is vacuumed.
A stopped load drops its scratch table at once. If the run dies first, the next load clears it.

**After a removal, the archive in the bucket is the only copy of that day.** A day whose closing prices aren't finished is left for a
later run, so watch the database size, not only the job's result.

**Locks.** Removal blocks writes to the old day while it is compared, and the parent table only for the
drop. With a writer saving prices continuously, no write waited more than 0.4 seconds while a
1,000,000-row day was removed and restored. Both steps give up after waiting 5 seconds for a lock.

**A row whose collection run was deleted** in the meantime comes back without its `source_run_id`, as if
it had stayed. The receipt counts those rows in `source_runs_cleared`, and the archive keeps the id.

**A restored day** is read through `provider_offer_history` as before. It carries no direct grants to the
API roles on the partition itself, which is narrower than an original partition.

The proof is `scripts/warehouse/retention-day.live.test.ts`, run on a disposable database by the
migration check. No login holds any of the three roles until the owner sets one up, and each removal
in production needs the owner's approval.

## 11. Whose data it is, and deleting SportsGameOdds' data

SportsGameOdds' terms (v3, June 23, 2026, checked 2026-12-25) require deleting all data obtained from
the service within 30 days of termination, "including from databases, cache, and backups", and
certifying it on request. The exception is output "fully transformed or aggregated such that [it]
cannot be used to reconstruct the Data or serve as a substitute for it".

| | Postgres | Warehouse |
|---|---|---|
| **Theirs** | `provider_offer_history` and its partitions, `_current`, `_compact`, `provider_offer_staging`, `provider_offer_line_snapshots`, `provider_offers_legacy_quarantine`, `raw_payloads`, `odds_snapshots`, prices in `market_universe` | `canonical/markets/`, `canonical/closing_lines/`, `raw/raw_payloads/`, `raw/odds_snapshots/`, `raw/provider_offers_legacy/`, and any dataset under `features/` or `training/` that keeps their prices |
| **Ours** | picks, settlements, delivery and audit records, model predictions, our totals | `raw/system_runs/`, aggregate results, `models/` |
| **To settle with SportsGameOdds or a lawyer** | the quoted and closing price kept on a pick; game results and schedules that came from them; whether a trained model counts as transformed | the same, where exported |

Rules that keep the deletion possible:

1. SportsGameOdds' data stays under the prefixes above. Our own results are never written there.
2. Every stored price names its source in `provider_key`. A second provider's prices get their own
   prefix before the first row is archived.
3. A dataset under `features/` or `training/` that contains their prices says so in its name.
4. Bucket versioning stays off, so deleting an object leaves no old copy.
5. To delete: remove the prefixes and their manifests, empty the tables, delete any saved response files
   and exports, and let database backups expire inside the 30 days. Check the backup retention
   period first. The research hold (§10) has to be lifted by a migration for the two held tables.

This is a design rule. It does not authorize a deletion.
