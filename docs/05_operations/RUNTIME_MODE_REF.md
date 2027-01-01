# Runtime Mode Reference

Operator reference for all runtime-mode and app-env variables that gate fail-closed behaviour.
Shipped in UTV2-915; documented here per UTV2-953.

---

## Quick Summary

| Variable | Controls | Default (non-prod) | Required in production |
|---|---|---|---|
| `UNIT_TALK_APP_ENV` | Production-like detection — triggers enforcement for all services | `local` | Must be `production` or `staging` |
| `UNIT_TALK_API_RUNTIME_MODE` | API service fail-closed gate | `fail_open` | `fail_closed` |
| `UNIT_TALK_INGESTOR_RUNTIME_MODE` | Ingestor service fail-closed gate | `fail_open` | `fail_closed` |
| `UNIT_TALK_WORKER_RUNTIME_MODE` | Worker service fail-closed gate | `fail_open` | `fail_closed` |
| `UNIT_TALK_DISCORD_BOT_RUNTIME_MODE` | Discord bot service fail-closed gate | `fail_open` | `fail_closed` |
| `UNIT_TALK_ALERT_AGENT_RUNTIME_MODE` | Alert agent service fail-closed gate | `fail_open` | `fail_closed` |
| `UNIT_TALK_OPERATOR_RUNTIME_MODE` | Cross-service operator override (command-center reads this) | unset | `fail_closed` recommended |
| `COMMAND_CENTER_AUTH_MODE` | Command Center HTTP auth gate | `fail_open` | `fail_closed` |

---

## Variable Details

### `UNIT_TALK_APP_ENV`

**Valid values:** `local` | `ci` | `staging` | `production`

**What it does:**  
Determines whether the runtime is "production-like". When `staging` or `production` (or `NODE_ENV=production`), every per-service `*_RUNTIME_MODE` var is required to be explicitly `fail_closed` or the service refuses to start with `RuntimeConfigError`.

**Fail-closed trigger:** yes — `staging` and `production` values activate the enforcement gate.

**Enforcement point:** `packages/config/src/env.ts` → `isProductionLikeRuntime()`

---

### Per-service runtime mode vars

These follow the same pattern. Each is checked by `assertProductionRuntimeConfig()` at service startup.

**Valid values:** `fail_open` | `fail_closed`

**What happens if unset in production:** service throws `RUNTIME_MODE_REQUIRED` and exits.

**What happens if set to an invalid value:** service throws `RUNTIME_MODE_INVALID` and exits.

**What `fail_closed` means per service:**

| Variable | `fail_closed` behaviour |
|---|---|
| `UNIT_TALK_API_RUNTIME_MODE` | Auth bypass disabled; all required keys must be present; DB connection required |
| `UNIT_TALK_INGESTOR_RUNTIME_MODE` | SGO key required; autorun permitted; dry-run flag must be explicit |
| `UNIT_TALK_WORKER_RUNTIME_MODE` | Worker adapter must be `discord` (not `stub`); delivery auth required |
| `UNIT_TALK_DISCORD_BOT_RUNTIME_MODE` | Bot token required; guild ID required |
| `UNIT_TALK_ALERT_AGENT_RUNTIME_MODE` | Alert agent enabled; dry-run must be explicit |

**What `fail_open` means:**  
Missing or optional keys do not cause startup failure. Service continues in degraded/local mode.

---

### `UNIT_TALK_OPERATOR_RUNTIME_MODE`

**Valid values:** `fail_open` | `fail_closed` | unset

**What it does:**  
A cross-service operator override read by the command-center auth resolution chain
(`UNIT_TALK_COMMAND_CENTER_AUTH_MODE` → `COMMAND_CENTER_AUTH_MODE` → `UNIT_TALK_OPERATOR_RUNTIME_MODE`).
Setting this to `fail_closed` enforces authenticated operator sessions in command-center when the more
specific auth vars are absent.

**Enforcement point:** `apps/command-center/src/lib/server-api.ts`

---

### `COMMAND_CENTER_AUTH_MODE`

**Valid values:** `fail_open` | `fail_closed`

**What it does:**  
Controls whether the command-center web UI requires HTTP Basic Auth. In `fail_open` mode, the
UI is publicly accessible (appropriate for local/dev). In `fail_closed`, `COMMAND_CENTER_AUTH_USERNAME`
and `COMMAND_CENTER_AUTH_PASSWORD` (or `COMMAND_CENTER_AUTH_TOKEN`) must be set or the server rejects
all requests.

**Enforcement point:** `apps/command-center/src/lib/server-api.ts`

---

## Startup Failure Modes

