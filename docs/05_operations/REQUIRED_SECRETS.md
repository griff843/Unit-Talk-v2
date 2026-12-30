# Required Secrets — Canonical Inventory

**Status:** Canonical, implementation-usable
**Authority:** `docs/05_operations/CI_DOCTOR_SPEC.md` §7.1 (secret existence inventory), `EXECUTION_TRUTH_MODEL.md` §5
**Consumed by:** `scripts/ops/ci-doctor.ts` (checks `CA1`, `CS2`, `CS3`, `CW6`, `CV2`)
**Update policy:** Additions append. Never rename a declared secret without updating both this file and the workflows that reference it in the same commit.

---

## 1. Purpose

This file is the **single source of truth** for which GitHub Actions secrets the Unit Talk V2 repo requires in order for its CI surface to function. `ci-doctor` parses the fenced JSON block below and compares it against:

1. The actual `${{ secrets.NAME }}` references in every `.github/workflows/*.yml` file (`CW6`).
2. The list of secret names configured on the GitHub repo (`CS2`, `CS3`).
3. The secrets referenced by the Supabase preview-branch workflow (`CV2`).

Drift in any direction is a `fail`. Workflows may not reference secrets that are not listed here, and required secrets must exist at their declared scope. The current Phase 1 checker compares names at repository scope only; environment-scoped entries return `CS4: infra_error` rather than proving availability. An environment requirement must be independently checked at that environment before dispatch; a repo-name check is not that proof.

Secret **values** are never recorded here. Only names, purpose, and scope.

---

## 2. Canonical inventory (machine-readable)

