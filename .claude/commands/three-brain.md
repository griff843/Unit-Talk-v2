---
name: three-brain
description: |
  Executor-selection layer for Unit Talk V2. Returns which executor
  handles a given task: Claude, Codex CLI, Codex Cloud, or Griff.
  Called by /dispatch during Phase 1. QA Agent invokes it to request
  Codex review or Explore scans. Claude invokes it directly for failure
  rescue and codebase scans.

  This skill does NOT create lanes, open PRs, or update Linear.
  /dispatch owns lane lifecycle. This skill owns the routing decision.
---

# Three-Brain: Executor Selection Layer

## Executors

| Executor | Role |
|---|---|
| **Claude** | Orchestrator and driver. T1, T3, Tier C paths, fallback when Codex unavailable |
| **Codex CLI** | T2 clear-scope implementation lanes, failure rescue |
| **Codex Cloud** | Reserved autonomous Codex executor when explicitly selected by the orchestrator |
| **Explore** | Claude action for large-context scans; not a lane-start executor |
| **QA Agent** | Claude action for Playwright surface verification; not a lane-start executor |
| **Griff** | Scope authority, source-of-truth conflicts, product decisions, merge gates |

## Model selection for Claude lanes

Three-brain returns an executor, a **model tier** and a **hardest_problem** flag. The orchestrator session stays on its current model; the subagents spawned by `/dispatch` use the models below. Use the aliases (`fable`, `opus`, `sonnet`), never a pinned model ID. Full model policy: `docs/05_operations/OPERATING_MODEL_SONNET5.md` §1.

| Model tier | When | Claude model | Effort |
|---|---|---|---|
| `hardest` | A hardest-problem lane, as defined below | `fable` | high |
| `substantial` | T1, and T2 spanning several files or packages | `opus` | high |
| `routine` | Clear-scope T2, and all T3 | `sonnet` | medium |

`hardest_problem: true` triggers the Fable planning and Fable review steps. The only other Fable step is replanning after a rejected plan. The model tier and the Codex profile never trigger one. Implementation never runs on `fable`: see the implementation table.

### Hardest-problem lane

A lane is a hardest-problem lane, and three-brain returns `hardest_problem: true`, when any one of these applies:

- novel architecture or a new bounded context
- constitutional or governance-rule scope
- a change crossing more than one app or package boundary with a shared contract
- an ambiguous technical boundary the packet could not resolve
- recovery after a failed lane (a Rule 6 rescue of one bounded failure inside a running lane is not a failed lane, so bounded recovery is always `hardest_problem: false`)
- Griff names Fable

Decide this at three-brain routing. Never wait for a cheaper model to fail first.

**Rule 9 takes precedence.** An ambiguity that is a Rule 9 stop still escalates to Griff, including two equally defensible interpretations where the choice affects behavior. Fable takes an ambiguous technical boundary only where Rule 9 does not apply. No model tier replaces the T1 plan or T1 merge gate.

**Operating-model changes stay with Griff.** A change to execution authority, merge authority, tiering, agent routing or the lane/dispatch system still requires Griff's decision in its own PR (CLAUDE.md, operating model), whichever model plans, implements or reviews it.

**What `hardest_problem: true` requires, on every lane tier and for either executor:**

- **Plan:** the Fable planning step runs before implementation. On T1 the Griff plan gate is unchanged. On T2 and T3 the Outcome Contract is recorded in the PR body and needs no Griff gate, unless it names a Rule 9 stop.
- **Critique:** the APPROVE/REJECT critique runs on `opus` at `high` at minimum.
- **Risk review:** `pr-risk-reviewer` on `fable` is required. A `RISK: HIGH` result blocks merge until the finding is fixed and re-reviewed, or Griff decides.

**Fable fallback:** if `fable` is unavailable within included usage, run the same step on `opus` at `xhigh` effort and record the substitution. Never enable paid overage.

### Planning subagents

| Condition | Planning model | Effort |
|---|---|---|
| Hardest-problem lane, any tier | `fable` | high |
| Recovery planning after a failed lane or a rejected plan | `fable` | high |
| T1, standard scope | `opus` | high |
| Other T2 / T3 Claude | *(none: no planning subagent)* | |

### Implementation subagents (Claude lanes)

| Condition | Model | Effort |
|---|---|---|
| T1, and T2 spanning several files or packages | `opus` | high |
| Clear-scope T2, and all T3 | `sonnet` | medium |