| Error code | Meaning | Fix |
|---|---|---|
| `RUNTIME_MODE_REQUIRED` | Service started in production-like env with no `*_RUNTIME_MODE` set | Set the var to `fail_closed` |
| `RUNTIME_MODE_INVALID` | Value is not `fail_open` or `fail_closed` | Correct the value |
| `RUNTIME_MODE_MUST_FAIL_CLOSED` | Value is `fail_open` in a production-like env | Change to `fail_closed` |
| `RUNTIME_REQUIRED_ENV_MISSING` | `fail_closed` mode active but required keys are absent | Populate the missing keys |

All errors are thrown as `RuntimeConfigError` instances (`packages/config/src/env.ts`) and logged
as `startup_config_invalid` events before the process exits.

---

## Production Checklist

Before deploying to `staging` or `production`, verify all of the following are explicitly set to `fail_closed`:

```
UNIT_TALK_APP_ENV=production           # or staging
UNIT_TALK_API_RUNTIME_MODE=fail_closed
UNIT_TALK_INGESTOR_RUNTIME_MODE=fail_closed
UNIT_TALK_WORKER_RUNTIME_MODE=fail_closed
UNIT_TALK_DISCORD_BOT_RUNTIME_MODE=fail_closed
UNIT_TALK_ALERT_AGENT_RUNTIME_MODE=fail_closed
COMMAND_CENTER_AUTH_MODE=fail_closed
```

Omitting any of these on a `staging`/`production` host will cause that service to refuse to start.

---

## Related

- Enforcement implementation: `packages/config/src/env.ts` — `assertProductionRuntimeConfig()`
- Contract: `docs/05_operations/RUNTIME_MODE_CONTRACT.md` (UTV2-147)
- Environment contract: `docs/02_architecture/contracts/environment_contract.md`

---

## Production deploy modes

`deploy.yml` resolves one of four modes and writes these values. An unknown mode fails the deploy.

| Setting | `parked` | `human-capper` | `human-capper-data` | `active` |
|---|---|---|---|---|
| `SYNDICATE_MACHINE_ENABLED` | false | false | false | true |
| `UNIT_TALK_INGESTOR_AUTORUN` | false | false | **true** | true |
| `UNIT_TALK_INGESTOR_SCHEDULING_ENABLED` | false | false | false | true |
| `UNIT_TALK_WORKER_AUTORUN` | false | true | true | true |
| `UNIT_TALK_ENABLED_TARGETS` | none | official-picks | official-picks | from the secret |
| `UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED` | false | true | true | false |
| Leagues, poll interval, SGO limits | not written | not written | required | not written |
| Retention, system-pick scanner, board-pick writer flags | not written | not written | false | not written |
| `UNIT_TALK_INGESTOR_SKIP_RESULTS` | not written | not written | true; false only when the variable `UNIT_TALK_SGO_RESULTS_ENABLED` is exactly `true` | not written |
| `UNIT_TALK_PICK_CARDS_ENABLED` | false | true only when the variable of the same name is exactly `true` | same as `human-capper` | same as `human-capper` |
| `UNIT_TALK_GAME_THREADS_ENABLED` | false | true only when the variable of the same name is exactly `true` and the channel id below is valid | same as `human-capper` | same as `human-capper` |
| `UNIT_TALK_GAME_THREADS_CHANNEL_ID` | the secret of the same name if it is a valid Discord id, otherwise `0` | same | same | same |
| `UNIT_TALK_PICK_NOTICES_ENABLED` | false | true only when the variable of the same name is exactly `true` | same as `human-capper` | same as `human-capper` |
| `UNIT_TALK_PICK_LINE_UPDATES_ENABLED` | false | true only when the variable of the same name is exactly `true` | same as `human-capper` | same as `human-capper` |
| `UNIT_TALK_PICK_AVAILABILITY_UPDATES_ENABLED` | false | true only when the variable of the same name is exactly `true` | same as `human-capper` | same as `human-capper` |

How a mode is chosen:

- `active` or `parked` comes from the secret `SYNDICATE_MACHINE_ENABLED`.
- `parked` becomes `human-capper` when the variable `UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED` is `true`.
- `human-capper` becomes `human-capper-data` when the variable `UNIT_TALK_SGO_INGESTION_ENABLED` is
  `true` (WORK-2026121520). From any other base mode, that variable fails the deploy.

No mode releases delivery by itself. The `delivery_kill_switch` rows decide that, and no deploy
changes them. The API sees `human-capper-data` as parked, because it reads only
`SYNDICATE_MACHINE_ENABLED`.

Steps for turning bounded ingestion on and off are in
[INGESTOR_RUNTIME_SUPERVISION.md](INGESTOR_RUNTIME_SUPERVISION.md).

