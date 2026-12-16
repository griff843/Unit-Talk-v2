# Platform Surfaces Authority

> **PARTLY SUPERSEDED, 2026-12-16.** The "LIVE" labels are from March 2026. What is deployed today is in
> `COMMERCIAL_FEATURE_LEDGER.md`. Tiers and access are in `MEMBERSHIP_PRODUCT_CONTRACT.md`, and Discord areas are
> in `DISCORD_SERVER_ARCHITECTURE_CONTRACT.md`. The rule that only the API writes picks still holds.

## Metadata

| Field | Value |
|-------|-------|
| Status | Ratified |
| Ratified | 2026-03-29 |
| Issue | UTV2-159 |
| Supersedes | `docs/03_product/program_surfaces.md` |
| Last updated | 2026-03-31 |

Unit Talk is a full platform for pick submission, evaluation, distribution, and settlement. Discord is the primary delivery surface — not the product definition. The platform drives what Discord carries, not the other way around.

This document is the authoritative registry of V2 platform surfaces. It describes every surface, its role, its current live state, and its access model.

**Rule:** A surface is not a surface until it appears here and in `docs/05_operations/docs_authority_map.md`. Surfaces not listed here are not recognized for routing, promotion, or governance purposes.

---

## Surface Registry

### API — Canonical Write Authority

| Field | Value |
|-------|-------|
| App | `apps/api` |
| State | **LIVE** |
| Role | Single canonical writer to the database |

The API is the only surface authorized to write to the database. All submission intake, lifecycle transitions, promotion evaluation, settlement writes, and audit log entries flow through it. No other surface performs writes.

Key endpoints:
- `POST /api/submissions` — canonical pick intake
- `POST /api/picks/:id/settle` — settlement write path
- `POST /api/grading/run` — automated grading trigger
- `GET /health` — component health

---

### Worker — Async Delivery

| Field | Value |
|-------|-------|
| App | `apps/worker` |
| State | **LIVE** (`UNIT_TALK_WORKER_AUTORUN=true`) |
| Role | Async outbox polling and Discord delivery |

The Worker polls `distribution_outbox`, claims rows, and delivers embeds to Discord via the configured delivery adapter. It writes distribution receipts and transitions pick lifecycle on success. Dead-letter handling: `attempt_count ≥ 3` consecutive failures → `dead_letter` status.

The Worker does not write picks or settlement data. It is a delivery executor only.

---

### Command Center — Operator Control Plane and Intelligence Platform

| Field | Value |
|-------|-------|
| App | `apps/command-center` |
| State | **LIVE** |
| Role | Internal operator control plane for the pick lifecycle, and Unit Talk's betting research / intelligence / decision-support platform |
| Access | Operator / Admin only |
| Port | 4300 |
| **Product authority** | **`docs/03_product/COMMAND_CENTER_PRODUCT_CONTRACT.md` — the sole authority for what Command Center is and must do.** This registry entry describes the *surface*; it does not define product behaviour, and it must not be extended to do so. |

Next.js application. **Reads persisted business truth from the database** through its own server-side data layer; **reads live runtime truth/health through the narrow approved authenticated runtime/API readers**; and **writes only through `apps/api`**, over authenticated HTTP from server actions. There is no generic internal read-backend service.

Every route requires credentials. The public path set is a literal allowlist covering Next build
output and an unauthenticated health endpoint; path shape is never an authentication boundary.

The page catalog is **not** duplicated here — it lives in the product contract §4, so that the
catalog and the requirements cannot drift apart. `apps/operator-web` is not a Command Center
component: it is present in the repository, is in no deploy path, and is called by nothing.

---

### Smart Form — Pick Intake

| Field | Value |
|-------|-------|
| App | `apps/smart-form` |
| State | **LIVE** |
| Role | Browser-based pick submission surface for cappers |
| Access | Capper (any user with the form URL) |

Browser intake form. Posts to `apps/api` via fetch. Source is hardcoded to `'smart-form'` regardless of form input. Body size capped at 64 KB. Includes participant autocomplete (debounced) and conviction field 1–10.

Cappers are both internal operators of the platform machine and customer-facing talent and brands within the product. The Smart Form is their primary submission surface — the human-operated counterpart to the API's programmatic intake.

---

### Discord Bot — Commands and Member Interaction

