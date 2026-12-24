# Reference catalog dry run

Compares SGO's sports, leagues, teams, players and rosters with our catalog and writes a plan.
**No command here writes to a database.** Applying a plan is a separate, owner-approved step.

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

- `upsertManyByExternalId` **replaces** metadata, except headshot and logo, so the plan carries the
  whole stored metadata. The ordinary ingest cycle does not. For each player in a game it erases
  `metadata.availability`, `position` and `jersey_number`, and it erases `team_external_id` when the
  game feed names no team. A player known only from odds also gets a name made from the provider id.
  The live test keeps one case per rule, marked `todo` until the ingest repair lands.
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

The first request reads the account's own limits. If they are lower than the ones configured, the
pull records a stop and sends nothing else. Correct the limits, then set
`UNIT_TALK_SGO_STOP_CLEAR_ID` to the printed stop id for one run.

## Rules the plan follows

- Existing participants keep their id, external id and name. Nothing is deleted.
- Provider teams never create a catalog team. WNBA and NCAAF teams were seeded without SGO ids, so
  the plan suggests matches; `--team-map` accepts a reviewed `{ "SGO_TEAM_ID": "our external_id" }`.
- A replaced provider id is matched through the provider's `aliases`. A name alone never links
  two people: same-name cases wait for a person. This is stricter than policy section 4.
- A link is **stale** only if every roster in that league was read and the player is on none.
  Otherwise it is **not verified**. Stale links are listed and left alone.
- A transfer keeps the earlier team in `metadata.reference_catalog.previous_teams`.
- More than 10 transfers in a league are held until `--approve-transfers` names it (policy section 7).
- Proof fixtures (`metadata.proofIssue`) are kept and left out of every count.
- Soccer, MMA and Tennis have no agreed SGO league and are reported as missing.

## Tests

`npx tsx --test scripts/ops/reference-catalog/reference-catalog.test.ts` runs offline.
`reference-catalog-live.test.ts` needs a disposable loopback database with every migration applied,
plus `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and `REFERENCE_CATALOG_TEST_PG`. It skips otherwise.
Neither file is in a `package.json` test command yet; that file is a singleton path.
