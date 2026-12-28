# PROOF: WORK-2026122561

MERGE_SHA: pending merge

Issue: WORK-2026122561
Tier: T2
result: blocked

Verified source da16df4b4c5f65f189c51576b59d8ef5965d3a0b against main 79a1e97535330486f444a554d009434a5f0d2479. [Draft PR #2045](https://github.com/griff843/Unit-Talk-v2/pull/2045). All four implementation and test files are byte-identical to 4fc322fc91a5fdb122dd54c69920e48a6c27e89e. The approved routing commit 6282e3216 stays in history.

## Lane handoff

Codex wrote the code. Claude took over the lane at 4fc322fc9 on 2026-12-28, on the owner's instruction, and ran the current checks below. The lane record keeps executor codex-cli because Codex is the author. model-routing.json describes only the original implementation.

The lane is parked only while it waits for the owner's merge approval. Before merging it must be un-parked and synced with main, and the checks must run again on the new head.

## ASSERTIONS:

- [x] Compare quote to saved values. Only line and odds in manualOverrideFields mark edits. Preserve zero, null moneyline, game totals, unknown books and legacy partial rows.
- [x] Show age at pick creation in completed minutes. 30m59s is within threshold, 31m is stale. Invalid or future times are unknown.
- [x] Missing source quotes make no claim about manual entry. Saved quotes carry the Smart Form attribution and verification limitation.
- [x] Render the actual Pick Detail server page with synthetic metadata, intercepted reads only and no offer request.
- [ ] Full shared staging verification, operator browser proof and independent release acceptance remain outstanding.

## Independent source review

Claude PM reviewed the source-only diffs in the Unit Talk project, first from ec7824431 to 38220cf59 and then to ed4abe9fb9880600102474017214ea793e5b5aa1. The follow-up separates No line from Not recorded and falls back to the Unit Talk participant ID for side prices. PM reported no remaining required source fixes. This was text review only. The routing verdict satisfies the automated T2 check. The owner has withheld merge and deployment.

## EVIDENCE:

Run by Claude on da16df4b4c5f65f189c51576b59d8ef5965d3a0b on 2026-12-28:

```text
Focused test file: 6 tests, 6 passed, 0 failed, 0 skipped
Command Center suite: 788 tests, 788 passed, 0 failed, 0 skipped
R-level verdict: PASS (rules matched: operator-ui)
```

## Verification

- `pnpm type-check` passed.
- `pnpm --filter @unit-talk/command-center exec tsc --noEmit --incremental false` passed.
- `pnpm --filter @unit-talk/command-center exec tsx --test src/lib/saved-offer.test.tsx` passed.
- `pnpm --filter @unit-talk/command-center test` passed.
- `pnpm lint` passed.
- `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` passed.

Full `pnpm verify`, hosted CI and shared staging had not run on this source when this file was written. The page render and screenshots were not repeated. They are from Codex on feb762a9454c4421470ebaa35ee18a7c0726e8fc, with the same four files.

### Why the two earlier runs on 4fc322fc9 failed

- [Staging DB Proof 52147386000](https://github.com/griff843/Unit-Talk-v2/actions/runs/52147386000) failed in the full verification step. One live API test, in t1-proof-work-2026110705-provider-offer-reader-live.test.ts, hit its 120-second limit. The other three tests in that file passed. [PR #2060](https://github.com/griff843/Unit-Talk-v2/pull/2060) raised the limit to 300 seconds, and this source now includes it. A staging run has not yet shown that it passes here.
- [Executor Result Validator 52145650853](https://github.com/griff843/Unit-Talk-v2/actions/runs/52145650853) failed because the posted executor result names 0cfa8a92ba9594caa4fa6cce5512fc894288e6ae, not the head. A new result is needed on the final head.

## Prior verification and limitations (Codex, earlier sources)

```text
Focused test file: 6 passed, 0 failed
Command Center suite: {'pass': 788, 'fail': 0, 'skipped': 0, 'todo': 0}
Verdict: PASS
Rules matched: operator-ui
[assert-staging] REFUSED: target identity could not be resolved from its URL (host=127.0.0.1).
```

Playwright rendered the synthetic server output with compiled application CSS and browser requests blocked. This covers page content without the authenticated shell or hydration. Horizontal overflow was 0 px at 390 and 1100 px. Quote content widths equaled client widths at 314 and 1024 px. See [mobile](screenshot-mobile.png) and [desktop](screenshot-desktop.png). No live data sampled.

## Earlier commands and results

- `pnpm --filter @unit-talk/command-center exec tsx --test src/lib/saved-offer.test.tsx` passed.
- `pnpm --filter @unit-talk/command-center exec tsc --noEmit --incremental false` passed.
- `pnpm exec eslint` on the four changed source files passed.
- `pnpm exec tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD` passed.
- `pnpm verify` exited 1. Its `pnpm verify:static` phase passed, including `pnpm type-check`, `pnpm build`, `pnpm test` and Smart Form verification. During `pnpm test:live-db`, the staging identity guard rejected loopback before DB smoke. Database checks did not run. Do not waive this gate.
- [CI](https://github.com/griff843/Unit-Talk-v2/actions/runs/51816181881) passed, including both disposable DB suites, mutation and cancellation drills.
- [Staging](https://github.com/griff843/Unit-Talk-v2/actions/runs/51816509594) passed writable smoke and receipt audit. Full verification failed in UTV2-1856 at validateSearchBackedTeam for the NBA fixture. Operator browser proof did not run. See the related [team search draft](https://github.com/griff843/Unit-Talk-v2/pull/2026).
- [QA advisory](https://github.com/griff843/Unit-Talk-v2/actions/runs/51816181959) could not reach localhost port 4300. The workflow also lacked permission to comment.
- [Routing reconciliation](https://github.com/griff843/Unit-Talk-v2/pull/2045#issuecomment-8071615376) authorized the change from declared Luna to Desktop-reported gpt-6.3-astra / medium. The external observation remains unverified. The lane manifest and generated model-routing.json record that limitation.

## Merge SHA Binding

Merge SHA: pending merge
PR: #2045
