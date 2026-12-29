# Diff summary for WORK-2026121996

The only policy file changed is `docs/05_operations/PREFLIGHT_SPEC.md`. Sections 2, 3.7, 4, 15 and 17 describe the optional flag, eligibility, cache failures, reruns and environment skips. The other files register the work order, scope and verification. No runtime change. This spec must land before #1989.

## Existing discrepancies outside scope

Sections 5 and 8 disagree on prior tokens after INFRA. Existing code also permits T2 waivers for PE3 and PL4. Neither discrepancy is resolved here.

## SHA Binding

Merge SHA: 0a623e31ca7419f02361bf2e9d9aa86f1bcd3d07
PR: https://github.com/griff843/Unit-Talk-v2/pull/1990
