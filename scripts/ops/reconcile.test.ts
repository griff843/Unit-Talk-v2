import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  reconcileManifest,
  selectReconcilableManifestEntries,
  selectReconcilableManifests,
} from './reconcile.js';
import { readAllManifestEntries, writeJsonFile, type LaneManifest } from './shared.js';

const STALE_MS = 4 * 60 * 60 * 1000;
const STRANDED_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-05-17T12:00:00.000Z');

function classifyAge(ageMs: number): 'clean' | 'stale' | 'stranded' {
  if (ageMs > STRANDED_MS) return 'stranded';
  if (ageMs > STALE_MS) return 'stale';
  return 'clean';
}

function manifestWithHeartbeat(heartbeatAt: string): LaneManifest {
  return {
    schema_version: 1,
    issue_id: 'UTV2-1003',
    lane_type: 'codex-cli',
    executor: 'codex-cli',
    tier: 'T3',
    worktree_path: 'C:/Dev/Unit-Talk-v2-main',
    branch: 'codex/utv2-1003-opsreconcile-dry-run-default',
    base_branch: 'main',
    commit_sha: null,
    pr_url: null,
    files_changed: [],
    file_scope_lock: ['scripts/ops/reconcile.ts'],
    expected_proof_paths: [],
    status: 'in_progress',
    started_at: '2026-05-17T10:00:00.000Z',
    heartbeat_at: heartbeatAt,
    closed_at: null,
    blocked_by: [],
    preflight_token: 'test-token',
    created_by: 'codex-cli',
    truth_check_history: [],
    reopen_history: [],
  };
}

test('ops:reconcile threshold logic classifies fresh heartbeat as clean', () => {
  assert.equal(classifyAge(1 * 60 * 60 * 1000), 'clean');
});

test('ops:reconcile threshold logic classifies 4h+ as stale', () => {
  assert.equal(classifyAge(5 * 60 * 60 * 1000), 'stale');
});

test('ops:reconcile threshold logic classifies 24h+ as stranded', () => {
  assert.equal(classifyAge(25 * 60 * 60 * 1000), 'stranded');
});

test('ops:reconcile threshold boundary just under stale threshold is clean', () => {
  assert.equal(classifyAge(STALE_MS - 1), 'clean');
});

test('ops:reconcile threshold boundary just over stale threshold is stale', () => {
  assert.equal(classifyAge(STALE_MS + 1), 'stale');
});

test('ops:reconcile threshold boundary just over stranded threshold is stranded', () => {
  assert.equal(classifyAge(STRANDED_MS + 1), 'stranded');
});

test('ops:reconcile default dry-run does not write stranded manifest changes', () => {
  let writes = 0;
  const entry = reconcileManifest(manifestWithHeartbeat('2026-05-16T10:00:00.000Z'), {
    apply: false,
    now: NOW,
    branchExists: () => true,
    resolveMergedPr: () => null,
    writeManifest: () => {
      writes += 1;
    },
  });

  assert.equal(entry.verdict, 'stranded');
  assert.equal(entry.action_taken, 'DRY-RUN - WOULD status -> blocked, truth_check_history appended');
  assert.equal(entry.planned_mutation, 'status -> blocked, truth_check_history appended');
  assert.equal(writes, 0);
});

test('ops:reconcile --apply writes stranded manifest changes', () => {
  let written: LaneManifest | null = null;
  const entry = reconcileManifest(manifestWithHeartbeat('2026-05-16T10:00:00.000Z'), {
    apply: true,
    now: NOW,
    branchExists: () => true,
    resolveMergedPr: () => null,
    writeManifest: (manifest) => {
      written = manifest;
    },
  });

  assert.equal(entry.verdict, 'stranded');
  assert.equal(entry.action_taken, 'status -> blocked, truth_check_history appended');
  assert.equal(written?.status, 'blocked');
  assert.equal(written?.truth_check_history.length, 1);
});


// ── UTV2-1613: automatic ghost-lock release ───────────────────────────────────

const MERGE_SHA = '965872d378caa3e88ef4987f8bbb0bab0214856e';
const PR_URL = 'https://github.com/griff843/Unit-Talk-v2/pull/1322';