The `ci-doctor` parser reads the first fenced ```json block in this file and expects the shape:

```
{
  "schema_version": 1,
  "secrets": [
    { "name": "<SECRET_NAME>", "environment": "<optional env name>" }
  ]
}
```

Fields beyond `name` and `environment` are tolerated (parser uses `additionalProperties: true`) and are preserved here as human-readable metadata.

```json
{
  "schema_version": 1,
  "secrets": [
    {
      "name": "GITHUB_TOKEN",
      "required": true,
      "source": "github-auto",
      "scope": "repo",
      "used_by": [
        ".github/workflows/ci-doctor.yml"
      ],
      "purpose": "Read-only API access for ci-doctor to list secrets, inspect branch protection, and read workflow run history. Auto-provided by GitHub Actions; never manually configured."
    },
    {
      "name": "LINEAR_API_TOKEN",
      "required": true,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/ci-dispatch-watchdog.yml",
        ".github/workflows/lane-check.yml",
        ".github/workflows/ops-daily-digest.yml",
        ".github/workflows/p0-protocol.yml",
        ".github/workflows/pipeline-health-monitor.yml",
        ".github/workflows/post-merge-lane-close.yml",
        ".github/workflows/proof-regression.yml",
        ".github/workflows/qa-experience-regression.yml",
        ".github/workflows/queue-grooming.yml",
        ".github/workflows/stale-lane-alerter.yml",
        ".github/workflows/track-a-monitor.yml"
      ],
      "purpose": "Legacy tracker integrations in monitoring and verification workflows."
    },
    {
      "name": "UNIT_TALK_OPS_ALERT_WEBHOOK_URL",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/stale-lane-alerter.yml",
        ".github/workflows/ops-daily-digest.yml"
      ],
      "purpose": "Discord webhook URL for ops alert notifications. Optional \u2014 alerter and digest exit 0 and skip Discord post when absent."
    },
    {
      "name": "SUPABASE_ACCESS_TOKEN",
      "required": true,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/production-post-migration-verify.yml"
      ],
      "purpose": "Required for trusted main-only manual production verification: supabase link and migration list --linked read the canonical production ledger. The job is gated by the protected production environment. This broad management API token is not a database identity, never reaches the PostgreSQL verifier, and must not reach pull-request jobs. Removing it blocks production verification."
    },
    {
      "name": "SUPABASE_URL",
      "required": true,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/proof-regression.yml",
        ".github/workflows/production-post-migration-verify.yml"
      ],
      "required_for": ["production-post-migration-verify"],
      "purpose": "Optional for guarded proof-regression runs, but required production identity input for production-post-migration-verify. Must identify https://zfzdnfwdarxucxtaojxm.supabase.co; missing or mismatched identity refuses verification. The protected production job resolves this repo secret unless an environment override exists; any override must identify the same canonical project."
    },
    {
      "name": "UNIT_TALK_WAREHOUSE_SOURCE_DSN",
      "environment": "production",
      "required": true,
      "source": "operator",
      "scope": "environment",
      "used_by": [
        ".github/workflows/production-post-migration-verify.yml"
      ],
      "purpose": "Existing canonical production warehouse_reader PostgreSQL DSN, required in the protected production environment before verifier dispatch. Read-only catalog/schema/privilege verification only: no service-role, owner, migration writer or retention identity substitution. Missing DSN, wrong project/role or broader privileges refuses closed. A secret in warehouse-archive is not available to production and does not satisfy this requirement."
    },
    {
      "name": "SUPABASE_SERVICE_ROLE_KEY",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/proof-regression.yml"
      ],
      "purpose": "Supabase service role key for proof-regression workflow. Optional \u2014 workflow skips proof runs when absent (HAS_SUPABASE guard)."
    },
    {
      "name": "SUPABASE_ANON_KEY",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/proof-regression.yml",
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Supabase anon key for proof-regression workflow and deploy gate. Optional \u2014 workflow skips proof runs when absent (HAS_SUPABASE guard)."
    },
    {
      "name": "DISCORD_BOT_TOKEN",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Discord bot token written into the deploy gate local.env for production validation. Optional for the deploy check step; must be set when the Discord worker is included in the deployment."
    },
    {
      "name": "UNIT_TALK_DEPLOY_HOST",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Hostname or IP of the production server. Used by the deploy workflow SSH and SCP steps. Optional \u2014 deploy workflow only runs on workflow_dispatch."
    },
    {
      "name": "UNIT_TALK_DEPLOY_USER",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "SSH username on the production server. Used by the deploy workflow SSH and SCP steps."
    },
    {
      "name": "UNIT_TALK_DEPLOY_PATH",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Absolute path to the deployment directory on the production server."
    },
    {
      "name": "UNIT_TALK_DEPLOY_HEALTH_URL",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "HTTP URL polled after container startup to confirm the deployment is healthy. Must return 2xx."
    },
    {
      "name": "UNIT_TALK_DEPLOY_SSH_KEY",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Ed25519 private key for SSH access to the production server. Must match an authorized key on UNIT_TALK_DEPLOY_USER@UNIT_TALK_DEPLOY_HOST."
    },
    {
      "name": "DISCORD_CLIENT_ID",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Discord application client ID written into deployment runtime env."
    },
    {
      "name": "UNIT_TALK_BOT_API_KEY",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml",
        ".github/workflows/staging-deploy.yml"
      ],
      "purpose": "Internal bot API key written into production and staging runtime env."
    },
    {
      "name": "UNIT_TALK_INGESTOR_API_KEY",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml",
        ".github/workflows/staging-deploy.yml"
      ],
      "purpose": "Internal ingestor API key written into production and staging runtime env."
    },
    {
      "name": "SGO_API_KEY",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml",
        ".github/workflows/ops-fix-ingestor-api-key.yml"
      ],
      "purpose": "SportsGameOdds primary API key for ingestor runtime and scheduled operations."
    },
    {
      "name": "SGO_API_KEY_FALLBACK",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml",
        ".github/workflows/ops-fix-ingestor-api-key.yml"
      ],
      "purpose": "SportsGameOdds fallback API key for ingestor runtime and repair workflows."
    },
    {
      "name": "CADDY_DOMAIN",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Production domain name for Caddy TLS reverse proxy (e.g. api.unit-talk.com). Written to .env.production as CADDY_DOMAIN. Caddy reads this via {$CADDY_DOMAIN} in Caddyfile. If empty, Caddy will not bind a valid hostname and TLS will not be provisioned \u2014 API remains accessible on port 4000 only."
    },
    {
      "name": "DISCORD_GUILD_ID",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Discord guild ID written into deployment runtime env."
    },
    {
      "name": "DISCORD_CAPPER_ROLE_ID",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Discord capper role ID written into deployment runtime env."
    },
    {
      "name": "DISCORD_VIP_ROLE_ID",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Discord VIP role ID written into deployment runtime env."
    },
    {
      "name": "DISCORD_VIP_PLUS_ROLE_ID",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Discord VIP Plus role ID written into deployment runtime env."
    },
    {
      "name": "DISCORD_CAPPER_CHANNEL_ID",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Discord capper onboarding channel ID written into deployment runtime env."
    },
    {
      "name": "DISCORD_OPERATOR_ROLE_ID",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Discord operator role ID written into deployment runtime env."
    },
    {
      "name": "UNIT_TALK_DISTRIBUTION_TARGETS",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Production distribution target allowlist written into deployment runtime env."
    },
    {
      "name": "UNIT_TALK_DISCORD_TARGET_MAP",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Production Discord target mapping written into deployment runtime env."
    },
    {
      "name": "UNIT_TALK_ENABLED_TARGETS",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Production enabled delivery targets written into deployment runtime env."
    },
    {
      "name": "GHCR_PAT",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "GitHub Container Registry token for remote docker login during deploy."
    },
    {
      "name": "DISCORD_OPS_WEBHOOK_URL",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy-monitoring.yml"
      ],
      "purpose": "Discord ops webhook URL for the monitoring deployment stack."
    },
    {
      "name": "UPTIME_KUMA_ADMIN_PASSWORD",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy-monitoring.yml"
      ],
      "purpose": "Uptime Kuma admin password written into the monitoring deployment stack."
    },
    {
      "name": "SUPABASE_DB_POOLER_URL",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/schema-baseline-dump.yml"
      ],
      "purpose": "Pooled Supabase database connection URL for the CI baseline schema dump. The scheduled jobs use MONITORING_DB_POOLER_URL."
    },
    {
      "name": "MONITORING_SUPABASE_SECRET_KEY",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "environment": "production-monitoring",
      "used_by": [
        ".github/workflows/db-health-tripwire.yml",
        ".github/workflows/grading-staleness-check.yml",
        ".github/workflows/ingestor-staleness-alert.yml",
        ".github/workflows/model-performance-monitor.yml",
        ".github/workflows/ops-burn-in-monitor.yml",
        ".github/workflows/pipeline-health-monitor.yml",
        ".github/workflows/readiness-refresh.yml",
        ".github/workflows/track-a-monitor.yml"
      ],
      "purpose": "The scheduled jobs' own Supabase secret key. Separate from the deployment key, so either can be replaced alone."
    },
    {
      "name": "MONITORING_DB_POOLER_URL",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "environment": "production-monitoring",
      "used_by": [
        ".github/workflows/live-schema-parity.yml",
        ".github/workflows/db-health-tripwire.yml"
      ],
      "purpose": "Session pooler address of the production database, for the live schema comparison and database health checks. The direct address is IPv6-only and GitHub's runners can't reach it."
    },
    {
      "name": "MONITORING_DISCORD_BOT_TOKEN",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "environment": "production-monitoring",
      "used_by": [
        ".github/workflows/ingestor-staleness-alert.yml"
      ],
      "purpose": "Lets the scheduled alert job post to the operations channels."
    },
    {
      "name": "SYNDICATE_MACHINE_ENABLED",
      "required": true,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Readiness flag gating canary and production deploys; deploy.yml fails closed if this is not exactly 'true'."
    },
    {
      "name": "SYNC_BOT_TOKEN",
      "required": true,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/post-merge-lane-close.yml",
        ".github/workflows/tier-label-apply.yml"
      ],
      "purpose": "PAT (repo scope) from a repo admin/owner, used wherever a workflow action must produce a genuine user-authored GitHub event (push, label) that cascades to trigger other workflows -- the default GITHUB_TOKEN's actions do not trigger further workflow runs (documented GitHub Actions behavior). post-merge-lane-close.yml uses it to push past branch protection; tier-label-apply.yml (UTV2-1551, P1-corrected) uses it so the tier-label sync's `labeled` event can fire Merge Gate's own `pull_request: labeled` trigger. This secret is deliberately kept out of tier-label-check.yml, which runs on `pull_request` and would therefore execute a same-repo PR's own modified copy of that workflow file before any review -- tier-label-apply.yml runs on `workflow_run` instead (always the base branch's own workflow definition), checks out no PR-controlled ref, and only consumes a strictly re-validated label-plan artifact. Fails closed with no GITHUB_TOKEN fallback, since a silent fallback would silently reintroduce the exact non-cascading-event bug this secret exists to fix."
    },
    {
      "name": "UNIT_TALK_STAGING_DEPLOY_HOST",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/staging-deploy.yml"
      ],
      "purpose": "Hostname or IP of the staging deployment server."
    },
    {
      "name": "UNIT_TALK_STAGING_DEPLOY_USER",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/staging-deploy.yml"
      ],
      "purpose": "SSH username for the staging deployment server."
    },
    {
      "name": "UNIT_TALK_STAGING_DEPLOY_PATH",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/staging-deploy.yml"
      ],
      "purpose": "Absolute path to the staging deployment directory."
    },
    {
      "name": "UNIT_TALK_STAGING_DEPLOY_HEALTH_URL",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/staging-deploy.yml"
      ],
      "purpose": "HTTP URL polled after staging deployment startup."
    },
    {
      "name": "UNIT_TALK_STAGING_DEPLOY_SSH_KEY",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/staging-deploy.yml"
      ],
      "purpose": "Ed25519 private key for SSH access to the staging deployment server."
    },
    {
      "name": "STAGING_SUPABASE_URL",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/staging-deploy.yml"
      ],
      "purpose": "Supabase URL written into staging runtime env."
    },
    {
      "name": "STAGING_SUPABASE_ANON_KEY",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/staging-deploy.yml"
      ],
      "purpose": "Supabase anon key written into staging runtime env."
    },
    {
      "name": "STAGING_SUPABASE_SERVICE_ROLE_KEY",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/staging-deploy.yml"
      ],
      "purpose": "Supabase service role key written into staging runtime env."
    },
    {
      "name": "UNIT_TALK_WEB_DOMAIN",
      "required": true,
      "source": "operator",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Public hostname served by the `web` container (apps/web). Written into `.env.edge` for the Caddy site address and into `.env.web` as `NEXT_PUBLIC_SITE_URL`. Caddy refuses an empty site address, so an unset value fails the deploy closed rather than serving the wrong application on the wrong name."
    },
    {
      "name": "UNIT_TALK_SMART_FORM_DOMAIN",
      "required": true,
      "source": "operator",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Public hostname served by the `smart-form` container (apps/smart-form). Also the sole source of `NEXTAUTH_URL`, from which Auth.js derives the Google callback URI \u2014 so the callback can never drift from the hostname Caddy actually serves."
    },
    {
      "name": "GOOGLE_CLIENT_ID",
      "required": true,
      "source": "operator",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Google OAuth client ID for Smart Form sign-in. Owner-supplied. Server-side only; written to `.env.smart-form`, never to a build arg or a browser bundle."
    },
    {
      "name": "GOOGLE_CLIENT_SECRET",
      "required": true,
      "source": "operator",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Google OAuth client secret for Smart Form sign-in. Owner-supplied. Server-only: reaches exactly one container and never appears in an image layer, a build arg, a browser bundle or a log line."
    },
    {
      "name": "NEXTAUTH_SECRET",
      "required": true,
      "source": "operator",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Auth.js session-signing secret for Smart Form. Server-only. The production image is built with a published non-secret placeholder (`next build` evaluates the auth route); `deploy/production/nextjs-entrypoint.sh` refuses to start the container if that placeholder ever reaches run time."
    },
    {
      "name": "ALLOWED_CAPPER_EMAILS",
      "required": true,
      "source": "operator",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Server-authoritative allow-list mapping each capper sign-in address to its canonical capper id. Since UTV2-1824 the required shape is a comma-separated list of `<email>=<canonicalCapperId>` pairs, where the id matches ^[a-z0-9][a-z0-9_-]*$. An entry without `=` is silently DROPPED and does NOT fall back to the email local part. Empty admits nobody \u2014 the correct failure but a silent one, so both the deploy workflow and the container entrypoint refuse an empty value. Neither validates the SHAPE, however, so an all-malformed value deploys green and admits nobody: verify it against apps/smart-form/lib/auth-allowlist.ts before dispatching a deploy."
    },
    {
      "name": "UNIT_TALK_CC_API_KEY",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Operator API key Command Center uses to call the API. deploy.yml checks it only while the repository variable UNIT_TALK_COMMAND_CENTER_ENABLED is 'true'."
    },
    {
      "name": "COMMAND_CENTER_AUTH_TOKEN",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Command Center access token. deploy.yml checks it only while the repository variable UNIT_TALK_COMMAND_CENTER_ENABLED is 'true'. The username and password pair can replace it."
    },
    {
      "name": "COMMAND_CENTER_AUTH_USERNAME",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Username of the Command Center login pair. Must be set together with COMMAND_CENTER_AUTH_PASSWORD. deploy.yml checks it only while the repository variable UNIT_TALK_COMMAND_CENTER_ENABLED is 'true'. COMMAND_CENTER_AUTH_TOKEN can replace the pair."
    },
    {
      "name": "COMMAND_CENTER_AUTH_PASSWORD",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Password of the Command Center login pair. Must be set together with COMMAND_CENTER_AUTH_USERNAME. deploy.yml checks it only while the repository variable UNIT_TALK_COMMAND_CENTER_ENABLED is 'true'. COMMAND_CENTER_AUTH_TOKEN can replace the pair."
    },
    {
      "name": "UNIT_TALK_COMMAND_CENTER_DOMAIN",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Hostname of the public Command Center address. deploy.yml checks it only while the repository variable UNIT_TALK_COMMAND_CENTER_PUBLIC is 'true'."
    },
    {
      "name": "COMMAND_CENTER_ALLOWED_EMAILS",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Google accounts allowed through the public Command Center sign-in. deploy.yml checks it only while the repository variable UNIT_TALK_COMMAND_CENTER_PUBLIC is 'true'."
    },
    {
      "name": "COMMAND_CENTER_GOOGLE_CLIENT_ID",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Google sign-in client of the public Command Center address. Must differ from GOOGLE_CLIENT_ID. deploy.yml checks it only while the repository variable UNIT_TALK_COMMAND_CENTER_PUBLIC is 'true'."
    },
    {
      "name": "COMMAND_CENTER_GOOGLE_CLIENT_SECRET",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Google sign-in client secret of the public Command Center address. deploy.yml checks it only while the repository variable UNIT_TALK_COMMAND_CENTER_PUBLIC is 'true'."
    },
    {
      "name": "DISCORD_TRIAL_ROLE_ID",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Discord trial role ID written into the deployment runtime env when it is set."
    },
    {
      "name": "UNIT_TALK_GAME_THREADS_CHANNEL_ID",
      "required": false,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/deploy.yml"
      ],
      "purpose": "Discord channel for game threads. Needed once the repository variable UNIT_TALK_GAME_THREADS_ENABLED is 'true'; without it deploy.yml warns and keeps game threads off."
    },
    {
      "name": "SHADOW_PARITY_SUPABASE_URL",
      "required": true,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/shadow-parity-required.yml"
      ],
      "purpose": "Production database URL for the read-only shadow parity check. The check fails without it."
    },
    {
      "name": "SHADOW_PARITY_READ_ONLY_KEY",
      "required": true,
      "source": "manual",
      "scope": "repo",
      "used_by": [
        ".github/workflows/shadow-parity-required.yml"
      ],
      "purpose": "Key of a dedicated read-only production role for the shadow parity check. Service-role and anon keys are refused. The check fails without it."
    },
    {
      "name": "CI_SUPABASE_URL",
      "environment": "staging-ci",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/ci.yml",
        ".github/workflows/merge-proof-recovery.yml",
        ".github/workflows/proof-gate.yml",
        ".github/workflows/proof-regression.yml",
        ".github/workflows/staging-db-proof.yml",
        ".github/workflows/staging-fixture-reap.yml",
        ".github/workflows/t1-proof-gate.yml"
      ],
      "purpose": "URL of the staging Supabase project. Checked by name before any staging job runs; the job stops without it."
    },
    {
      "name": "CI_SUPABASE_PROJECT_REF",
      "environment": "staging-ci",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/ci.yml",
        ".github/workflows/merge-proof-recovery.yml",
        ".github/workflows/proof-gate.yml",
        ".github/workflows/proof-regression.yml",
        ".github/workflows/staging-db-proof.yml",
        ".github/workflows/staging-fixture-reap.yml",
        ".github/workflows/t1-proof-gate.yml"
      ],
      "purpose": "Project ref of the staging Supabase project, compared with the known staging ref. Checked by name before any staging job runs; the job stops without it."
    },
    {
      "name": "CI_SUPABASE_SECRET_KEY",
      "environment": "staging-ci",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/ci.yml",
        ".github/workflows/merge-proof-recovery.yml",
        ".github/workflows/proof-gate.yml",
        ".github/workflows/proof-regression.yml",
        ".github/workflows/staging-db-proof.yml",
        ".github/workflows/staging-fixture-reap.yml",
        ".github/workflows/t1-proof-gate.yml"
      ],
      "purpose": "Secret key of the staging Supabase project. Checked by name before any staging job runs; the job stops without it."
    },
    {
      "name": "CI_SUPABASE_PUBLISHABLE_KEY",
      "environment": "staging-ci",
      "required": false,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/ci.yml",
        ".github/workflows/merge-proof-recovery.yml",
        ".github/workflows/proof-gate.yml",
        ".github/workflows/proof-regression.yml",
        ".github/workflows/staging-db-proof.yml",
        ".github/workflows/staging-fixture-reap.yml",
        ".github/workflows/t1-proof-gate.yml"
      ],
      "purpose": "Publishable (anon) key of the staging Supabase project, written into the staging jobs' local env as SUPABASE_ANON_KEY. No workflow checks it by name."
    },
    {
      "name": "UNIT_TALK_WAREHOUSE_S3_ENDPOINT",
      "environment": "warehouse-archive",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/warehouse-archive-conveyor.yml"
      ],
      "purpose": "Endpoint of the price archive's object store. The archive commands refuse to run without it (resolveObjectStoreConfig in scripts/warehouse/config.ts)."
    },
    {
      "name": "UNIT_TALK_WAREHOUSE_S3_REGION",
      "environment": "warehouse-archive",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/warehouse-archive-conveyor.yml"
      ],
      "purpose": "Region of the price archive's object store. The archive commands refuse to run without it (resolveObjectStoreConfig in scripts/warehouse/config.ts)."
    },
    {
      "name": "UNIT_TALK_WAREHOUSE_S3_BUCKET",
      "environment": "warehouse-archive",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/warehouse-archive-conveyor.yml"
      ],
      "purpose": "Bucket of the price archive. The archive commands refuse to run without it (resolveObjectStoreConfig in scripts/warehouse/config.ts)."
    },
    {
      "name": "UNIT_TALK_WAREHOUSE_S3_ACCESS_KEY_ID",
      "environment": "warehouse-archive",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/warehouse-archive-conveyor.yml"
      ],
      "purpose": "Access key ID for the price archive's bucket. The archive commands refuse to run without it (resolveObjectStoreConfig in scripts/warehouse/config.ts)."
    },
    {
      "name": "UNIT_TALK_WAREHOUSE_S3_SECRET_ACCESS_KEY",
      "environment": "warehouse-archive",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/warehouse-archive-conveyor.yml"
      ],
      "purpose": "Secret access key for the price archive's bucket. The archive commands refuse to run without it (resolveObjectStoreConfig in scripts/warehouse/config.ts)."
    },
    {
      "name": "BUSINESS_BACKUP_SOURCE_URL",
      "environment": "business-backup",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/business-backup.yml"
      ],
      "purpose": "Session pooler connection for business_backup_reader, the read-only login of the daily business backup. The job stops without it."
    },
    {
      "name": "R2_ACCOUNT_ID",
      "environment": "business-backup",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/business-backup.yml"
      ],
      "purpose": "Cloudflare account that holds the business backup bucket."
    },
    {
      "name": "R2_BUCKET",
      "environment": "business-backup",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/business-backup.yml"
      ],
      "purpose": "Private bucket for encrypted business backups."
    },
    {
      "name": "R2_ENDPOINT",
      "environment": "business-backup",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/business-backup.yml"
      ],
      "purpose": "S3 endpoint of the business backup bucket."
    },
    {
      "name": "R2_ACCESS_KEY_ID",
      "environment": "business-backup",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/business-backup.yml"
      ],
      "purpose": "Access key ID limited to the business backup bucket."
    },
    {
      "name": "R2_SECRET_ACCESS_KEY",
      "environment": "business-backup",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/business-backup.yml"
      ],
      "purpose": "Secret access key limited to the business backup bucket."
    },
    {
      "name": "GPG_BACKUP_KEY_ID",
      "environment": "business-backup",
      "required": true,
      "source": "manual",
      "scope": "environment",
      "used_by": [
        ".github/workflows/business-backup.yml"
      ],
      "purpose": "Fingerprint of the backup encryption key. Its private half is never stored in GitHub."
    }
  ]
}
```

---

## 3. Secret-by-secret detail

### 3.1 `GITHUB_TOKEN`

- **Required:** Yes (auto-provided by GitHub Actions on every workflow run).
- **Scope:** Read-only for `ci-doctor` (`contents: read`, `actions: read`). Never request write scopes.
- **Used by:** `.github/workflows/ci-doctor.yml`.
- **Local vs CI:**
  - **CI:** automatically injected by GitHub Actions; no operator action needed.
  - **Local:** `pnpm ops:ci-doctor` uses the caller's `GITHUB_TOKEN` environment variable. Developers running ci-doctor locally must export a personal access token with `actions:read`, `metadata:read`, and `repo:status` scopes.
- **Fail-closed implications when missing:** `ci-doctor` exits `3` (infra) and cannot report. `CS1`, `CS2`, `CS3`, `CR1`..`CR4`, `CV5`, and `CH1`..`CH4` all return `infra_error`. The daily digest surfaces the stale artifact as a FAIL-equivalent.
- **Scope restrictions:** Must not be used with any write scope. ci-doctor's contract (`CI_DOCTOR_SPEC.md` §4) forbids mutation tokens.

### 3.2 `LINEAR_API_TOKEN`

- **Used by** the remaining workflows listed in the inventory above. WORK-2026122201 retired the automatic issue closer.
- **Scope** remains repository CI. The required P0 Protocol check fails without this token when a PR title, body, or branch contains a `UTV2-` or `UNI-` issue number. This change leaves the secret and its other consumers intact.

- **Rotation:** after rotation, re-run `pnpm ops:ci-doctor -- --scope secrets` locally to confirm the new secret existence.

### 3.3 `SUPABASE_ACCESS_TOKEN`

- **Required:** Yes for the trusted production post-migration verifier workflow. Deleting the old preview workflow removed its earlier CI consumer, not this newly admitted dependency.
- **Scope:** Repo-level secret. Scoped to the Supabase **management API** — this is the broadest credential in the inventory: it can create, pause and delete projects across the organisation and read any project's database credentials. It is not a database credential and must never be treated as one.
- **Used by:** `.github/workflows/production-post-migration-verify.yml`, only for `supabase link` and `supabase migration list --linked`. The job requires manual dispatch on `main` and protected `production` environment approval. It performs no migration apply. Local type-generation and audit scripts also use the token.
- **Standing rule:** do not reintroduce this secret into any pull-request-reachable job. `scripts/ci/workflow-production-credential-guard.ts` tracks it in `PRODUCTION_DB_SECRET_NAMES` and will fail the guard test if a PR-reachable job references it without an explicit exemption.
- **Companion variables (not secrets):**
  - `vars.SUPABASE_PROJECT_REF` — repo variable, set to `zfzdnfwdarxucxtaojxm`. Not a secret; tracked outside this inventory.
- **Local vs CI:**
  - **CI:** available only to the linked-project ledger steps of this trusted production job; excluded from the PostgreSQL verifier command environment.
  - **Local:** developers regenerating types or auditing migration state supply it from `local.env`.
- **Fail-closed implications when missing:** linking/ledger retrieval cannot complete and the production verifier cannot report PASS. Local type-generation/audit scripts also require it.
- **Deletion:** not safe while this workflow depends on it. Never substitute broad database credentials for the reader DSN.
- **Related churn history:**
  - Commit `1212856` — quoted env parsing (fixed by `sed -E 's/^([A-Z][A-Z0-9_]*)="(.*)"$/\1=\2/'`). `ci-doctor` check `CV3` enforces.
  - Commit `36d9f75` — pooled DB URL for migration validation. `ci-doctor` check `CV4` enforces.
  - Commit `af8e403` — selective-use documentation. `ci-doctor` check `CV6` enforces.

---

### 3.4 Shared Next.js deployment secrets (UTV2-1795)

Six secrets were added when `apps/web` and `apps/smart-form` gained a production
deployment. They are consumed only by `.github/workflows/deploy.yml`, which
validates all of them in the `verify` job — before any image is built — and again
at the point of use in `canary` and `promote`, because those two jobs are
separated from `verify` by the whole build.

| Secret | Reaches | Never reaches |
| --- | --- | --- |
| `UNIT_TALK_WEB_DOMAIN` | `.env.edge`, `.env.web` | — (a hostname is not a secret; it is a secret here only so the production domain is not committed) |
| `UNIT_TALK_SMART_FORM_DOMAIN` | `.env.edge`, `.env.smart-form` | — |
| `GOOGLE_CLIENT_ID` | `.env.smart-form` | build args, browser bundles |
| `GOOGLE_CLIENT_SECRET` | `.env.smart-form` | build args, browser bundles, `.env.web`, `.env.edge`, `.env.production` |
| `NEXTAUTH_SECRET` | `.env.smart-form` as `NEXTAUTH_SECRET`; `.env.production` as `UNIT_TALK_JWT_SECRET` | build args, browser bundles, `.env.web`, `.env.edge` |
| `ALLOWED_CAPPER_EMAILS` | `.env.smart-form` | build args, browser bundles |

`NEXTAUTH_SECRET` deliberately reaches two files under two names. Smart Form
signs the capper session bearer with it; the API verifies that bearer with
`UNIT_TALK_JWT_SECRET`. A single owner-supplied value fills both roles, so no new
secret is required and the two can never drift apart. `UNIT_TALK_JWT_SECRET` is
therefore not itself a repository secret.

`CADDY_DOMAIN` was already in this inventory and is unchanged: the API keeps the
hostname it already has. It now additionally supplies the
`NEXT_PUBLIC_API_BASE_URL` build argument for the Next.js images — a public URL
compiled into the browser bundle, never a credential. UTV2-1795 only stopped `.env.production` — and therefore
the Supabase service-role key, the Discord bot token and the SGO keys — from
reaching the public Caddy edge.

`scripts/ci/nextjs-deploy-wiring.test.ts` asserts the containment above against
the actual workflow and compose file, and each assertion has been shown to fail
on the mutation it names.

---

### 3.5 Protected production warehouse-verifier inputs

- **`UNIT_TALK_WAREHOUSE_SOURCE_DSN`:** required secret in GitHub environment `production`. Griff must make the existing canonical `warehouse_reader` DSN available there before the first dispatch. Its existing presence in `warehouse-archive` is not sufficient; environments do not inherit each other's secrets. No new role, writer credential or repository-wide DSN is required or authorized by this inventory repair.
- **`SUPABASE_URL`:** existing repository secret, additionally required by this workflow as canonical production identity input. Optional only for the older `HAS_SUPABASE`-guarded proof-regression path. An environment override must still identify `zfzdnfwdarxucxtaojxm`.
- **Containment:** the job remains on protected `production`; manual dispatch, trusted `main`, environment approval and verifier read-only enforcement all remain required. The PostgreSQL step receives the URL and reader DSN, not the management token.
- **Fail closed:** absent/mismatched inputs or failed ledger/role/schema/read-only assertions cannot produce a successful receipt. Do not dispatch until the required production DSN is configured and independently confirmed by name/scope; never print its value.
- **Inventory-check limitation:** Phase 1 `ci-doctor` cannot validate environment-scoped existence (`CS4: infra_error`), and its repository-only `CS2`/`CS3` may flag this environment-only DSN. Report those results, not a fabricated inventory PASS. They do not authorize changing the secret's protected scope or bypassing runtime approval.

### 3.6 Secrets added by WORK-2026121568

Names the workflows already used and this inventory missed. The entries in section 2 give each one's purpose, users and scope.

- **Command Center sign-in and API key** (`UNIT_TALK_CC_API_KEY`, `COMMAND_CENTER_*`, `UNIT_TALK_COMMAND_CENTER_DOMAIN`): repository secrets for `deploy.yml`, checked only while Command Center, or its public address, is switched on. Then the deploy stops before touching a container if one is missing.
- **`DISCORD_TRIAL_ROLE_ID`, `UNIT_TALK_GAME_THREADS_CHANNEL_ID`:** optional repository secrets for `deploy.yml`. A deploy never stops for them.
- **`SHADOW_PARITY_*`:** repository secrets for the shadow parity check, which fails without them. Never replace them with a service-role or anon key.
- **`CI_SUPABASE_*`:** secrets of the GitHub environment `staging-ci`. They must identify the staging project, never production.
- **`UNIT_TALK_WAREHOUSE_S3_*`:** secrets of the GitHub environment `warehouse-archive`, for the price archive.
- **Inventory-check limitation:** as in 3.5, `ci-doctor` can't confirm that an environment secret exists, and `CS3` may report these nine as missing because it only looks at repository secrets.

## 4. What is NOT in the inventory

The following are intentionally excluded and must stay out of the fenced JSON block:

### 4.1 Workflow-local placeholder env vars

The `ci.yml` `verify` job writes a `local.env` file with empty placeholder values for `LINEAR_API_TOKEN`, `NOTION_TOKEN`, `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID`, `DISCORD_ANNOUNCEMENT_CHANNEL_ID`, and `OPENAI_API_KEY`. These are **not** `${{ secrets.* }}` references; they are empty strings used to satisfy `@unit-talk/config` validation in CI mode. Including them here would cause `CS3` to fail because they are not actually configured as GitHub secrets.

**Note:** `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` were previously excluded here because `ci.yml` used them as placeholder env vars. They are now included in §2 because `proof-regression.yml` also references them as actual `${{ secrets.* }}` references (guarded by `HAS_SUPABASE`). The `ci.yml` placeholder usage remains excluded per the above rule — those are not `${{ secrets.* }}` references and are not counted by `CW6`.

### 4.2 Repository variables

`SUPABASE_PROJECT_REF` is a `vars.*` reference, not `secrets.*`. Repository variables have a separate surface and are not part of this inventory.

### 4.3 Operator-local secrets

Secrets used only by local development (Supabase service role key loaded from `local.env`, OpenAI keys for local agent runs, etc.) are not GitHub Actions secrets and are out of scope for this file. They live in `local.env` per the `@unit-talk/config` loader order (`local.env` → `.env` → `.env.example`).

### 4.4 Deferred / planned secrets

None at this time. When a future workflow introduces a new secret reference, it must be added here in the same commit that introduces the workflow change, or `CW6` will fail closed.

---

## 5. Change procedure

1. Adding a secret reference to a workflow: in the same PR, add the secret name and full metadata block to the fenced JSON in §2 and provide the detail block in §3. Configure it at its declared scope, never substitute repository-wide availability for a protected-environment requirement. For the manual production verifier, the existing reader DSN is an external prerequisite before first dispatch; merging this contract alone does not prove runtime availability or authorize dispatch.
2. Removing a secret reference from a workflow: in the same PR, remove the entry from §2 and §3. Delete the secret from the GitHub repo in a follow-up, not in the same PR, to avoid transient `CS2` failures on the feature branch.
3. Renaming: treat as add-then-remove across two commits with overlap to keep `ci-doctor` green.

All changes are validated by running `pnpm ops:ci-doctor -- --scope secrets` locally before pushing.

---

## 6. Related documents

| Topic | Document |
|---|---|
| ci-doctor spec | `docs/05_operations/CI_DOCTOR_SPEC.md` |
| Required CI checks (companion inventory) | `docs/05_operations/REQUIRED_CI_CHECKS.md` |
| Supabase preview-branch selective-use policy | `docs/ops/SUPABASE_PREVIEW_BRANCH_VALIDATION.md` |
| Execution truth model | `docs/05_operations/EXECUTION_TRUTH_MODEL.md` |
| Preflight spec | `docs/05_operations/PREFLIGHT_SPEC.md` |
