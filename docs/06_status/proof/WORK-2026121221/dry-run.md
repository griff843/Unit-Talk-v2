# WORK-2026121221 production art-coverage dry-run (read-only)

MERGE_SHA: pending merge

Run 2026-12-13 by Claude (orchestrator), not by the Codex executor. It used the Supabase connector against the **production** project `zfzdnfwdarxucxtaojxm`, under the PM limits of 2026-12-13:
- SELECT-only;
- public team and player participant rows only, with no user, capper, pick or submission data;
- no writes;
- no credentials moved, and none placed in any worktree;
- the lane's own offline CLI run locally on the resulting JSON.

## Files

| File | What it is |
|---|---|
| `dry-run-input.json` | The exact JSON array the CLI consumed: 1,928 rows in the `parseArtParticipants` projection shape. |
| `dry-run-build-input.py` | The deterministic transform from query 3's output, plus query 2's per-class representative URLs, to `dry-run-input.json`. |
| `dry-run-report-owner-accepted.json` | CLI output, `--rights-policy owner-accepted`. |
| `dry-run-report-documented-only.json` | CLI output, `--rights-policy documented-only`. |

The CLI command, run in the lane worktree:

```text
npx tsx scripts/presentation/art-coverage-dry-run.ts --input dry-run-input.json --rights-policy <policy> --out dry-run-report-<policy>.json
```

The same run also confirmed refusals: with no `--rights-policy`, the CLI prints "Invalid rightsPolicy" and exits 1. `--rights-policy bogus` exits 1.

## Queries (verbatim, in the order run)

**1. Which metadata keys exist.** This measured whether any provider-id mapping is stored:

```sql
SELECT participant_type, coalesce(league, sport) AS lg, k AS metadata_key, count(*) AS n
FROM participants p, LATERAL jsonb_object_keys(p.metadata) AS k
WHERE participant_type IN ('team','player','fighter')
GROUP BY 1,2,3 ORDER BY 1,2,4 DESC;
```

Result: no ESPN or NHL provider-id key exists on any participant row. The only art keys are `headshot_url` (players) and `logo_url` (teams).

**2. Equivalence classes and a representative URL per class:**

```sql
WITH r AS (
  SELECT p.id, upper(coalesce(p.league, p.sport)) sport, p.participant_type t,
    nullif(CASE WHEN p.participant_type='team' THEN p.metadata->>'logo_url' ELSE p.metadata->>'headshot_url' END,'') url
  FROM participants p WHERE p.participant_type IN ('team','player','fighter') AND coalesce(p.league,p.sport) IS NOT NULL)
SELECT sport, t, substring(url from '^([a-z]+://[^/]*)') origin, count(*) n, min(url) sample_url
FROM r GROUP BY 1,2,3 ORDER BY 1,2,3;
```

**3. Canonical row ids per class:**

```sql
WITH r AS (
  SELECT p.id, upper(coalesce(p.league, p.sport)) sport, p.participant_type t,
    nullif(CASE WHEN p.participant_type='team' THEN p.metadata->>'logo_url' ELSE p.metadata->>'headshot_url' END,'') url
  FROM participants p WHERE p.participant_type IN ('team','player','fighter') AND coalesce(p.league,p.sport) IS NOT NULL)
SELECT sport||'|'||t||'|'||coalesce(substring(url from '^([a-z]+://[^/]*)'),'') k, string_agg(replace(id::text,'-',''), ',' ORDER BY id) ids
FROM r GROUP BY 1 ORDER BY 1;
```

## Projection and its one normalization

Each row in the input has:
- `canonicalId`: the real participant id;
- `sport` and `league`: `upper(coalesce(league, sport))`;
- `participantType`;
- `storedArtUrl`, where the row stores one.

`providerIds` is omitted on every row, because production stores none (query 1).

**URL normalization.** `storedArtUrl` is set to its class's representative URL (query 2's `min(url)`), not to each row's own URL. This keeps the evidence small enough to produce through the connector. The resolver's outcome for a stored URL depends only on the URL's protocol, credentials, port and hostname:
- `isDeadArtUrl` compares the hostname;
- `admittedUrl` calls `allowedMediaUrl`, which checks protocol, credentials, port and the host allowlist (`packages/domain/src/discord-presentation.ts`), and then looks up `ART_REGISTRY[hostname]`.

Every row in a class shares that origin, so per-row outcomes are identical to using each row's own URL. Class sizes from query 2 equal the per-class row counts in the input. Total: 1,928.

## Result (resolution only; no image fetch or validation was run)

**`valid-stored` is the resolver's status name, not an image check.** It means the row stores a URL on an admitted host: a stored URL *candidate*. No image was fetched, decoded or validated in this dry-run, and the input uses one representative URL per class. The 1,299 is therefore not validated image coverage; some of those URLs may be dead, generic or undersized, and would fall back to the no-art layout at render time.

| Sport | Type | Rows | owner-accepted | documented-only |
|---|---|---|---|---|
| MLB | player | 951 | 949 valid-stored, 2 unresolvable | 951 unresolvable |
| MLB | team | 30 | 30 valid-stored | 30 unresolvable |
| NBA | player | 254 | 227 valid-stored, 27 unresolvable | 254 unresolvable |
| NBA | team | 30 | 29 valid-stored, 1 unresolvable | 30 unresolvable |
| NCAAF | team | 266 | 266 unresolvable | 266 unresolvable |
| NFL | team | 32 | 32 valid-stored | 32 unresolvable |
| NHL | player | 318 | 318 unresolvable (all dead-host, counted as absent) | 318 unresolvable |
| NHL | team | 32 | 32 valid-stored | 32 unresolvable |
| WNBA | team | 15 | 15 unresolvable | 15 unresolvable |
| **Total** | | **1,928** | **1,299 valid-stored, 0 resolved, 629 unresolvable, 0 proposed-for-review** | **1,928 unresolvable** |

## What this shows

The resolvers resolve **0** production rows today. This is not a resolver defect. Production stores no provider-id mapping, and the work order forbids deriving one from names, selection text or anything other than a stored mapping.

The 629 rows with no usable stored URL candidate (318 NHL players, 266 NCAAF teams, 15 WNBA teams, 30 others) can gain an official URL candidate only once provider ids or admitted URLs are persisted on canonical rows. That persistence is out of scope here. It is a data-canonical change, and production participant writes and backfill are Griff's call.

There are no MMA participants in production.

26 of the NBA player rows carry `proofIssue` metadata (proof fixtures). None stores a headshot URL, so they account for 26 of the 27 unresolvable NBA players. (Corrected 2026-12-15: this line previously said they were counted as stored. The totals are unchanged.) Query, SELECT-only:

```sql
SELECT (metadata ? 'proofIssue') AS proof_row, (nullif(metadata->>'headshot_url','') IS NOT NULL) AS has_headshot, count(*) n
FROM participants WHERE participant_type='player' AND upper(coalesce(league,sport))='NBA' GROUP BY 1,2 ORDER BY 1,2;
```

Result: proof rows 26 without a headshot; other rows 227 with and 1 without.
