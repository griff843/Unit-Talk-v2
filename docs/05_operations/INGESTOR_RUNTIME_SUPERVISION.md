# Ingestor Runtime Supervision

## Purpose

The ingestor is a live polling process. If it is not running, provider polling and results-driven settlement stop.

This repo now provides a bounded supervision path so operators can run the ingestor as a managed local/runtime service instead of a fragile foreground shell.

This supervisor path is now the canonical operator method. Do not use ad hoc unmanaged `tsx apps/ingestor/src/index.ts` shells as the normal runtime path.

## Commands

Run from the repo root:

```bash
pnpm ingestor:start
pnpm ingestor:status
pnpm ingestor:stop
pnpm ingestor:restart
```

## Runtime shape

- `pnpm ingestor:start` launches a detached supervisor process
- the supervisor starts the real ingestor child
- if the child exits unexpectedly, the supervisor restarts it with capped backoff
- runtime state and logs are written under `out/ingestor-runtime/`

Files written there:

- `out/ingestor-runtime/state.json`
- `out/ingestor-runtime/supervisor.log`
- `out/ingestor-runtime/ingestor.log`

## Required env

Recommended runtime values:

```env
UNIT_TALK_INGESTOR_AUTORUN=true
UNIT_TALK_INGESTOR_MAX_CYCLES=0
UNIT_TALK_INGESTOR_POLL_MS=300000
```

`MAX_CYCLES=0` means the ingestor child runs indefinitely until the supervisor stops or restarts it.

## How to verify

Use:

```bash
pnpm ingestor:status
```

Status reports:

- whether the supervisor is running
- whether the ingestor child is running
- latest `ingestor.cycle` status/time from `system_runs`
- latest `provider_offers.created_at` freshness
- health verdict: `healthy`, `degraded`, or `down`

Healthy runtime means:

- supervisor running
- ingestor child running
- recent `ingestor.cycle` activity
- fresh provider offers

## Failure and restart behavior

If the ingestor child crashes:

- the supervisor records the exit in `state.json`
- restart count increments
- restart backoff is applied
- the child is started again automatically

If the operator stops the supervisor:

- the supervisor sends `SIGTERM` to the child
- both processes exit cleanly

## Operational note

The supervisor refuses to start if it detects unmanaged ingestor processes already running. Stop those first so polling is not duplicated.

## Production: bounded SGO ingestion (`human-capper-data`)

Added by WORK-2026121520. Merging the mode turns nothing on. Turning it on is reserved to Griff: it
needs the SGO plan, its limits, and a `deploy.yml` dispatch. How the mode differs from the others is
in [RUNTIME_MODE_REF.md](RUNTIME_MODE_REF.md).

Every setting below is a GitHub repository variable, and **takes effect only on a deploy**.

### Turning it on

1. Check that production has migrations `20261021090000` (database size function) and
   `20261021100000` (odds-history partitions). Without the first, the ingestor stops itself.
   Without the second, no odds can be saved. Griff applies them, or authorizes the apply in the
   session, as in [DB_MIGRATION_WORKFLOW.md](DB_MIGRATION_WORKFLOW.md). The deploy does not check this.
2. Set `UNIT_TALK_INGESTOR_LEAGUES`, `UNIT_TALK_INGESTOR_POLL_MS` and the six
   `UNIT_TALK_SGO_MAX_*` limits. The limits are the account's real ones. The ingestor applies the
   headroom itself. Two storage limits are optional, in plain bytes: `UNIT_TALK_INGESTOR_MAX_DATABASE_BYTES`
   (default 45000000000, which is also the most allowed) and
   `UNIT_TALK_INGESTOR_MAX_DAILY_GROWTH_BYTES` (default 4000000000, at most 6000000000).
3. Set `PROVIDER_INGESTION_POSTURE` to `active`, so the freshness monitors expect new data. While
   results are off, the ingestor monitor skips only its results check.
4. Leave `UNIT_TALK_LINE_ALERTS_LIVE` and `UNIT_TALK_SGO_RESULTS_ENABLED` unset.
5. Set `UNIT_TALK_SGO_INGESTION_ENABLED` to `true` and run the Deploy workflow. The base mode must
   be `human-capper`, and `image_tag` must be empty or the workflow's own commit.

The deploy refuses a missing or invalid setting before it builds anything.

### Checking that data really flows

The deploy proves configuration only. An ingestor that stopped on its budget stays alive and healthy.
Check for new `ingestor.cycle` rows in `system_runs`, and for no `ingestor.budget_stop` row. After a
hard kill, a new ingestor can wait up to 5 minutes for the old one's lease, so wait that long before
judging.