function ghostManifest(status: LaneManifest['status']): LaneManifest {
  return {
    ...manifestWithHeartbeat('2026-05-17T11:30:00.000Z'),
    issue_id: 'UTV2-1553',
    branch: 'claude/utv2-1553-release-merged-lane-lock',
    status,
    file_scope_lock: ['docs/06_status/lanes/UTV2-1553.json', 'package.json'],
  };
}

test('UTV2-1613: an active manifest whose PR is merged is reconciled to merged and releases its locks', () => {
  let written: LaneManifest | null = null;
  const entry = reconcileManifest(ghostManifest('started'), {
    apply: true,
    now: NOW,
    branchExists: () => true,
    resolveMergedPr: () => ({ url: PR_URL, mergeSha: MERGE_SHA }),
    writeManifest: (manifest) => {
      written = manifest;
    },
  });

  assert.equal(entry.verdict, 'ghost_merged');
  const result = written as LaneManifest | null;
  assert.equal(result?.status, 'merged');
  assert.equal(result?.commit_sha, MERGE_SHA);
  assert.equal(result?.pr_url, PR_URL);
  // `merged` is outside ACTIVE_LOCK_STATUSES and the file-scope guard's
  // LOCK_CONFLICT_STATUSES, which is what actually releases the ghost lock.
  assert.notEqual(result?.status, 'started');
});

test('UTV2-1613: ghost reconciliation stops at merged and never certifies done', () => {
  let written: LaneManifest | null = null;
  reconcileManifest(ghostManifest('in_review'), {
    apply: true,
    now: NOW,
    branchExists: () => true,
    resolveMergedPr: () => ({ url: PR_URL, mergeSha: MERGE_SHA }),
    writeManifest: (manifest) => {
      written = manifest;
    },
  });

  const result = written as LaneManifest | null;
  assert.notEqual(result?.status, 'done', 'done is a governance verdict this reconciler never grants');
  assert.equal(result?.closed_at, null);
});

test('UTV2-1613: ghost reconciliation records a canonical fail entry, never a pass', () => {
  let written: LaneManifest | null = null;
  reconcileManifest(ghostManifest('started'), {
    apply: true,
    now: NOW,
    branchExists: () => true,
    resolveMergedPr: () => ({ url: PR_URL, mergeSha: MERGE_SHA }),
    writeManifest: (manifest) => {
      written = manifest;
    },
  });

  const result = written as LaneManifest | null;
  const history = result?.truth_check_history ?? [];
  assert.equal(history.length, 1);
  assert.equal(history[0]?.verdict, 'fail');
  assert.equal(history[0]?.runner, 'ops:reconcile');
  assert.equal(history[0]?.merge_sha, MERGE_SHA);
  assert.match(history[0]?.failures[0] ?? '', /ghost lane/);
  assert.match(history[0]?.failures[0] ?? '', /NOT closed/);
});

test('UTV2-1613: ghost reconciliation is a dry-run no-op without --apply', () => {
  let writes = 0;
  const entry = reconcileManifest(ghostManifest('started'), {
    apply: false,
    now: NOW,
    branchExists: () => true,
    resolveMergedPr: () => ({ url: PR_URL, mergeSha: MERGE_SHA }),
    writeManifest: () => {
      writes += 1;
    },
  });

  assert.equal(entry.verdict, 'ghost_merged');
  assert.match(entry.action_taken, /^DRY-RUN - WOULD/);
  assert.equal(writes, 0);
});

test('UTV2-1613: ghost detection outranks the orphaned-branch verdict', () => {
  // A merged lane's branch is normally deleted afterwards. Before this change
  // the deleted branch made the lane "orphaned — manual close required", which
  // logged it forever and never released its locks.
  const entry = reconcileManifest(ghostManifest('started'), {
    apply: false,
    now: NOW,
    branchExists: () => false,
    resolveMergedPr: () => ({ url: PR_URL, mergeSha: MERGE_SHA }),
    writeManifest: () => {},
  });
  assert.equal(entry.verdict, 'ghost_merged');
});

test('UTV2-1613: an unresolvable or non-merged PR is never treated as a ghost', () => {
  for (const resolver of [
    () => null,
    () => ({ url: PR_URL, mergeSha: null }),
  ] as const) {
    const entry = reconcileManifest(ghostManifest('started'), {
      apply: false,
      now: NOW,
      branchExists: () => true,
      resolveMergedPr: resolver,
      writeManifest: () => {},
    });
    assert.notEqual(entry.verdict, 'ghost_merged');
  }
});

