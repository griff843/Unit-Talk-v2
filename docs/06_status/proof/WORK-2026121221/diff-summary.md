# Diff summary: WORK-2026121221

- `packages/presentation-cards/src/resolvers.ts`: pure canonical-row resolver; admitted stored URLs stay byte-for-byte unchanged, dead NHL host counts as absent, stored NHL/ESPN ids generate official URLs, identity mismatch refuses, name-only candidates remain review-only without a URL. Every URL passes the existing required rights-policy gate.
- `packages/presentation-cards/src/art-coverage.ts`: offline JSON projection parser and deterministic totals by sport, participant type and both; dead-host absence and review proposals are explicit. Resolved means a URL candidate, not a successfully fetched image.
- `packages/presentation-cards/src/index.ts`: exports only.
- `scripts/presentation/art-coverage-dry-run.ts`: requires `--input`, `--rights-policy` and `--out`; local file input/output only, no DB client or fetch.
- Two new test files exercise resolution, refusal, report grouping, CLI failures/output and integration with the unchanged fetch/cache validator and designed no-art template.

## Work-order correction

PM ruling, 2026-12-13, session `local_0f8e6ca3`: scope item 2 misdescribed the existing validator. Its actual contract is any 2xx response, decoded minimum dimension 64px, PNG/JPEG/WebP magic bytes, size cap and sha256. `asset.ts` and `asset.test.ts` remain unchanged. A new integration test explicitly accepts a 201 response through that existing validator.

## JSON input projection for Claude's SELECT-only export

The input is an array of canonical rows, with provider IDs encoded as strings:

```json
[
  {
    "canonicalId": "canonical-row-id",
    "sport": "NHL",
    "league": "NHL",
    "participantType": "player",
    "providerIds": { "nhl": "8478402" },
    "storedArtUrl": "https://cms.nhl.bamgrid.com/old.png",
    "artParticipantId": "canonical-row-id"
  }
]
```

`participantType` is `team`, `player` or `fighter`. Canonical MMA rows use `player` (the baseline schema permits player/team/league/event); the resolver supports both `player` and an explicit `fighter` projection for MMA headshots. Optional values must be omitted rather than null. `providerIds` may contain `nhl` and/or `espn`, copied only from stored mappings on the same canonical row. `league` overrides sport for URL routing. NCAAF/NCAAB use ESPN's `ncaa` team-logo path. Optional `artParticipantId`, when supplied by an art projection, must match `canonicalId`. A supplied `nameOnlyCandidate: {provider, providerId, name}` can only appear in the report's review list, never as bound art.

```sh
pnpm exec tsx scripts/presentation/art-coverage-dry-run.ts --input rows.json --rights-policy owner-accepted --out report.json
```

This CLI invocation is for Claude's authorized production read-only evidence step. Codex tested it with synthetic local rows through the presentation test suite, and performed no production query or image-network request.

## Pending acceptance

Claude must commit exact production SELECT query text, public participant input and per-sport report, then accept the exact head. The subsequent Codex exact-head review, PM approval, governed merge and post-merge lane finalization remain pending. This proof does not attest READY_FOR_REVIEW or truth-check success.

## SHA Binding

Merge SHA: 8647d11ee5b6f9f8d651aeba6e375e4984302bb8
PR: pending draft creation