A T2 hardest-problem lane is not clear-scope, so it is implemented on `opus`.

### Review models

When reviewing a returned diff (Phase 5 of `/dispatch`), the critique step must use the correct model tier, because invariant violations on Tier C paths are not always syntactically visible.

| Review | Model | Effort |
|---|---|---|
| Critique of a diff touching any Tier C path (see Rule 2): dedicated critique subagent | `opus` | high |
| Critique of a diff on a hardest-problem lane | `opus` | high |
| Critique of any other diff, no Tier C | `sonnet` | medium |
| `pr-risk-reviewer` on a hardest-problem lane (required) | `fable` | high |
| `pr-risk-reviewer` on other lanes (advisory), `proof-auditor`, `db-proof-reviewer` | `opus` | high |
| `runtime-verifier`, `codex-return-reviewer`, `ci-triage`, `lane-governor`, `lane-reconciler` | `sonnet` | medium |

Block on the critique result before applying a tier label or requesting merge. The agent files in `.claude/agents/` carry the default model and effort; pass `model` and `effort` on the call where this table differs from the file.

### Optional assistance for reads and summaries

Handle small file reads, log filtering, and status summaries directly. Delegate substantial independent analysis when it saves time or separates necessary review from implementation. Give a helper only relevant context and a bounded deliverable. Use supported model profiles under current policy; do not infer quality from historical model claims. `haiku` is available for very light scouting and classification. It is not a routing tier.

---

## Routing Rules (apply in order — first match wins)

### Rule 1 — T1: Claude by default; Codex permitted under guardrails

Issue has label `tier:T1` → executor = **Claude** by default, escalate_to_griff = **true** (plan + merge).

**Codex is permitted for T1** when ALL of the following apply (per executor routing memory + P0 merge policy):
- Human review required before merge (no auto-merge — ever)
- Claude critique pass on the returned diff
- Domain invariant check passes (`/betting-domain`, `/pick-lifecycle`, or `/outbox-worker` as scope dictates)
- Runtime verification (`pnpm test:db` + evidence bundle, SHA-tied)
- Routed through `/dispatch` lane system (never raw `codex exec`)

P0 Runtime Hardening work follows this same Codex-with-guardrails path by default.

When choosing Claude vs Codex for a T1: prefer Claude for ambiguous scope, novel architecture, or work that requires synthesizing multiple files. Prefer Codex for bounded, mechanically-verifiable changes inside a single package even when tier is T1.