test('UTV2-1613 adversarial review fix: a reopened lane is never eligible for the ghost rule', () => {
  // A manifest reaches `reopened` only when ops:truth-check detects a genuine
  // regression on a previously-done lane -- it therefore already has a merged
  // pr_url from its first close, and would otherwise deterministically match
  // this ghost rule. Silently rewriting it back to a generic `merged` status
  // on an unattended schedule would erase the "needs urgent re-verification"
  // signal with no human in the loop. `reopened` is in ACTIVE_LOCK_STATUSES
  // (so it still gets ordinary stale/stranded heartbeat handling) but must
  // never be ghost-eligible.
  let resolveCalled = false;
  const entry = reconcileManifest(ghostManifest('reopened'), {
    apply: true,
    now: NOW,
    branchExists: () => true,
    resolveMergedPr: () => {
      resolveCalled = true;
      return { url: PR_URL, mergeSha: MERGE_SHA };
    },
    writeManifest: () => {
      throw new Error('a reopened lane must never be written by the ghost rule');
    },
  });

  assert.strictEqual(resolveCalled, false, 'resolveMergedPr must not even be called for reopened');
  assert.notEqual(entry.verdict, 'ghost_merged');
});


// ── UTV2-1619: reconcile candidate selection ─────────────────────────────────
//
// The scheduled reconciler is an unattended writer to `main`. What it may
// TOUCH matters as much as what it decides once it has: a candidate filter
// that admits terminal lanes turns a maintenance job into a corruption job.
// These lock the selection boundary itself, not the verdicts downstream.

function manifestWithStatus(issueId: string, status: LaneManifest['status']): LaneManifest {
  return { ...manifestWithHeartbeat('2026-05-16T10:00:00.000Z'), issue_id: issueId, status };
}

// `closed` is not a member of LaneManifestStatus -- it is a legacy on-disk
// value on 28 manifests written before the enum existed. The cast is the
// point of the test: reconcile reads real files, and real files carry values
// the type says are impossible.
const LEGACY_CLOSED = 'closed' as LaneManifest['status'];

test('UTV2-1619: a merged lane is never a reconcile candidate', () => {
  const selected = selectReconcilableManifests([manifestWithStatus('UTV2-1001', 'merged')]);
  assert.deepEqual(selected, [], 'merged is terminal — it must stay merged');
});

test('UTV2-1619: a done lane is never a reconcile candidate', () => {
  const selected = selectReconcilableManifests([manifestWithStatus('UTV2-1002', 'done')]);
  assert.deepEqual(selected, [], 'done is terminal — it must stay done');
});

test('UTV2-1619: legacy `closed` manifests are never reconciled into blocked', () => {
  // The regression this lane exists for. Under the old two-value denylist
  // these fell through as "active", were classified stranded on a ~3-month-old
  // heartbeat, and would have been rewritten to `blocked` -- a status that
  // consumes both total and type capacity.
  const closed = [
    manifestWithStatus('UTV2-619', LEGACY_CLOSED),
    manifestWithStatus('UTV2-1017', LEGACY_CLOSED),
    manifestWithStatus('UTV2-1043', LEGACY_CLOSED),
  ];

  assert.deepEqual(selectReconcilableManifests(closed), [], 'legacy closed must never be selected');

  // And prove the consequence, not just the filter: were one to reach
  // reconcileManifest it WOULD be mutated. The filter is the only thing
  // standing between dead history and a capacity-consuming rewrite.
  let written: LaneManifest | null = null;
  const entry = reconcileManifest(closed[0]!, {
    apply: true,
    now: NOW,
    branchExists: () => true,
    resolveMergedPr: () => null,
    writeManifest: (manifest) => {
      written = manifest;
    },
  });
  assert.equal(entry.verdict, 'stranded');
  assert.equal(written?.status, 'blocked');
});