| Field | Value |
|-------|-------|
| App | `apps/discord-bot` |
| State | **LIVE** (bot: `Unit Talk#9476`) |
| Role | Discord-native member and capper interaction surface |
| Guild | `1284478946171293736` |

The Discord bot provides slash commands for member self-service and capper interaction. It reads from the API; it does not write to the database directly.

Commands: see `docs/03_product/DISCORD_COMMAND_CATALOG.md`.

---

### Ingestor — Provider Data Feed

| Field | Value |
|-------|-------|
| App | `apps/ingestor` |
| State | **LIVE** |
| Role | SGO feed ingest — populates `provider_offers` and `game_results` |
| Access | Internal (cron-driven) |

Ingests provider data from the SGO feed. Performs entity resolution for events, participants, and event-participant relationships. Enables automated grading and domain analysis at submission time.

---

### Alert Agent — Line Movement Intelligence

| Field | Value |
|-------|-------|
| Process entry | `apps/alert-agent` |
| Core logic | `apps/api/src/alert-agent.ts`, `alert-agent-service.ts`, `alert-notification-service.ts`, `alert-query-service.ts` |
| State | **LIVE** |
| Role | Line movement detection and tier-based notification routing |
| Access | Internal (scheduler-driven) |

The alert agent runs as a standalone process (`apps/alert-agent`). Its process entry point imports repository dependencies and the scheduler from `apps/api/src/` — the detection and notification logic lives there, not in the `apps/alert-agent` package itself.

Runs two passes on a scheduler tick:
1. **Detection pass** (`runAlertDetectionPass()`) — scans `provider_offers` snapshots, classifies `watch` / `notable` / `alert-worthy` by velocity and magnitude
2. **Notification pass** (`runAlertNotificationPass()`) — DB-backed cooldown, tier-based Discord routing

Routing by severity:
- `notable` → canary (30-minute cooldown)
- `alert-worthy` → canary + trader-insights (15-minute cooldown)

Kill switch: `ALERT_DRY_RUN=true` suppresses all Discord delivery.

---

## Discord Channel Registry

### Live Channels

| Channel | Target key | Channel ID | Access | Purpose |
|---------|-----------|-----------|--------|---------|
| Canary | `discord:canary` | `1296531122234327100` | Internal / operator | Permanent integration test lane. Never removed. Not a member-facing channel. |
| Best Bets | `discord:best-bets` | `1288613037539852329` | VIP | Primary premium execution board. High-signal plays. |
| Trader Insights | `discord:trader-insights` | `1356613995175481405` | VIP+ | Edge and market-context board. Sharper threshold than Best Bets. |
| Recaps | `discord:recaps` | `1300411261854547968` | All tiers | Aggregated daily/weekly settlement digest. RecapAgent automated posts only. Visible to every member tier. |

### Blocked Channels (not yet implemented)

| Channel | Target key | Channel ID | Blocker |
|---------|-----------|-----------|---------|
| Exclusive Insights | `discord:exclusive-insights` | `1288613114815840466` | Contract ratified (UTV2-87 READY for codex). Implementation not yet merged. |
| Game Threads | `discord:game-threads` | — | Thread routing not implemented. Architectural gap. |
| Strategy Room | `discord:strategy-room` | — | DM routing not implemented. |

**Do not activate blocked channels without a ratified activation contract and implementation PR.**

---

## Surface State Rules

1. A surface is **LIVE** when it is deployed, connected to the live Supabase project, and has at least one independently verified proof in `docs/06_status/`.
2. A surface is **BLOCKED** when the code exists but it is not connected to a live channel or has a known architectural gap preventing safe activation.
3. A surface is **FUTURE** when it exists only as a contract or spec, with no implementation merged.
4. Canary is always LIVE. Canary is never removed.

---

## Surfaces Not in V2 Scope

The following surfaces exist in the legacy repo but are not part of V2 unless explicitly re-ratified:

- Offer Fetch service wrapper (pure computation ported; service wrapper not yet built)
- Risk Engine service wrapper (pure computation ported; service wrapper not yet built)
- DeviggingService multi-book consensus wrapper (pure computation ported; wrapper not yet built)
- Lab / Backtest surfaces
- Strategy Simulation
- Observation Hub (not yet designed in V2)

See `docs/05_operations/legacy_repo_reference_boundary.md` for the full boundary rule.