### Turning results on

Until `UNIT_TALK_SGO_RESULTS_ENABLED` is exactly `true`, the mode collects games, teams and prices but
no results: the ingestor requests none, saves none and starts no grading, so nothing new can settle.
The grading timer still runs, as in every other mode, and can settle from results that were stored
earlier.

Turning results on is its own decision for Griff, after the first day's checks have passed, including
that every team of each league being collected matches SGO's ids. Set the variable and run the Deploy
workflow. The switch covers every league. Don't collect NHL or NFL while results are on until real
finished games of that league have confirmed its settlement rules.

First raise the repository variable `INGESTOR_ALERT_RESULTS_THRESHOLD_MINUTES` (default 60). Results
arrive only when games finish, so the default would alert for most of each day. 1440 suits a league that
plays daily. A day with no games can still alert.

Deploy it **within about 40 hours of the first game's start**. The ingestor asks only for games that
started in the last 48 hours, and its first request comes after the deploy. Results for older games are
never collected, so settle those picks by hand.

### Saved SGO reply files

The database keeps a reply only up to 1 MB. The full text goes to a file inside the ingestor container,
in `/repo/out/provider-payload-archive`. These files are for debugging only. Nothing depends on them,
and every deploy deletes them, because it replaces the container.

Together they are limited to 5 GB or 10,000 files, whichever comes first. The oldest are deleted to make
room. If one cannot be deleted, or a write fails, the ingestor logs `reply file not saved`, saves no
file for that reply and carries on.

Every production deploy prints the host's free disk space at the end of its "Reclaim superseded release
images" step. Read it on the last deploy before turning the mode on.

### Turning it off

**Always start a new Deploy run after changing a variable. Never re-run an old one.** "Re-run failed
jobs" can reuse the choices the old run made, and so turn ingestion or results back on.

1. Set `UNIT_TALK_SGO_INGESTION_ENABLED` to `false` and run the Deploy workflow.
2. Confirm that `docker compose exec -T ingestor printenv UNIT_TALK_INGESTOR_AUTORUN` prints `false`
   and that no new `ingestor.cycle` row appears.
3. Set `PROVIDER_INGESTION_POSTURE` back to `parked`. Rows that are still fresh are reported as
   CRITICAL until they age past the threshold.

A rollback always turns ingestion off, whatever the restored file says. It changes only the host, so
then set `UNIT_TALK_SGO_INGESTION_ENABLED` to `false`. Otherwise the next ordinary deploy turns
ingestion back on.

### Emergency stop

Run on the production host, after checking that no Deploy run is in progress:

```bash
cd <deploy path>
export UNIT_TALK_IMAGE_TAG="$(cat .unit-talk-release)"
docker compose stop ingestor
sed -i 's/^UNIT_TALK_INGESTOR_AUTORUN=.*/UNIT_TALK_INGESTOR_AUTORUN=false/' .env.production
docker compose rm -f ingestor
```

Then set `UNIT_TALK_SGO_INGESTION_ENABLED` to `false`, because every deploy rewrites
`.env.production` from it. Do not re-run an old Deploy run afterwards: it can reuse the old choice. `rm` matters because `ops-fix-ingestor-api-key.yml` runs
`docker compose restart ingestor`, which would bring the old container back with its old settings.
After a full stop that command still exits 0 although nothing is running, so a green run of that
workflow does not mean the ingestor is up.

Confirm: `docker ps -a --filter label=com.docker.compose.service=ingestor` lists nothing, and
`grep 'UNIT_TALK_INGESTOR_AUTORUN=' .env.production` prints exactly one line, ending in `false`. If
it prints no line or more than one, the `sed` did not cover the file: edit it by hand. Repeat both
checks after a host restart.

### Turning line-movement alerts on

Unless `UNIT_TALK_LINE_ALERTS_LIVE` is exactly `true`, the alert pass runs and records its run, but
saves no line move and posts none. So there is no backlog when it is switched on. The first live pass
still posts the moves it finds at that moment, as any live pass does. The workflow runs from `main`, so
the variable takes effect on the next scheduled pass, without a deploy.

**Don't switch it on yet.** The pass reads only the newest 10,000 saved prices, and one full NBA round
saves more than that, so it can miss a move or show it too small. Fix that first. Switching it on is its
own decision for Griff. The freshness alarms are a separate job and are always live.