test('UTV2-1619: every terminal status is excluded, not just done and merged', () => {
  const terminal: Array<LaneManifest['status']> = [
    'merged',
    'done',
    'failed',
    'superseded',
    'cancelled',
  ];
  for (const status of terminal) {
    assert.deepEqual(
      selectReconcilableManifests([manifestWithStatus('UTV2-1004', status)]),
      [],
      `${status} is terminal and must never be a reconcile candidate`,
    );
  }
});

test('UTV2-1619: an unrecognised status fails closed rather than being swept', () => {
  const unknown = 'archived_by_some_future_writer' as LaneManifest['status'];
  assert.deepEqual(
    selectReconcilableManifests([manifestWithStatus('UTV2-1005', unknown)]),
    [],
    'an allowlist must exclude what it does not recognise',
  );
});

test('UTV2-1619: genuinely active lanes remain candidates and are left untouched when healthy', () => {
  const active: Array<LaneManifest['status']> = [
    'started',
    'in_progress',
    'in_review',
    'blocked',
    'parked',
    'reopened',
  ];
  for (const status of active) {
    assert.equal(
      selectReconcilableManifests([manifestWithStatus('UTV2-1006', status)]).length,
      1,
      `${status} is active and must remain visible to reconcile`,
    );
  }

  // Selected is not the same as mutated: a healthy active lane with a fresh
  // heartbeat and no merged PR is `clean` and never written.
  const healthy = { ...manifestWithHeartbeat('2026-05-17T11:30:00.000Z'), status: 'in_progress' as const };
  const entry = reconcileManifest(healthy, {
    apply: true,
    now: NOW,
    branchExists: () => true,
    resolveMergedPr: () => null,
    writeManifest: () => {
      throw new Error('a healthy active lane must never be written');
    },
  });
  assert.equal(entry.verdict, 'clean');
  assert.equal(entry.planned_mutation, null);
});

