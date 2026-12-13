# Diff summary: WORK-2026120201

Gives the production Command Center a public hostname on the Hetzner host behind a Google sign-in gate (oauth2-proxy) that uses a dedicated Command Center OAuth client. It is default-off and turns on only when both `UNIT_TALK_COMMAND_CENTER_ENABLED` and `UNIT_TALK_COMMAND_CENTER_PUBLIC` are `true` and a deploy is dispatched.

| File | Change |
|---|---|
| `deploy/production/command-center.caddy` | New site: `forward_auth` to `command-center-auth` before the single `reverse_proxy command-center:4300`; no bypass path. |
| `deploy/production/command-center-edge.sh` | New single writer/remover of the gate env, allow-list and site file. Fails closed on missing values, a non-hostname domain, a bad or empty allow-list, a public edge without an enabled Command Center, or OAuth credentials equal to Smart Form's. |
| `deploy/production/docker-compose.yml` | `command-center-auth` (oauth2-proxy v7.7.1, Google provider, email allow-list) under profile `command-center-public`, with no host port. |
| `deploy/production/Caddyfile` | Imports the Command Center site file when present. |
| `deploy/production/ENV_FILES.md` | Documents the gate env file and its source secrets. |
| `deploy/rollback.sh` | Restores or removes the gate configuration from the target release's snapshot. |
| `.github/workflows/deploy.yml` | Wires `COMMAND_CENTER_GOOGLE_CLIENT_ID`/`_SECRET`, the domain and the allow-list into the verify inventory, canary and promote. Selects the profile only when both variables are true, and fails the deploy unless an unauthenticated `GET /picks` redirects to `/oauth2/start`. cafbcaef7 closes an unterminated `compose_profile="` string in both preflight steps, found by Codex review. |
| `docs/05_operations/COMMAND_CENTER_OPERATOR_ACCESS.md` | Operator access and turn-on/rollback steps for the public edge. |
| `scripts/ci/nextjs-deploy-wiring.test.ts` | 8 new tests: 7 edge tests, plus a `bash -n` check of every deploy.yml run block. |
| `.ops/work/WORK-2026120201.md`, `.ops/sync/WORK-2026120201.yml`, `docs/06_status/lanes/WORK-2026120201.json`, `docs/06_status/proof/WORK-2026120201/*` | Lane work order, sync metadata, manifest and proof. |

Smart Form's Google settings, the delivery kill-switches and containment are not touched.

## SHA Binding

Merge SHA: be355833fa2dcb7b836e121489d5be3e25b7df31
PR: https://github.com/griff843/Unit-Talk-v2/pull/1873
