# PROOF: WORK-2026121534

MERGE_SHA: pending merge

Issue: WORK-2026121534
Tier: T1
Lane type: governance
Branch: claude/work-2026121534-sgo-free-plan-amendment
Verified source SHA: 3702a37e55aef469823c88589e68880d2d7c45ed (later commits touch only this proof directory and the lane manifest)

## Summary

The Provider Authority Lock gains Amendment A2. It allows one bounded capture on SGO's free plan, on Griff's computer. It changes one document and runs nothing.

## ASSERTIONS:

- [x] The amendment holds the marker `SGO-FREE-PLAN-CAPTURE-2026-12`.
- [x] Its limits match the caps in the reviewed capture script: 1,000 objects and 500 requests in total, 420 objects and 170 requests a night. The script is not on `main` yet, so this compares two approved patches.
- [x] It allows no production, staging, Discord, purchase or settlement use, and it expires.
- [x] The provider audit reports no more findings than `main` does.
- [x] Merging it runs nothing.

## EVIDENCE:

### The committed change is the reviewed patch

The added and removed lines of 3702a37e55aef469823c88589e68880d2d7c45ed were compared with the approved patch (sha256 `bf90f76cd93896f42685e654266ac4ccf26d855ce166ba55ebf466a2901f0c97`).

```text
commit lines match approved patch
```

### Provider audit, on main and on this change

`npx tsx scripts/audit-provider-scope.ts`, run on an export of `main` 33b2385f44c91553be1cc5366f3db7aa6f191f3e and of this change. The two reports differ only in the line numbers of six existing references in the amended document.

```text
main rc=1 lines=482
head rc=1 lines=482
FAIL: 116 active-work-drift reference(s) found.
```

The audit already fails on `main`. This change does not fix or add to that.

### Independent review

A separate session asked for three changes to the first version, then approved the final patch and order.

## Verification

Run on 3702a37e55aef469823c88589e68880d2d7c45ed in a separate copy of the repository, whose only settings file was a copy of `.env.example`.

```text
pnpm verify:static   exit 0   (tests 9130, pass 9111, fail 0, skipped 18)
```

Counts are summed over every test command in the log. `pnpm verify` and the live-database suites were not run locally.

```text
$ npx tsx scripts/ci/r-level-check.ts --base origin/main --head HEAD
Verdict: PASS
Rules matched: (none)
```

## Runtime Verification

None applies. SHA 3702a37e55aef469823c88589e68880d2d7c45ed changes one governance document and its work order. No SGO call was made. A live capture also needs the merged script, Griff's saved key and a suitable night.

## Merge SHA Binding

PR: https://github.com/griff843/Unit-Talk-v2/pull/1944
Merge SHA: pending merge