## Pick cards and game threads (WORK-2026121566)

The worker has two switches of its own, shown in the table above. Both are off unless their GitHub
variable is exactly `true`. Any other value keeps the switch off and the deploy log shows a warning
naming the variable; unset, empty and `false` give no warning. Game threads also need the channel id,
kept as the secret `UNIT_TALK_GAME_THREADS_CHANNEL_ID` and checked by the same rule as
`DISCORD_GUILD_ID`. The deploy never prints it. `parked` turns both switches off.

With pick cards on, the picture is drawn first and the pick is posted once with it. A card that isn't ready in
5 seconds, or that Discord refuses, gives the text post instead. A posted pick is never edited, because
Discord marks every edited message "(edited)".

After every deploy, the production check reads all three settings from the worker twice, with
`docker compose exec` and with `docker inspect`. A missing or different value fails the deploy.

Turning a switch on:

1. Griff says yes to that switch.
2. Set the GitHub variable (`UNIT_TALK_PICK_CARDS_ENABLED` or `UNIT_TALK_GAME_THREADS_ENABLED`) to
   `true`. For game threads, Griff also adds the channel id as the secret
   `UNIT_TALK_GAME_THREADS_CHANNEL_ID`.
3. Start a new Deploy run. A variable only takes effect on a deploy.
4. The deploy's own check shows the value the worker received. The `verify` job's log says in one
   line what each switch will be.

Turning a switch off is the same with `false`.

## Result, line, hedge and player updates on published picks

`UNIT_TALK_PICK_NOTICES_ENABLED` lets the worker send updates. `UNIT_TALK_PICK_LINE_UPDATES_ENABLED`,
`UNIT_TALK_PICK_HEDGE_UPDATES_ENABLED` and `UNIT_TALK_PICK_AVAILABILITY_UPDATES_ENABLED` let the API
save line, hedge and player updates. Hedges need line updates on too. All four follow the steps
above, and the production check reads the last three from the API.

None of them posts by itself. Each kind waits for its `delivery_kill_switch` rows, and a missing row
counts as closed:

| Update | Needs open, besides the pick's own channel |
| --- | --- |
| Result, correction | `pick-updates`, `human-capper-recaps` |
| Player | `pick-updates` |
| Line | `pick-updates`, `line-updates` |
| Hedge | `pick-updates`, `hedge-updates` |

A saved line, hedge or player update expires after 15 minutes and is never sent late. Apply migration
`20270101200000` before turning line or hedge updates on: without it, `pick-updates` alone opens both.

Line, hedge and player updates post in one channel, `pick_notice_settings.updates_channel_id`, which
starts as alerts-feed (migration `20270102150000`). Results and corrections stay where the pick was
posted. Closing a switch stops the next update at once. Only a message already on its way to Discord
can still appear. Reopening it within 15 minutes sends what was still waiting.

### Several books moved together (steam)

`UNIT_TALK_PICK_STEAM_UPDATES_ENABLED` also saves an update when three or more books moved a pick's bet
together and no other line update fits. It needs line updates on, uses the same `line-updates` switch
and posts in the same channel. `UNIT_TALK_MARKET_STEAM_COUNT_ENABLED` counts the same thing on every
NBA, college basketball, NFL, college football and NHL bet in the three hours before a game. It only
saves rows in `alert_detections` (`metadata.kind` is `market-steam`). Nothing posts them. Both are off
unless exactly `true`, and the Deploy workflow does not pass either one on yet.

## Faster price checks for games with an open pick

`UNIT_TALK_OPEN_PICK_CHECK_MS` (60000 to 300000, empty is off) makes the collector read the prices of
games with an open official pick on their own, this often, and makes the API judge line updates and
hedges at the same pace. A line update still needs a second price, at least 90 seconds newer.

- One request per league, for the picked player's over/under or the three game lines only.
- A league is skipped while its own full round runs, and a full round waits for a running check.
- The checks stop while half of any enforced SGO limit is used, and rest 5 minutes after a failure.
- History gets a row only when a book's line or price changed, and once after each full round. Current prices are updated each time.
- Only `human-capper-data` passes it on. To turn it off, clear the variable and deploy.

**Start a new Deploy run.** "Re-run failed jobs" on an old run can reuse the old choice, because the
choice is made once, in the `verify` job.

**A rollback turns both switches off** (`deploy/rollback.sh`), also the automatic one after a failed
deploy, and says so. Set both GitHub variables to `false` afterwards, or the next deploy turns them on
again. Picks still post as text. If the rollback cannot prove the edit, it leaves the restored file as
it is, starts every service, and warns that cards or threads may be on.
