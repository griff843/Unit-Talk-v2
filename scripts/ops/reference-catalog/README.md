# Reference catalog refresh

Reads full rosters from SGO, compares them with our catalog, and applies one reviewed plan.
**On a computer, only `import` and `rollback` write, and only to a loopback database marked
disposable.** Production is written only by the hand-started workflow described under "Production".

## What it adds to code we already had

- Teams come from the governed seeds. This never creates one.
- Rows are saved by the existing participant upsert (`upsertManyByExternalId`), and requests are
  charged to the ingestor's `SgoUsageBudget`.
- `resolveSgoEntities` stays the everyday updater, but it only sees players in a game's SGO data.
  Nothing on main reads a roster, so it cannot fill the NFL, find who left, or supply positions.

## What the Smart Form really reads

```
searchPlayers (packages/db/src/runtime-repositories.ts)
  participants, participant_type = 'player', metadata.proofIssue is null
    metadata.team_external_id
      -> participants, participant_type = 'team', same sport, external_id equal
        -> that team's participants.id is the player's teamId
```

`apps/api/src/smart-form-validation.ts` checks team membership through the same search
(`UTV2-1856 STRUCTURED_FALLBACK_PLAYER`). `apps/ingestor/src/availability-feed.ts` stores injury
status in the same row, at `metadata.availability`. The parallel `teams`, `players` and
`player_team_assignments` tables are not part of this path, and nothing here reads or fills them.

Two things to know before writing to these rows:

- This needs WORK-2026122402, which makes the upsert keep metadata keys it is not sent. A plan
  carries only the keys it changes (`team_external_id`, `position`, `jersey_number`,
  `reference_catalog`), so it cannot write back an old injury status. On an upsert without that
  repair the import notices the lost keys and undoes itself.
- Player search matches sport and `participant_type = 'player'` with a null `proofIssue`. The team is
  looked up by sport, `participant_type = 'team'` and `external_id`.
- A stored team link only says what was last observed. It is not proof of a current roster.

## Use

```sh
R="npx tsx scripts/ops/reference-catalog/cli.ts"
$R estimate --leagues NBA,NHL
# Read-only, from any connection allowed to read participants, leagues and sports:
psql "$READ_URL" -XAt -f scripts/ops/reference-catalog/export-baseline.sql > baseline.json
# Calls SGO and uses quota. Needs approval first.
node --env-file=<trial file> --import tsx scripts/ops/reference-catalog/cli.ts \
  pull --leagues NBA --out trial/nba --max-objects 1000 --live
$R plan --baseline baseline.json --snapshot trial/nba --out trial/nba-plan
```

The trial file holds `SGO_API_KEY` and the account's six `UNIT_TALK_SGO_MAX_*` limits, nothing
else. The pull refuses to start if a second provider key or any database setting is loaded. It
reads only the process environment, never `.env` or `local.env`. The key travels as a header.

Every request is charged to the ingestor's own SGO budget, kept in `sgo-trial-budget.json` beside
the output folder. Use the same parent folder for every pull with one key. Running a pull again
with the same `--out` finishes missing reads without paying for finished ones. `plan` costs
nothing and can be repeated.

### Import, on a disposable database

```sh
export REFERENCE_CATALOG_TEST_PG=... SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=...   # loopback only
$R mark-disposable   # once, on a new throwaway database
$R export --out baseline.json
$R plan --baseline baseline.json --snapshot trial/nba --out plan
$R import --baseline baseline.json --plan plan/plan.json --expect <plan id from report.md> --journal journal
$R rollback --undo journal/<file>
```

Before the first write the import refuses if the plan is not the reviewed one, the provider data is
over 24 hours old, a target team is missing, or a row changed since the export. It saves a journal,
writes 200 rows at a time, reads every row back, and undoes everything if one step fails. Running it
again with the same `--journal` folder skips finished rows, so a crash is fixed by the same command,
and the journal it reports undoes both runs. Undo restores only the keys the
import changed. It removes a player it created only while nothing refers to that player; policy
forbids deleting catalog rows in production, so a production undo would need its own decision.

The first request reads the account's own limits. If they are lower than the ones configured, the
pull records a stop and sends nothing else. Correct the limits, then set
`UNIT_TALK_SGO_STOP_CLEAR_ID` to the printed stop id for one run.

## Rules the plan follows

- Existing participants keep their id, external id and name. Nothing is deleted.
- Provider teams never create a catalog team. WNBA and NCAAF teams were seeded without SGO ids, so
  the plan suggests matches; `--team-map` accepts a reviewed `{ "SGO_TEAM_ID": "our external_id" }`.
- SGO's `LA_CLIPPERS_NBA` is our `LOS_ANGELES_CLIPPERS_NBA` (`CATALOG_TEAM_BY_SGO_ID`). A production import
  is refused while any of the four leagues' teams has no SGO match. A player stored under SGO's id is
  relinked, not counted as a transfer. Load only once the live collector has that same translation, or it
  writes SGO's id back.
- A replaced provider id is matched through the provider's `aliases`. A name alone never links
  two people: same-name cases wait for a person. This is stricter than policy section 4.
- A link is **stale** only if every roster in that league was read and the player is on none.
  Otherwise it is **not verified**. Stale links are listed and left alone.
- A transfer keeps the earlier team in `metadata.reference_catalog.previous_teams`.
- More than 10 transfers in a league are held until `--approve-transfers` names it (policy section 7).
- A league whose rosters were not all read waits, and data older than a stored link changes nothing.
- Proof fixtures (`metadata.proofIssue`) are kept and left out of every count.
- Soccer, MMA and Tennis have no agreed SGO league and are reported as missing.

## Production

`.github/workflows/roster-load.yml`, started by hand from main. The owner approved one load of NBA,
NFL, NHL and MLB on 2026-12-25. A recurring load, or another league, needs its own approval.

1. `plan` reads every roster and our catalog, writes nothing, and prints the report and plan id.
2. A person checks the report: all four leagues `complete`, nothing held, and sensible changes. It
   lists every transfer and conflict, and counts new players by team. The more-than-10 transfer hold
   is off here because of that list, so read all of it.
3. `import` with that run's number and plan id applies exactly that plan, within 24 hours. It refuses
   a partly read league, a held change, another league or a row that changed since. Start it soon
   after the plan: while the collector runs, one moved player is enough to need a new plan.
4. `undo` takes the same run number and plan id, and needs nothing from the import run. It restores
   the details that import changed and leaves any row changed since. It never deletes a player the
   import added; that is the owner's decision. Run it only for a plan that was imported.

If an import fails, it undoes itself the same way. If that is cut off too, start `undo`; repeating it
is safe. Then run `plan` again rather than resuming. The repository is public, so the plan is kept
encrypted with the database key, for 90 days, and account limits are masked in the log. Changing that
key makes it unreadable. `production.ts` holds the refusals.

## Tests

Offline, in `pnpm test:ops`: `reference-catalog.test.ts`, `importer.test.ts` and `production.test.ts`.

`pnpm test:reference-catalog-live` runs the two `*live.test.ts` files. They need a disposable loopback
database with every migration applied and `mark-disposable` run, and skip otherwise. They share that
database, so the script runs them one at a time.
