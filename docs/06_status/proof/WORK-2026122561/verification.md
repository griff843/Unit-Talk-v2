# PROOF: WORK-2026122561

MERGE_SHA: pending merge

Issue: WORK-2026122561
Tier: T2
result: blocked

Verified source feb762a9454c4421470ebaa35ee18a7c0726e8fc against main 5e2876da303c23c58158d9e807e88665feccaaec. [Draft PR #2045](https://github.com/griff843/Unit-Talk-v2/pull/2045). All four implementation and test hashes match the previously reviewed source. The refresh includes #2050 and retains the approved routing commit 6282e3216.

## ASSERTIONS:

- [x] Compare quote to saved values. Only line and odds in manualOverrideFields mark edits. Preserve zero, null moneyline, game totals, unknown books and legacy partial rows.
- [x] Show age at pick creation in completed minutes. 30m59s is within threshold, 31m is stale. Invalid or future times are unknown.
- [x] Missing source quotes make no claim about manual entry. Saved quotes carry the Smart Form attribution and verification limitation.
- [x] Render the actual Pick Detail server page with synthetic metadata, intercepted reads only and no offer request.
- [ ] Full shared staging verification, operator browser proof and independent release acceptance remain outstanding.

## Independent source review

Claude PM reviewed the source-only diffs in the Unit Talk project, first from ec7824431 to 38220cf59 and then to ed4abe9fb9880600102474017214ea793e5b5aa1. The follow-up separates No line from Not recorded and falls back to the Unit Talk participant ID for side prices. PM reported no remaining required source fixes. This was text review only. The routing verdict satisfies the automated T2 check. The owner has withheld merge and deployment.

## EVIDENCE:

Source CI run 52144075095 and the attached desktop and mobile screenshots cover the refreshed source.

## Verification

[Source CI](https://github.com/griff843/Unit-Talk-v2/actions/runs/52144075095) passed static verification, Command Center tests and all four disposable database jobs. The package-scoped six tests and R-level check passed locally. The refreshed synthetic page was rendered in Chromium at both widths with network requests blocked. The earlier shared staging failure belongs to the previous base. Full staging verification is pending at proof creation. The separate [QA advisory](https://github.com/griff843/Unit-Talk-v2/actions/runs/52144074946) failed to post its comment (HTTP 403).

## Prior verification and limitations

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
