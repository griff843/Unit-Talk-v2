# Diff summary: WORK-2026121998

- Removed `.github/workflows/cc-discord-off.yml` and its SSH submission job. Added `.github/workflows/cc-image.yml` for manual, main-only single-image publication with signed provenance.
- `deploy/cc-host.py` authenticates owner requests, enforces time and replay limits, verifies local provenance and reads independent observations.
- `deploy/cc-release.py` enforces split history, rollback and reconciliation. `deploy/cc-request.py` drafts and packs unsigned inputs and existing signatures locally.
- `scripts/ci/cc-discord-off.test.ts` and `scripts/ci/cc-release-test.py` exercise synthetic transactions, competing writers, failures and the build contract.
- `docs/05_operations/CC_RELEASE_RUNBOOK.md` describes operator boundaries and recovery. The reviewed work order, generated sync and lane records, and WORK-2026121998 proof record the scope and results.

## SHA Binding

Source: 31e6c79acc72462dc01f25f470e9ebb4eb36e7e1
Merge SHA: pending merge
PR: #1991
