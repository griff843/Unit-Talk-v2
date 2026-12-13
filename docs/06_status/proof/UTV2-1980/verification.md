# PROOF: UTV2-1980

MERGE_SHA: pending merge

Issue: UTV2-1980
Tier: T1
result: blocked (the real privilege-only precondition drill and the staging writable proof PASS at 5918cdf79; the 2026-12-12 drill waiver is moot; evidence.json is still withheld until the PM-approved governance lane lands: Live Schema Parity is red on main for an unrelated tooling cause, and the migration profile's empty-target case does not fit a privilege-only migration)

## ASSERTIONS:

- [x] Migration and down script are role-guarded: every role-specific REVOKE/GRANT runs only if the role exists in pg_roles; `security_invoker` and the PUBLIC revoke are unconditional; a fail-closed DO check raises if an existing role ends with wrong privileges (up: anon/authenticated none, service_role SELECT only, view security_invoker; down: all three hold ALL, no security_invoker).
- [x] Schema round-trip drill passes on scratch Postgres (run 39805611542, job 119917901417).
- [x] Live Schema Parity passed at the earlier implementation head 3877c7910 (run 39805611447, job 119917945208). At the current head it fails for the unrelated tooling cause described below.
- [x] On staging (xskgrzbteyqdufktjrjx), verbatim statements of the guarded SQL replayed in a rolled-back transaction: before/after/recovered/reapplied snapshots correct; a tamper (GRANT SELECT to anon) makes the end-state check raise (fail closed).
- [x] Fail-closed precondition drill: PASS on the privilege-only path at 5918cdf79 (migration-reversibility-gate run 49074932366, job 150956633633). The migration now carries the anchored marker `-- PRIVILEGE-ONLY-VIEW: public.v_governed_pick_performance security_invoker=true anon=none authenticated=none service_role=select` (commit 5918cdf79, its own commit), which the drill merged in #1776 (7b287649) requires.
- [x] The 2026-12-12 drill waiver (approved by griff843) is moot. Its stop condition was "the grant-only drill is on main", which #1776 met, and the real drill above replaces it. The waiver text is kept below as history only; it no longer stands in for any receipt.
  **Waiver (moot, history only)**: the legacy drill required a `FAIL-CLOSED-PRECONDITION` declaration that a migration creating no object cannot carry. The substitute evidence was the copy/tamper drill (EVIDENCE). It ended when the grant-only drill landed on main.
- [x] Writable DB proof (staging only): PASS at 5918cdf79, from the sanctioned manual producer (staging-db-proof.yml, workflow_dispatch) run 49075940749, job 150959878526, against staging only. The receipt artifact utv2-1630-db-proof-receipt-49075940749-1 (sha256 b54dfe8305b8b691405bd76d07b08d2762b4d1684958121ab107dc6661c88c06) was verified by the same run's Proof Auditor job 150967236119. The PM authorized this dispatch on 2026-12-13 as an exception to the interim no-staging rule: this is a migration lane, and since WORK-2026121111 ci.yml produces the staging receipt only on pushes to main, so no PR head can obtain it otherwise. Production was not touched, and the migration was not applied to staging by this run.
- [x] `pnpm verify` (full, including the live-DB suites) PASS against staging, in the same job 150959878526 ("Run complete repository verification against staging"), under the same PM authorization.
- [ ] Down-script presence check: NOT MET, solely because evidence.json is withheld. The down script exists and the privilege-only drill executed it (exact rollback restoration PASS). evidence.json is withheld for two named reasons, both assigned by the PM on 2026-12-13 to one governance lane:
  (1) `runtime_proof.live_schema_parity` needs a real PASS. Live Schema Parity fails on main and on every head since 2026-11-16 only because the CI Supabase CLI is unpinned (`version: latest`), so it now ships `supabase_vault` 0.3.2 while the live database has 0.3.1. No PENDING_POST_DEPLOY receipt is written, because that failure has a different cause.
  (2) `runtime_proof.precondition_drill.cases` must show "successful application on an empty scratch target" (`scripts/ops/proof-schema.ts`, `migration_empty_scratch_missing`). A privilege-only migration alters an existing view and by design fails on an empty target (the drill asserts this as a negative case), so no truthful case satisfies the clause. The governance lane makes the privilege-only drill PASS stand in for that case.

## EVIDENCE:

Staging replay (project xskgrzbteyqdufktjrjx, ci.yml idle at run time, one DO block ending in RAISE EXCEPTION so everything rolled back; post-check confirmed original ACL and no options). Statements were taken from the files programmatically (the migration file text at ca6287f23; the later commit only added a `-- lint-override` comment inside a plpgsql array line):

```
0 BEFORE:   all 3 roles = all 7 privileges ; opts=null ; acl={postgres=arwdDxtm/postgres,anon=arwdDxtm/postgres,authenticated=arwdDxtm/postgres,service_role=arwdDxtm/postgres}
1 AFTER:    anon=- ; authenticated=- ; service_role=SEL ; opts={security_invoker=true} ; acl={postgres=arwdDxtm/postgres,service_role=r/postgres}
service_role count=0 (empty staging view); anon denied; authenticated denied (permission denied for view)
2 RECOVERED: identical to BEFORE
3 REAPPLIED: identical to AFTER
NEGATIVE ok: after GRANT SELECT to anon the end-state check raised "end-state wrong: anon SELECT expected f"
```

Control-view evidence (identical view without revoke keeps full anon/authenticated ACLs) is recorded from the first staging replay of the unguarded SQL: acl={postgres=arwdDxtm/postgres,anon=arwdDxtm/postgres,authenticated=arwdDxtm/postgres,service_role=arwdDxtm/postgres}.

Reader check (static): board route, market-family-trust-service, Command Center board data, phase6 proof script and run-scoring all use the service-role client.

## Verification

Head under test: 5918cdf79524fec6842dbd0e20795e8985c85e1e. It is the PRIVILEGE-ONLY-VIEW marker commit on top of fde45bf23, a merge of main 7b287649 made through `ops:merge-wrapper git-merge-main` on 2026-12-13. Apart from the marker line, the migration and down script are byte-identical to 3877c7910. Results read from GitHub:

- migration-reversibility-gate run 49074932366:
  - Fail-closed precondition drill, job 150956633633: PASS. Output: "privilege-only-view classifier: PASS (public.v_governed_pick_performance)", then six [PASS] checks (classification; target resolves to a view; permissive pre-state; declared post-state, security option and all 21 role/privilege assertions; rollback exact restoration; up/down/up parity), "privilege-only-view-drill: PASS", "drilled 1 migration(s)". The adversarial suite passed 63 of 63 with 0 skipped. The job's built-in defence-in-depth fixture reported its expected FAIL.
  - Schema round-trip drill, job 150956633427: PASS.
  - Down-script presence check: FAIL, evidence.json not found (see above).
- ci.yml run 49074932775: verify PASS; ephemeral-db-proof (fresh install, upgrade from production schema, mutation, cancellation recovery) PASS; Writable DB proof (staging only) skipped (push to main only).
- staging-db-proof.yml run 49075940749 (workflow_dispatch, PM-authorized): writable DB proof against staging PASS (ci:db-smoke 9/9), full `pnpm verify` against staging PASS, operator browser proof PASS, receipt verified by the Proof Auditor in the same run.
- Live Schema Parity run 49074932317: FAIL. The only unauthorized finding is `extensions changed vault.supabase_vault` (expected 0.3.2 from the unpinned CLI, actual 0.3.1). Relations, columns, constraints, indexes, policies and triggers show 0 drift.
- Lane Authority Check: FAIL. `lane:check` rejects `.ops/work/UTV2-1980.md` as outside the migration lane's allowed paths. The follow-up Linear triage comment then fails with "Issue not found: UTV2-1980" (the work order is repo-authored). The check is not required; the PM put the fix in the same governance lane.
- Locally, the exported classifier on the marked files returned kind=valid for the up script and no errors for the down script.

Previous verification (implementation head 3877c7910, kept as history):

Implementation head under test: 3877c791035d1a20041f354e42cc0cb5b58cdfa4 (guard commit ca6287f23, lint-override commit 3877c7910). Results read from GitHub:

- migration-reversibility-gate run 39805611542: Schema round-trip drill PASS; Fail-closed precondition drill FAIL (declaration missing, see above); Down-script presence check FAIL (evidence.json not found).
- Live Schema Parity run 39805611447: PASS.
- On ca6287f23, CI verify failed on lint-migrations D3 (TRUNCATE privilege name inside the guard); fixed by a lint-override in 3877c7910. CI Writable DB proof (staging) passed on ca6287f23.
- Lane Authority Check: fails with `Issue not found: UTV2-1980` (non-required Linear lookup; PM item).

## Merge SHA Binding

Merge SHA: pending merge
PR: https://github.com/griff843/Unit-Talk-v2/pull/1775
