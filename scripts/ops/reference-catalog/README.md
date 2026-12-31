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
over 24 hours old, a target team is missing, or a row's name, id or sport changed since the export. A
player that something else added or moved since then keeps what is stored, and the import lists it
under `skipped` with the reason. More than 50 of those (`MAX_SKIPPED`) refuse the import. It saves a journal,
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
- Provider teams never create a catalog team. WNBA and college teams have our own ids, so they are
  matched through the collector's reviewed list, `apps/ingestor/src/sgo-team-ids.ts`, never by name.
  In those leagues only the listed teams' rosters are read; any other SGO team is reported. To add a
  school, add a reviewed line there; `--team-map` is only for a league without such a list.
- SGO's `LA_CLIPPERS_NBA` is our `LOS_ANGELES_CLIPPERS_NBA` (`CATALOG_TEAM_BY_SGO_ID`). A production import
  is refused while any of the four leagues' teams has no SGO match. A player stored under SGO's id is
  relinked, not counted as a transfer. Load only once the live collector has that same translation, or it
  writes SGO's id back.
- A replaced provider id is matched through the provider's `aliases`. A name alone never links
  two people: same-name cases wait for a person. This is stricter than policy section 4.
- A link is **stale** only if that league's read is complete and the player is on no roster.
  Otherwise it is **not verified**. Stale links are listed and left alone.
- A transfer keeps the earlier team in `metadata.reference_catalog.previous_teams`.
- More than 10 transfers in a league are held until `--approve-transfers` names it (policy section 7).
- A league is **complete** only if each of its teams (NBA 30, NFL 32, NHL 32, MLB 30, NCAAF 266, NCAAB 365) was matched,
  read, and lists a believable number of players (`ROSTER_RULES`). An empty, missing, thin or swollen
  team makes the whole league wait: nothing in it changes and nobody in it is called stale. A finished
  request proves only that SGO answered. The limits are ours, set from the counts of the first plan run on 2026-12-30.
- SGO lists no football team for four of our 266 schools (`notListed`). They may stay unmatched, and a
  player linked to one is not verified, never stale.
- A college league waits until all of its teams are in the catalog. NCAAB teams have to be loaded first.
  The college size limits are estimates until a first plan shows real counts.
- Data older than a stored link changes nothing.
- Players count for the team they name. SGO does not say a team's answer holds only current players, so
  rows naming another team are kept and counted in the report. If they are more than half of a team's
  rows, or a `/teams` answer names another league at all, the filter was ignored and the read failed.
- Paging ends at a page without a cursor or a successful page without rows. A 404 is always a failed read.
- Proof fixtures (`metadata.proofIssue`) are kept and left out of every count.
- Soccer, MMA and Tennis have no agreed SGO league and are reported as missing.

## Production

`.github/workflows/roster-load.yml`, started by hand from main. The owner approved one load of NBA,
NFL, NHL and MLB on 2026-12-25. A recurring load, or another league, needs its own approval.

Each run covers one choice of `leagues` (`PRODUCTION_LOADS`): the four together, `NCAAF`, or `NCAAB`.
The college choices start nothing by themselves: ask the owner before every college read or load, with
the request count from `estimate`. Load a college league only after its teams are in the catalog, or the
read is spent on a plan that is held. Import and undo need the same choice as their plan run.

1. `plan` reads every roster and our catalog, writes nothing, and prints the report and plan id.
2. A person checks the report: every league it names `complete`, a sensible player count for every team,
   nothing held, and sensible changes. It
   lists every transfer and conflict, and counts new players by team. The more-than-10 transfer hold
   is off here because of that list, so read all of it.
3. `import` with that run's number and plan id applies exactly that plan, within 24 hours. It refuses
   an incomplete league, a held change or another league. Players the collector added or moved since
   the plan keep what it stored and are listed under `skipped`; the next plan picks them up. Over 50 of
   them need a new plan. A player the collector moves again right after the write is listed under
   `overwritten` and keeps the collector's team: SGO's game feed can disagree with its rosters.
   A player whose team would change but who is in a game from 14 days before the read onward keeps the
   stored team and is listed too: SGO's rosters can lag weeks behind a trade, and its game feed can be
   wrong as well, so a person settles those.
   A plan stays valid when this code changes, as long as its id still matches.
4. `undo` takes the same run number and plan id, and needs nothing from the import run. It restores
   the details that import changed and leaves any row changed since. It never deletes a player the
   import added; that is the owner's decision. Run it only for a plan that was imported.

If an import fails, it undoes itself the same way. If that is cut off too, start `undo`; repeating it
is safe. Either way the same plan can be imported again within its 24 hours: the new players it left
behind are recognized. The repository is public, so the plan is kept
encrypted with the database key, for 90 days, and account limits are masked in the log. Changing that
key makes it unreadable. `production.ts` holds the refusals.

## SGO behavior this relies on

Checked 2026-12-27 against `https://sportsgameodds.com/openapi.json` (v2.0.0) and the integration manual,
`https://sportsgameodds.com/docs/llms-full.txt`. (`https://sportsgameodds.com/llms-full.txt` is a different
document: June 2026 league and bookmaker coverage.)

- `/teams` filters by sport, league or team. `/players` filters by team, event or player, not by league.
  The league argument of SGO's MCP tool is not a REST filter.
- Both page with `limit` (at most 250) and `nextCursor`, and answer with `success: true`.
- The manual asks for one retry after a 500 or 503. This tool does not retry: the read stays unfinished
  and the same command reads it again.

## Tests

Offline, in `pnpm test:ops`: `reference-catalog.test.ts`, `importer.test.ts` and `production.test.ts`.

`pnpm test:reference-catalog-live` runs the two `*live.test.ts` files. They need a disposable loopback
database with every migration applied and `mark-disposable` run, and skip otherwise. They share that
database, so the script runs them one at a time.