test('UTV2-1619: --issue narrows the candidate set to exactly the named lanes', () => {
  const manifests = [
    manifestWithStatus('UTV2-1627', 'in_review'),
    manifestWithStatus('UTV2-1684', 'started'),
    manifestWithStatus('UTV2-1398', 'started'),
    manifestWithStatus('UTV2-619', LEGACY_CLOSED),
  ];

  const selected = selectReconcilableManifests(manifests, new Set(['UTV2-1627', 'UTV2-1684']));
  assert.deepEqual(
    selected.map((m) => m.issue_id),
    ['UTV2-1627', 'UTV2-1684'],
    'targeted reconciliation must not touch unrelated lanes',
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// UTV2-1756: end-to-end reproduction and closure of the `a67a6a59` clobber.
//
// The fixture is the real arrangement on `main`: two manifests carrying
// `issue_id: "UTV2-1512"`, one at the root (terminal `superseded`, ratified by
// PR #1448) and one under `parked/` (active `blocked`, heartbeat seven weeks
// stale). Only the parked copy is a reconcile candidate — UTV2-1619's
// allowlist saw to that, and it worked. The defect was never in the selection;
// it was that the selected record's content was written to a destination
// derived from the issue ID, which resolved to the root file.
//
// The three arms below are a mutation-test triple, not three restatements of
// the same assertion. Arm A is the fixed behaviour. Arm B removes ONLY path
// fidelity and shows the guard still refuses. Arm C removes BOTH and shows the
// root manifest is clobbered exactly as it was on 2026-08-27 — which is what
// makes arms A and B load-bearing rather than vacuous.
// ─────────────────────────────────────────────────────────────────────────────

const STRANDED_HEARTBEAT = '2026-05-16T00:00:00.000Z'; // > 24h before NOW

function duplicateManifestFixture(label: string): {
  dir: string;
  rootPath: string;
  parkedPath: string;
  rootBefore: string;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `utv2-1756-e2e-${label}-`));
  fs.mkdirSync(path.join(dir, 'parked'), { recursive: true });

  const rootPath = path.join(dir, 'UTV2-1512.json');
  const parkedPath = path.join(dir, 'parked', 'UTV2-1512.json');

  writeJsonFile(rootPath, {
    ...manifestWithStatus('UTV2-1512', 'superseded'),
    heartbeat_at: '2026-05-17T11:59:00.000Z',
  });
  writeJsonFile(parkedPath, {
    ...manifestWithStatus('UTV2-1512', 'blocked'),
    heartbeat_at: STRANDED_HEARTBEAT,
  });

  return { dir, rootPath, parkedPath, rootBefore: fs.readFileSync(rootPath, 'utf8') };
}

function reconcileCandidate(dir: string): { manifest: LaneManifest; path: string } {
  const candidates = selectReconcilableManifestEntries(readAllManifestEntries(dir));
  assert.strictEqual(
    candidates.length,
    1,
    'exactly one of the two duplicates is active; the superseded root must never be a candidate',
  );
  const [candidate] = candidates;
  assert.ok(candidate.path.includes('parked'), 'the candidate must be the parked copy');
  return { manifest: candidate.manifest, path: candidate.path };
}

test('UTV2-1756 ARM A: reconcile writes the parked copy it read and leaves the root manifest untouched', () => {
  const { dir, rootPath, parkedPath, rootBefore } = duplicateManifestFixture('fixed');
  const candidate = reconcileCandidate(dir);

  const entry = reconcileManifest(candidate.manifest, {
    apply: true,
    now: NOW,
    manifestPath: candidate.path,
    branchExists: () => true,
    resolveMergedPr: () => null,
  });

  assert.strictEqual(entry.verdict, 'stranded');
  assert.notStrictEqual(entry.refused, true, 'a same-status write to its own file must not be refused');
  assert.ok(entry.manifest_path?.endsWith(path.join('parked', 'UTV2-1512.json').replace(/\\/g, '/')));

  const parkedAfter = JSON.parse(fs.readFileSync(parkedPath, 'utf8'));
  assert.strictEqual(parkedAfter.status, 'blocked');
  assert.strictEqual(
    parkedAfter.truth_check_history.length,
    candidate.manifest.truth_check_history.length + 1,
    'the parked copy is the record that was reconciled, so it is the record that gains the history entry',
  );

  assert.strictEqual(
    fs.readFileSync(rootPath, 'utf8'),
    rootBefore,
    'the ratified root manifest must be byte-identical — it was never the write destination',
  );
});

test('UTV2-1756 ARM B: with path fidelity removed, the guard still refuses to rewrite the terminal root', () => {
  const { dir, rootPath, parkedPath, rootBefore } = duplicateManifestFixture('guard-only');
  const parkedBefore = fs.readFileSync(parkedPath, 'utf8');
  const candidate = reconcileCandidate(dir);

  // Exactly the pre-fix behaviour: the parked record's content, aimed at the
  // issue-ID-derived root path.
  const entry = reconcileManifest(candidate.manifest, {
    apply: true,
    now: NOW,
    manifestPath: rootPath,
    branchExists: () => true,
    resolveMergedPr: () => null,
  });

  assert.strictEqual(entry.verdict, 'stranded', 'the classification is unchanged — the lane really is stranded');
  assert.strictEqual(entry.refused, true, 'the write must be refused, not silently applied');
  assert.match(String(entry.refusal_reason), /cannot transition to "blocked"/);
  assert.match(entry.action_taken, /^REFUSED/);

  assert.strictEqual(fs.readFileSync(rootPath, 'utf8'), rootBefore, 'root must be untouched');
  assert.strictEqual(fs.readFileSync(parkedPath, 'utf8'), parkedBefore, 'a refused write writes nothing at all');
});

test('UTV2-1756 ARM C: with both defences removed the root manifest is clobbered, reproducing a67a6a59', () => {
  // Inversion control. If this arm ever stops clobbering, arms A and B are no
  // longer proving anything: the fixture, not the fix, would be doing the work.
  const { dir, rootPath, rootBefore } = duplicateManifestFixture('unprotected');
  const candidate = reconcileCandidate(dir);

  const entry = reconcileManifest(candidate.manifest, {
    apply: true,
    now: NOW,
    manifestPath: rootPath,
    branchExists: () => true,
    resolveMergedPr: () => null,
    // The pre-UTV2-1756 writer: raw fs, no identity check, no transition check.
    writeManifest: (manifest, filePath) =>
      fs.writeFileSync(filePath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
  });

  assert.notStrictEqual(entry.refused, true, 'the unguarded writer must not refuse — that is the point');

  const rootAfter = JSON.parse(fs.readFileSync(rootPath, 'utf8'));
  assert.strictEqual(
    rootAfter.status,
    'blocked',
    'unprotected, a ratified `superseded` is reverted to `blocked` — the exact a67a6a59 regression',
  );
  assert.strictEqual(rootAfter.heartbeat_at, STRANDED_HEARTBEAT, 'and heartbeat_at is rolled backwards');
  assert.notStrictEqual(fs.readFileSync(rootPath, 'utf8'), rootBefore);
});

test('UTV2-1756: selectReconcilableManifestEntries applies the same policy as selectReconcilableManifests', () => {
  // The two selectors must never carry divergent definitions of "active" —
  // duplicated authority over one invariant is the failure class this lane
  // exists to close, and reintroducing it here would be self-defeating.
  const manifests = [
    manifestWithStatus('UTV2-1512', 'superseded'),
    manifestWithStatus('UTV2-1627', 'in_review'),
    manifestWithStatus('UTV2-1684', 'started'),
    manifestWithStatus('UTV2-619', LEGACY_CLOSED),
  ];
  const entries = manifests.map((manifest, index) => ({ path: `/tmp/fixture-${index}.json`, manifest }));

  assert.deepEqual(
    selectReconcilableManifestEntries(entries).map((entry) => entry.manifest.issue_id),
    selectReconcilableManifests(manifests).map((manifest) => manifest.issue_id),
  );
  assert.deepEqual(
    selectReconcilableManifestEntries(entries, new Set(['UTV2-1684'])).map((entry) => entry.path),
    ['/tmp/fixture-2.json'],
    'the issue filter must narrow entries exactly as it narrows manifests',
  );
});

// UTV2-1756: an operational write failure must never be laundered into a
// "refused" entry and a successful-looking run.
//
// applyManifestWrite converts a refusal into a recorded outcome so one
// protected manifest cannot abort a sweep of fourteen. That is only safe if it
// distinguishes the guard's deliberate policy refusal from the disk being
// full. A bare catch does not, and a scheduled job that cannot fail is not
// evidence of anything.
test('UTV2-1756 WRITE-FAILURE: a policy refusal is recorded, an operational failure propagates', () => {
  const { dir, rootPath, parkedPath } = duplicateManifestFixture('write-failure');

  // Arm 1 -- policy. The parked record is stranded; redirect its write at the
  // settled root. The guard refuses, and the sweep records it rather than dying.
  const policy = reconcileManifest(reconcileCandidate(dir).manifest, {
    apply: true,
    now: NOW,
    manifestPath: rootPath,
    branchExists: () => true,
    resolveMergedPr: () => null,
  });
  assert.strictEqual(policy.refused, true, 'a policy refusal must be recorded, not thrown');
  assert.match(String(policy.refusal_reason), /cannot transition to/);

  // Arm 2 -- operational. Same call, same manifest, but the write itself fails
  // for a reason that is nothing to do with manifest policy. It must escape.
  const operational = () =>
    reconcileManifest(reconcileCandidate(dir).manifest, {
      apply: true,
      now: NOW,
      manifestPath: parkedPath,
      branchExists: () => true,
      resolveMergedPr: () => null,
      writeManifest: () => {
        const failure = new Error('ENOSPC: no space left on device');
        (failure as NodeJS.ErrnoException).code = 'ENOSPC';
        throw failure;
      },
    });
  assert.throws(operational, /ENOSPC/, 'an operational write failure must propagate, not be recorded');

  // And it must not have been laundered into a refusal on the way out.
  try {
    operational();
    assert.fail('expected the operational failure to throw');
  } catch (error) {
    assert.ok(
      !(error instanceof Error && /cannot transition to|must be written back/.test(error.message)),
      'the operational failure must not be reported as a manifest-policy refusal',
    );
  }

  fs.rmSync(dir, { recursive: true, force: true });
});

// UTV2-1756: the same invariant at the level the scheduled job actually runs.
//
// The unit arm above injects the failure. This one does not: it aims the write
// at a path whose parent is an existing FILE, so the real `writeManifestAtPath`
// -> `writeJsonFile` -> `ensureDir` raises a genuine ENOTDIR from the OS,
// through the exact call `main()` makes with no writer override. `main()` runs
// the sweep in a bare loop and the module invokes it bare, so an escaping
// error is an uncaught exception and the process exits nonzero. Asserting on
// the exit code is the only form of this claim a scheduled job's caller can
// actually observe.
//
// Two harness choices are deliberate, and both were forced by getting it wrong
// first:
//
//   * The unwritable destination is NOT a directory standing in for the
//     manifest file. `readAllManifestPaths` recurses into directories, so a
//     directory named `UTV2-1512.json` simply vanishes from the candidate set
//     and the subprocess dies during fixture lookup instead -- a nonzero exit
//     that proves nothing about writes. Parent-is-a-file fails the write while
//     leaving the read intact.
//   * It is not a chmod either, because CI may run as root, for whom 0444 is
//     not a barrier.
//
// The driver is a real file with static imports rather than `tsx -e`: a
// dynamic `import()` of these modules from an eval context resolves to an
// empty namespace, which would again exit nonzero for the wrong reason. The
// control arm runs FIRST and asserts a clean exit, so any harness lie of that
// shape fails the test before the failure arm can launder it.
test('UTV2-1756 WRITE-FAILURE: a real OS write failure exits nonzero rather than reporting success', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'utv2-1756-enotdir-'));
  fs.mkdirSync(path.join(dir, 'parked'), { recursive: true });
  const rootPath = path.join(dir, 'UTV2-1512.json');
  writeJsonFile(rootPath, {
    ...manifestWithStatus('UTV2-1512', 'superseded'),
    heartbeat_at: '2026-05-17T11:59:00.000Z',
  });
  writeJsonFile(path.join(dir, 'parked', 'UTV2-1512.json'), {
    ...manifestWithStatus('UTV2-1512', 'blocked'),
    heartbeat_at: STRANDED_HEARTBEAT,
  });

  // fileURLToPath, not URL.pathname: on Windows .pathname is /C:/... (WORK-2026121103).
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const importSpecifier = (file: string) => JSON.stringify(pathToFileURL(path.join(moduleDir, file)).href);
  const driver = path.join(dir, 'driver.ts');
  fs.writeFileSync(
    driver,
    [
      `import { reconcileManifest } from ${importSpecifier('reconcile.js')};`,
      `import { readAllManifestEntries } from ${importSpecifier('shared.js')};`,
      `const entries = readAllManifestEntries(${JSON.stringify(dir)});`,
      "const target = entries.find((e) => e.path.includes('parked'));",
      "if (!target) throw new Error('fixture did not yield a parked candidate');",
      'reconcileManifest(target.manifest, {',
      '  apply: true,',
      `  now: new Date(${JSON.stringify(NOW.toISOString())}),`,
      '  manifestPath: process.argv[2],',
      '  branchExists: () => true,',
      '  resolveMergedPr: () => null,',
      '});',
      "console.log('REPORTED_SUCCESS');",
      '',
    ].join('\n'),
  );

  const drive = (writeTarget: string) =>
    // tsx's CLI module run by this node: a shell-less spawnSync('pnpm') cannot start
    // pnpm's .cmd shim on Windows (WORK-2026121103).
    spawnSync(
      process.execPath,
      [path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs'), driver, writeTarget],
      { cwd: process.cwd(), encoding: 'utf8' },
    );

  // Control FIRST, writing to the parked file it was read from. If this fails
  // the harness is broken and the failure arm below would prove nothing.
  const control = drive(path.join(dir, 'parked', 'UTV2-1512.json'));
  assert.strictEqual(control.status, 0, `control run must succeed; stderr=${control.stderr}`);
  assert.match(String(control.stdout), /REPORTED_SUCCESS/);

  // Same run, same manifest, same policy -- only the write is now impossible,
  // because this destination's parent is a regular file.
  const failed = drive(path.join(rootPath, 'nested', 'UTV2-1512.json'));
  assert.notStrictEqual(failed.status, 0, 'an unwritable manifest destination must fail the command');
  assert.doesNotMatch(
    String(failed.stdout),
    /REPORTED_SUCCESS/,
    'the command must not run to completion when its write did not land',
  );
  assert.match(
    String(failed.stderr),
    /ENOTDIR|not a directory/i,
    'the failure must be the write itself, not a harness, import, or fixture error',
  );

  fs.rmSync(dir, { recursive: true, force: true });
});