**When T1/T2 classification is ambiguous** (two interpretations are equally defensible and the choice affects behavior): pause and use extended deliberation before routing. The tier decision gates the entire lane lifecycle — under-gating (T2 when it's T1) bypasses the PM merge gate; over-gating (T1 when T2 suffices) adds unnecessary ceremony. If still ambiguous after deliberation, apply Rule 9 (Griff escalation).

### Rule 2 — Sensitive path: Claude + mandatory Griff gate

Issue touches any of these paths:

```
supabase/migrations/**
packages/contracts/src/**
packages/domain/src/**
packages/db/src/lifecycle.ts
packages/db/src/repositories.ts
packages/db/src/runtime-repositories.ts
apps/api/src/distribution-service.ts
apps/worker/**
apps/api/src/auth.ts
```

→ executor = **Claude**, escalate_to_griff = **true** (Delegation Policy Tier C).

Do not announce as a routing decision. Announce as "awaiting PM plan approval."

### Rule 3 — Codex health gate (required before any T2 Codex routing)

Before routing a T2 issue to Codex, run:

```bash
npx tsx scripts/ops/codex-health-check.ts --json
```

If `healthy: false` → executor = **Claude**, announce = **false**, log reason in dispatch report:
`Codex unavailable ({error}) — routing UTV2-### to Claude.`

If `healthy: true` → proceed to Rule 4.

### Rule 4 — T2 clear-scope: Codex via Dispatch

Issue has label `tier:T2` AND all of the following:

- Does not match any path in Rule 2
- Does not require a migration (`supabase/migrations/**`)
- Does not touch shared contracts (`packages/contracts/src/**`)
- Codex health check passed (Rule 3)

→ executor = **Codex**, announce = **false** (routing shown in dispatch Phase 6 report).

Route via `/dispatch` lane system. Do not call `codex exec` directly — that bypasses the lane manifest and file-scope lock.

### Rule 5 — T3: Claude

Issue has label `tier:T3` → executor = **Claude**, announce = **false**.

Codex is not dispatched for T3. Overhead exceeds value for bounded pure-computation work.

### Rule 6 — Failure rescue (deterministic counter, not vibes)

Track failures per `(test path | shell command)` within the current lane:

- 2× same test failure on the same code path → **Codex rescue**
- 2× same shell command error → **Codex rescue**
- 2× same edit with no forward progress → **Codex rescue**

**Announce before dispatching (mandatory):**

```
[three-brain] routing to Codex rescue — Claude failed same test 2× on {path}.
Dispatching rescue lane via /dispatch. Say "keep trying" to cancel.
```

Send to rescue lane: full failing output, what was tried, relevant file paths.
Create the rescue lane via `/dispatch`, not via raw `codex exec` — the rescue must have a manifest.

Reset the counter when: test/build passes, user changes the goal, or user says "keep trying."

### Rule 7 — Explore: codebase scans

Route to the Explore subagent when:

- "Find every place X / scan the whole repo / map all callers of Y / architecture impact"
- Cross-package impact analysis before a T1 refactor (run recon first, synthesize before presenting)
- QA Agent requests coverage gap analysis before adding surface tests
- A substantial independent investigation benefits from a separate context; file count alone is not a delegation trigger

Invoke silently via the Agent tool with `subagent_type: "Explore"`. Synthesize before presenting. Always demand `file:line` citations — reject flat summaries.

```typescript
// Standard codebase scan pattern — set breadth based on scope
Agent({
  subagent_type: "Explore",
  description: "Codebase scan: <what you're looking for>",
  prompt: "Find every place X is called/imported. Return file:line list. Be thorough — check all apps/ and packages/."
})
// breadth hint in prompt: "quick" | "medium" | "very thorough"
```

### Rule 8 — QA Agent: post-merge surface verification

After a T2 or T3 PR merges that touches any of:

```
apps/command-center/**
apps/worker/**       (UI-visible output path)
```

**Announce before running:**

```
[three-brain] triggering QA Agent — surface change in {path}. Running pnpm qa:experience.
```

Then run:

```bash
pnpm qa:experience
```

If QA Agent returns FAIL: Claude investigates. If the same surface fails 2× → apply Rule 6 (Codex rescue on the regression).

### Rule 9 — Griff escalation (always visible, always stop)

Stop and request PM presence when any of the following apply:

**Mandatory merge gates (Delegation Policy):**
- T1 plan stage — before any implementation (Tier C)
- T1 merge — after implementation, before merge (Tier C)

T2 merge is **not** a Rule 9 stop condition: per `merge-gate.yml` (ratified 2026-05-18, UTV2-979) and Delegation Policy's Tier B model, the orchestrator diff-reviews and self-approves via `gh pr review --approve` — no PM presence or PM_VERDICT required, for any executor. Escalate a T2 merge only if one of the always-escalate conditions below also applies.

**Always-escalate conditions (Delegation Policy — any one triggers):**
- Security or privacy posture change (auth, RBAC, PII, audit retention, secrets)
- Third-party integration (new API key, webhook, outbound destination, OAuth provider)
- Live DB row mutation outside the normal write path (backfill, correction, cleanup)
- Discord channel activation or new delivery target
- Member-visible behavior change (Discord, smart-form, bot commands)
- Financial or compliance logic (settlement, CLV, grading corrections, promotion thresholds)
- Dependency bump (package.json, lockfile, tsconfig, build config)
- Environment variable addition, removal, or default change
- Source-of-truth conflict (Linear state vs repo truth vs lane manifest)
- Scope ambiguity: two interpretations equally defensible and the choice affects behavior

**Announce and stop:**

```
[three-brain] escalating to Griff — {reason}. Stopping until PM responds.
```

Never route Griff escalations to Codex or the Explore subagent. Pause only work that depends on the unresolved approval. Continue other already-authorized safe work under the mission stop conditions. Reuse valid standing plan authorization; do not confuse it with a required final-head merge artifact.

---

## Codex model-profile routing (Codex lanes only, UTV2-1526)

Once a Codex lane decision resolves (Rule 1 T1-with-guardrails, Rule 4 T2 clear-scope, or
Rule 6 failure rescue), three-brain also selects a deterministic **model profile** —
never leave this to the Codex CLI's own default. Model profiles are logical names defined
in the canonical policy `docs/05_operations/policies/codex-model-routing.json`; that file
is the sole source of truth for which concrete Codex model ID and reasoning effort a
profile means. This section documents the *rules*; the mapping lives only in the policy
file — do not duplicate concrete model IDs here or anywhere else.

Selection happens strictly after executor routing, using first-match rules over objective
inputs (lane tier, package/file count touched, rescue status, verification strength):

| Condition (first match wins) | Profile |
|---|---|
| T1 only, and only when Griff's verified approval for this lane names it | `codex-astra-high` |
| Bounded recovery, such as a Rule 6 rescue: the failing test, command or edit is known, and so are the files involved | `codex-astra-low` |
| Hardest-problem lane (defined above), or complex or systemic recovery: a failed lane, an unknown root cause, or a failure spanning several files or packages | `codex-astra-medium` |
| Deep analysis or unusually demanding verification | `codex-sol-high` |
| T2 spanning several files or packages, root-cause investigation, bounded T1 already permitted under Rule 1's guardrails, or governance-tool implementation after architecture approval | `codex-sol-medium` |
| Normal clear-scope T2 with deterministic acceptance criteria, no Tier C path, no scope ambiguity | `codex-luna-medium` |
| Narrow deterministic T2 edit with straightforward verification | `codex-luna-low` |

Choose the profile the problem needs at routing. No profile requires a cheaper profile to
fail first. "Verified approval" means the mechanism defined by the policy file and
`scripts/ops/model-routing.ts`. A caller-supplied `authorized_by`/`reason` string is
self-asserted and is never proof of Griff's approval. A model-profile selection never
grants merge, scope, or tier authority by itself; it only determines which Codex
model/effort executes a lane whose executor and tier gates have already been satisfied
through the rules above. Rules 1, 2 and 9 apply to every profile.

These Codex profiles take effect when WORK-2026122305 (policy 4.0.0) is on `main`, and
WORK-2026122304, which wrote this table, merges after it. The policy file decides which
profiles are enabled. If `ops:lane-start` rejects the selected profile, stop and report
it. Do not switch to a cheaper profile to get past the check.

Pass the resolved profile to lane-start explicitly (Codex lanes only):

```bash
pnpm ops:lane-start UTV2-{number} --tier T2 --branch codex/utv2-{number}-slug \
  --lane-type <type> --executor codex-cli --model-profile codex-luna-medium \
  --files <path1> [--files <path2> ...]
```

`ops:lane-start` validates the profile against policy (enabled, permitted for this tier)
and persists the resolved decision — concrete model, reasoning effort, and policy
version — into the lane manifest's `model_routing` block. It rejects the lane if the
profile is missing, unknown, disabled, not permitted for the tier, or requires Griff's
approval and none is verified (no override flag exists to bypass this). **Claude lanes must never
receive `--model-profile`** —
`ops:lane-start` rejects it if supplied for a non-Codex executor.

`scripts/ops/codex-exec.ts` re-validates the manifest's `model_routing` against current
policy immediately before invoking `codex exec`, and passes the model and reasoning effort
explicitly — it never relies on the Codex
CLI's own default and never falls back silently. Lane manifests created before this policy
shipped simply have no `model_routing` block; `codex-exec.ts` resolves the documented
legacy default (`codex-luna-medium`) for those, with a visible warning, and records that
resolution only in that run's evidence — it never rewrites the historical manifest. Full
compatibility behavior: `docs/05_operations/LANE_MANIFEST_SPEC.md` §15.

---

## Output Format (when called by /dispatch Phase 1)

Return a one-line routing decision. For dispatchable implementation lanes, `executor`
must be one of the lane-start executor values:

```
executor: claude | codex-cli | codex-cloud
model_tier: hardest | substantial | routine
hardest_problem: true | false
model_profile: <profile-name> | null
announce: true | false
escalate_to_griff: true | false
reason: <one line>
```

`hardest_problem` is required for every lane. It is `true` only when the hardest-problem
definition above matches; name the matching condition in `reason`. It is never `true` for
bounded recovery, and it is never inferred from `model_tier` or `model_profile`.

`model_tier` is required for every implementation lane, chosen per "Model selection for
Claude lanes" above. A lane with `hardest_problem: true` is always `hardest`.
For a Codex lane it matches the profile: astra profiles are `hardest`, sol profiles
`substantial`, luna profiles `routine`.
So a bounded recovery on `codex-astra-low` returns `model_tier: hardest` with
`hardest_problem: false`, and gets no Fable planning or review.

`model_profile` is required (non-null) whenever `executor` is `codex-cli` or
`codex-cloud`, chosen per the routing table above. It must be `null` (or omitted) for
`executor: claude` — Claude lanes carry no Codex model configuration.

Explore and QA Agent are not lane-start executors. If a candidate needs Explore
or QA Agent work, return `executor: claude` and include `action: explore-scan`
or `action: qa-agent` in the reason so `/dispatch` runs that branch without
creating a malformed lane manifest.

Examples:

```
executor: codex-cli model_tier: routine      hardest_problem: false  model_profile: codex-luna-medium  announce: false  escalate: false  reason: T2 clear-scope, health OK
executor: claude    model_tier: substantial  hardest_problem: false  model_profile: null               announce: false  escalate: true   reason: T1 — Tier C, PM plan required
executor: claude    model_tier: hardest      hardest_problem: true   model_profile: null               announce: false  escalate: true   reason: T1 — new bounded context, PM plan required
executor: claude    model_tier: routine      hardest_problem: false  model_profile: null               announce: false  escalate: false  reason: Codex unavailable, fallback
executor: codex-cli model_tier: hardest      hardest_problem: true   model_profile: codex-astra-medium announce: true   escalate: false  reason: T2 — recovery after a failed lane
executor: codex-cli model_tier: hardest      hardest_problem: false  model_profile: codex-astra-low    announce: true   escalate: false  reason: failure rescue — 2× same test, bounded recovery
executor: claude    model_tier: routine      hardest_problem: false  model_profile: null               announce: false  escalate: false  reason: action: explore-scan — broad codebase scan before routing
executor: claude    model_tier: routine      hardest_problem: false  model_profile: null               announce: true   escalate: false  reason: action: qa-agent — surface regression verification required
```

---

## Announcement Protocol

**Announce (one visible line before executing) for:**
- Codex rescue (Rule 6)
- QA Agent post-merge trigger (Rule 8)
- Griff escalation (Rule 9)
- Forced review on a UTV2 sensitive path where the user may not have noticed

**Silent (no announcement) for:**
- Normal T2 Codex routing — already surfaced in `/dispatch` Phase 6 report
- Explore subagent codebase scan — Claude recon, synthesize before presenting
- T3 Claude routing — default, no announcement needed

---

## Integration with /dispatch

`/dispatch` calls this skill during **Phase 1** to determine executor per issue. Dispatch owns: lane manifest creation, Linear state update, file-scope lock, PR opening. This skill owns: choosing the executor, surfacing Griff escalations, triggering rescue.

Dispatch Phase 2.5 (Codex health check) is replaced by Rule 3 of this skill. The health check runs inside the routing decision, not as a separate phase.

---

## Integration with QA Agent

QA Agent (`apps/qa-agent/`) may invoke this skill to request:

| QA Agent need | Route |
|---|---|
| Implementation review of a surface diff | Rule 4 (Codex lane via /dispatch) |
| Broad codebase coverage map | Rule 7 (Explore silent scan) |
| Product decision on a failed assertion | Rule 9 (Griff escalation) |
| Rescue for 2× same surface failure | Rule 6 (Codex rescue via /dispatch) |

QA Agent provides: surface name, failing test or question, relevant file paths.
QA Agent does not create Codex lanes directly — it requests routing; Dispatch/Claude creates the lane.

---

## Startup Check (once per session, before first route)

```bash
npx tsx scripts/ops/codex-health-check.ts --json
```

If Codex unavailable, note once: `"Codex unavailable — T2 lanes will route to Claude until resolved."`
Do not retry every turn.

Explore subagent is native to Claude Code — no health check needed.

---

## Stay-Asleep Rules

Do NOT invoke executor routing for:

- Conversational questions, greetings, status checks
- File reads, git commands, grep, bash verification (read-only)
- Planning, brainstorming, or explaining on non-live surfaces
- Recall / memory / session state → `/system-state-loader`
- Any task another skill already owns

When uncertain: stay asleep. Under-firing is fine. Over-firing creates noise and erodes trust.
