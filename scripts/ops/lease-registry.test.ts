import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type DispatchLease,
  type LeaseOwner,
  beginTerminalLeaseRelease,
  buildLeaseStaleReport,
  heartbeatLease,
  leaseReportExitCode,
  leasePathForIssue,
  readAllLeases,
  reclaimLease,
  releaseLease,
  resolveControlCheckoutRoot,
  reserveLease,
  validateActiveLeaseForLane,
  writeLeaseAtomic,
  findLeasesHeldByTerminalLanes,
  sweepTerminalLaneLeases,
  type LaneStatusReading,
} from './lease-registry.js';
import { buildStaleLaneAlertMessage } from './stale-lane-alerter.js';

const OWNER: LeaseOwner = {
  user: 'codex-test',
  host: 'unit-test',
  pid: 1001,
  session_id: 'session-a',
};

function withTempRegistry(run: (registryDir: string) => void): void {
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'utv2-lease-'));
  try {
    run(registryDir);
  } finally {
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
}

function reserve(
  registryDir: string,
  issueId: string,
  fileScope: string[],
  expiresAt = '2026-05-18T16:00:00.000Z',
) {
  return reserveLease(
    {
      issue_id: issueId,
      branch: `codex/${issueId.toLowerCase()}-lease`,
      executor: 'codex-cli',
      cwd: process.cwd(),
      file_scope_lock: fileScope,
      owner: OWNER,
      heartbeat_at: '2026-05-18T12:00:00.000Z',
      expires_at: expiresAt,
    },
    { registryDir, now: new Date('2026-05-18T12:00:00.000Z') },
  );
}

function makeLease(overrides: Partial<DispatchLease> = {}): DispatchLease {
  return {
    schema_version: 1,
    issue_id: 'UTV2-1053',
    branch: 'codex/utv2-1053-lease',
    executor: 'codex-cli',
    cwd: process.cwd().replaceAll('\\', '/'),
    file_scope_lock: ['scripts/ops/lease-registry.ts'],
    heartbeat_at: '2026-05-18T12:00:00.000Z',
    expires_at: '2026-05-18T16:00:00.000Z',
    owner: OWNER,
    status: 'active',
    ...overrides,
  };
}

test('reserve succeeds for non-overlapping file scopes', () => {
  withTempRegistry((registryDir) => {
    const first = reserve(registryDir, 'UTV2-1053', ['scripts/ops/lease-registry.ts']);
    const second = reserve(registryDir, 'UTV2-1054', ['scripts/ops/lane-maximizer.ts']);

    assert.strictEqual(first.ok, true);
    assert.strictEqual(second.ok, true);
    assert.deepStrictEqual(readAllLeases(registryDir).map((lease) => lease.issue_id), [
      'UTV2-1053',
      'UTV2-1054',
    ]);
  });
});

test('reserve fails closed on overlap with an active non-reclaimed lease', () => {
  withTempRegistry((registryDir) => {
    const first = reserve(registryDir, 'UTV2-1053', ['scripts/ops/lease-registry.ts']);
    const second = reserve(registryDir, 'UTV2-1054', ['scripts/ops/lease-registry.ts']);

    assert.strictEqual(first.ok, true);
    assert.strictEqual(second.ok, false);
    assert.strictEqual(second.code, 'lease_conflict');
    assert.deepStrictEqual(second.overlapping_files, ['scripts/ops/lease-registry.ts']);
    assert.strictEqual(second.conflicting_lease?.issue_id, 'UTV2-1053');
  });
});

test('reserve treats directory glob locks as overlapping scope', () => {
  withTempRegistry((registryDir) => {
    writeLeaseAtomic(
      leasePathForIssue('UTV2-1053', registryDir),
      makeLease({ file_scope_lock: ['scripts/ops/**'] }),
    );
    const second = reserve(registryDir, 'UTV2-1054', ['scripts/ops/lease-registry.ts']);

    assert.strictEqual(second.ok, false);
    assert.strictEqual(second.code, 'lease_conflict');
    assert.deepStrictEqual(second.overlapping_files, ['scripts/ops/lease-registry.ts']);
  });
});

test('reserve fails closed when required fields are missing', () => {
  withTempRegistry((registryDir) => {
    const result = reserveLease(
      {
        issue_id: 'UTV2-1053',
        executor: 'codex-cli',
        cwd: process.cwd(),
        file_scope_lock: ['scripts/ops/lease-registry.ts'],
        owner: OWNER,
      },
      { registryDir },
    );

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'lease_missing_required_fields');
    assert.deepStrictEqual(result.missing_fields, ['branch']);
  });
});

test('expired overlapping leases become stale and require explicit reclaim', () => {
  withTempRegistry((registryDir) => {
    const expired = reserve(
      registryDir,
      'UTV2-1053',
      ['scripts/ops/lease-registry.ts'],
      '2026-05-18T11:00:00.000Z',
    );
    const blocked = reserveLease(
      {
        issue_id: 'UTV2-1054',
        branch: 'codex/utv2-1054-lease',
        executor: 'codex-cli',
        cwd: process.cwd(),
        file_scope_lock: ['scripts/ops/lease-registry.ts'],
        owner: OWNER,
        heartbeat_at: '2026-05-18T12:00:00.000Z',
        expires_at: '2026-05-18T16:00:00.000Z',
      },
      { registryDir, now: new Date('2026-05-18T12:00:00.000Z') },
    );
    const staleLease = readAllLeases(registryDir).find(
      (lease) => lease.issue_id === 'UTV2-1053',
    );

    assert.strictEqual(expired.ok, true);
    assert.strictEqual(blocked.ok, false);
    assert.strictEqual(blocked.code, 'lease_stale_reclaim_required');
    assert.strictEqual(staleLease?.status, 'stale_reclaim_required');
    assert.ok(fs.existsSync(leasePathForIssue('UTV2-1053', registryDir)));
  });
});

test('atomic write publishes complete JSON and leaves temp files out of reads', () => {
  withTempRegistry((registryDir) => {
    const leasePath = leasePathForIssue('UTV2-1053', registryDir);
    writeLeaseAtomic(leasePath, makeLease());
    fs.writeFileSync(`${leasePath}.leftover.tmp`, '{"not":"a lease"}\n', 'utf8');

    const raw = fs.readFileSync(leasePath, 'utf8');
    const leases = readAllLeases(registryDir);
    const tempFiles = fs.readdirSync(registryDir).filter((entry) => entry.endsWith('.tmp'));

    assert.match(raw, /"issue_id": "UTV2-1053"/);
    assert.strictEqual(leases.length, 1);
    assert.strictEqual(leases[0]?.issue_id, 'UTV2-1053');
    assert.deepStrictEqual(tempFiles, ['UTV2-1053.json.leftover.tmp']);
  });
});

test('reserve fails closed when an existing lease is missing required fields', () => {
  withTempRegistry((registryDir) => {
    fs.mkdirSync(registryDir, { recursive: true });
    fs.writeFileSync(
      leasePathForIssue('UTV2-1053', registryDir),
      `${JSON.stringify({ ...makeLease(), branch: undefined }, null, 2)}\n`,
      'utf8',
    );

    const result = reserve(registryDir, 'UTV2-1054', ['scripts/ops/lane-start.ts']);

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'lease_invalid_existing');
    assert.match(result.message, /branch is required/);
  });
});

test('reserve rejects directory paths so lease and lane-start scopes use the same format', () => {
  withTempRegistry((registryDir) => {
    const result = reserve(registryDir, 'UTV2-1054', ['scripts/ops']);

    assert.strictEqual(result.ok, false);
    assert.match(result.message, /must reference a file, not a directory/);
  });
});

test('reserve fails closed when cwd does not exist', () => {
  withTempRegistry((registryDir) => {
    const result = reserveLease(
      {
        issue_id: 'UTV2-1054',
        branch: 'codex/utv2-1054-lease',
        executor: 'codex-cli',
        cwd: path.join(os.tmpdir(), `utv2-missing-cwd-${Date.now()}`),
        file_scope_lock: ['scripts/ops/lease-registry.ts'],
        owner: OWNER,
      },
      { registryDir },
    );

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'lease_invalid_cwd');
    assert.match(result.message, /cwd does not exist/);
  });
});

test('reserve fails closed when worktree and execution cwd disagree with lease cwd', () => {
  withTempRegistry((registryDir) => {
    const result = reserveLease(
      {
        issue_id: 'UTV2-1054',
        branch: 'codex/utv2-1054-lease',
        executor: 'codex-cli',
        cwd: process.cwd(),
        worktree_path: path.join(process.cwd(), '.out', 'worktrees', 'other'),
        execution_location: { cwd: process.cwd() },
        file_scope_lock: ['scripts/ops/lease-registry.ts'],
        owner: OWNER,
      },
      { registryDir },
    );

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'lease_invalid_cwd');
    assert.match(result.message, /worktree_path must match lease cwd/);
  });
});

test('heartbeat updates owner, timestamp, expiry, and keeps executor/cwd truth', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-1056', ['scripts/ops/lease-registry.ts']);
    const result = heartbeatLease(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-lease',
        executor: 'codex-cli',
        cwd: process.cwd(),
        heartbeat_at: '2026-05-18T13:00:00.000Z',
        ttl_ms: 30 * 60 * 1000,
        owner: { ...OWNER, session_id: 'session-b' },
      },
      { registryDir, now: new Date('2026-05-18T13:00:00.000Z') },
    );

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.ok ? result.lease.heartbeat_at : '', '2026-05-18T13:00:00.000Z');
    assert.strictEqual(result.ok ? result.lease.expires_at : '', '2026-05-18T13:30:00.000Z');
    assert.strictEqual(result.ok ? result.lease.owner.session_id : '', 'session-b');
    assert.strictEqual(result.ok ? result.lease.cwd : '', process.cwd().replaceAll('\\', '/'));
  });
});

test('heartbeat rejects wrong cwd so stale ownership cannot be hidden', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-1056', ['scripts/ops/lease-registry.ts']);
    const result = heartbeatLease(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-lease',
        executor: 'codex-cli',
        cwd: path.join(process.cwd(), '.out', 'other'),
      },
      { registryDir },
    );

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'lease_conflict');
  });
});

test('heartbeat marks expired active lease stale and refuses to renew it', () => {
  withTempRegistry((registryDir) => {
    reserve(
      registryDir,
      'UTV2-1056',
      ['scripts/ops/lease-registry.ts'],
      '2026-05-18T11:59:59.000Z',
    );

    const result = heartbeatLease(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-lease',
        executor: 'codex-cli',
        cwd: process.cwd(),
        heartbeat_at: '2026-05-18T12:00:00.000Z',
      },
      { registryDir, now: new Date('2026-05-18T12:00:00.000Z') },
    );
    const lease = readAllLeases(registryDir)[0];

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'lease_stale_reclaim_required');
    assert.strictEqual(lease?.status, 'stale_reclaim_required');
    assert.strictEqual(lease?.heartbeat_at, '2026-05-18T12:00:00.000Z');
  });
});

test('heartbeat cannot revive a released lease', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-1056', ['scripts/ops/lease-registry.ts']);
    releaseLease(
      {
        issue_id: 'UTV2-1056',
        actor: 'codex',
        reason: 'lane completed',
      },
      { registryDir, now: new Date('2026-05-18T12:05:00.000Z') },
    );

    const result = heartbeatLease(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-lease',
        executor: 'codex-cli',
        cwd: process.cwd(),
        heartbeat_at: '2026-05-18T12:10:00.000Z',
      },
      { registryDir, now: new Date('2026-05-18T12:10:00.000Z') },
    );
    const lease = readAllLeases(registryDir)[0];

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'lease_conflict');
    assert.strictEqual(lease?.status, 'released');
    assert.strictEqual(lease?.heartbeat_at, '2026-05-18T12:00:00.000Z');
  });
});

test('stale report marks expired active leases and emits visible lease details', () => {
  withTempRegistry((registryDir) => {
    reserve(
      registryDir,
      'UTV2-1056',
      ['scripts/ops/lease-registry.ts'],
      '2026-05-18T11:00:00.000Z',
    );
    const report = buildLeaseStaleReport(
      registryDir,
      new Date('2026-05-18T12:00:00.000Z'),
      // Explicit lane-status map: the default reads the live manifest
      // directory, which other suites mutate concurrently.
      new Map(),
    );
    const staleLease = readAllLeases(registryDir)[0];

    assert.strictEqual(report.stale_count, 1);
    assert.strictEqual(report.leases[0]?.issue_id, 'UTV2-1056');
    assert.strictEqual(report.leases[0]?.status, 'stale_reclaim_required');
    assert.strictEqual(report.leases[0]?.cwd, process.cwd().replaceAll('\\', '/'));
    assert.deepStrictEqual(report.leases[0]?.file_scope_lock, ['scripts/ops/lease-registry.ts']);
    assert.strictEqual(staleLease?.status, 'stale_reclaim_required');
  });
});

test('stale report is idempotent and does not include released leases', () => {
  withTempRegistry((registryDir) => {
    reserve(
      registryDir,
      'UTV2-1056',
      ['scripts/ops/lease-registry.ts'],
      '2026-05-18T11:00:00.000Z',
    );
    reserve(
      registryDir,
      'UTV2-1057',
      ['scripts/ops/lane-start.ts'],
      '2026-05-18T11:00:00.000Z',
    );
    releaseLease(
      {
        issue_id: 'UTV2-1057',
        actor: 'codex',
        reason: 'lane completed',
      },
      { registryDir, now: new Date('2026-05-18T11:30:00.000Z') },
    );

    const first = buildLeaseStaleReport(
      registryDir,
      new Date('2026-05-18T12:00:00.000Z'),
      // Explicit lane-status map: the default reads the live manifest
      // directory, which other suites mutate concurrently.
      new Map(),
    );
    const second = buildLeaseStaleReport(
      registryDir,
      new Date('2026-05-18T12:05:00.000Z'),
      // Explicit lane-status map: the default reads the live manifest
      // directory, which other suites mutate concurrently.
      new Map(),
    );

    assert.strictEqual(first.stale_count, 1);
    assert.deepStrictEqual(first.leases.map((lease) => lease.issue_id), ['UTV2-1056']);
    assert.strictEqual(second.stale_count, 1);
    assert.deepStrictEqual(second.leases.map((lease) => lease.issue_id), ['UTV2-1056']);
  });
});

test('lease report exposes a fresh active lease held by a terminal lane separately from stale leases', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-9105', ['scripts/ops/shared.ts'], '2026-05-18T16:00:00.000Z');

    const report = buildLeaseStaleReport(
      registryDir,
      new Date('2026-05-18T12:00:00.000Z'),
      new Map([['UTV2-9105', 'done']]),
    );

    assert.equal(report.stale_count, 0);
    assert.equal(report.orphaned_count, 1);
    assert.equal(report.orphaned_leases[0]?.issue_id, 'UTV2-9105');
    assert.equal(report.orphaned_leases[0]?.lane_status, 'done');
    assert.equal(leaseReportExitCode(report.orphaned_count), 1);
    assert.equal(leaseReportExitCode(report.stale_count), 0);
  });
});

// This is the case every real leak has been in, and the one the first
// implementation missed: by the time anyone runs the report, the leaked lease
// has also outlived its TTL. `markExpiredActiveLeases` rewrites such a lease to
// `stale_reclaim_required` on disk, and orphan classification only considers
// `active` leases -- so classifying after marking silently drops it to a plain
// `[STALE]` row with exit 0. Every one of the five observed leaks (UTV2-1634,
// 1682, 1680, 1689, 1694) is long past TTL, so a report that only catches
// within-TTL orphans would have reported zero of them.
test('lease report reports an EXPIRED lease held by a terminal lane as orphaned, not merely stale', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-9106', ['scripts/ops/shared.ts'], '2026-05-18T11:00:00.000Z');

    const report = buildLeaseStaleReport(
      registryDir,
      new Date('2026-05-18T12:00:00.000Z'),
      new Map([['UTV2-9106', 'done']]),
    );

    assert.equal(report.orphaned_count, 1, 'an expired lease on a terminal lane is still an orphan');
    assert.equal(report.orphaned_leases[0]?.issue_id, 'UTV2-9106');
    assert.equal(report.orphaned_leases[0]?.lane_status, 'done');
    assert.equal(leaseReportExitCode(report.orphaned_count), 1, 'orphans must drive a non-zero exit');
    assert.equal(report.stale_count, 1, 'it is also stale, and both counts report it independently');
  });
});

test('stale lease blocks overlapping dispatch until explicit reclaim', () => {
  withTempRegistry((registryDir) => {
    reserve(
      registryDir,
      'UTV2-1056',
      ['scripts/ops/lease-registry.ts'],
      '2026-05-18T11:00:00.000Z',
    );
    const blocked = reserveLease(
      {
        issue_id: 'UTV2-1057',
        branch: 'codex/utv2-1057-lease',
        executor: 'codex-cli',
        cwd: process.cwd(),
        file_scope_lock: ['scripts/ops/lease-registry.ts'],
        owner: OWNER,
      },
      { registryDir, now: new Date('2026-05-18T12:00:00.000Z') },
    );
    const reclaimed = reclaimLease(
      {
        issue_id: 'UTV2-1056',
        actor: 'codex',
        reason: 'confirmed stale after checking PR and branch',
        branch_status: 'exists',
        pr_status: 'open',
      },
      { registryDir, now: new Date('2026-05-18T12:05:00.000Z') },
    );
    const unblocked = reserveLease(
      {
        issue_id: 'UTV2-1057',
        branch: 'codex/utv2-1057-lease',
        executor: 'codex-cli',
        cwd: process.cwd(),
        file_scope_lock: ['scripts/ops/lease-registry.ts'],
        owner: OWNER,
      },
      { registryDir, now: new Date('2026-05-18T12:10:00.000Z') },
    );

    assert.strictEqual(blocked.ok, false);
    assert.strictEqual(blocked.code, 'lease_stale_reclaim_required');
    assert.strictEqual(reclaimed.ok, true);
    assert.strictEqual(reclaimed.code, 'lease_reclaimed');
    assert.strictEqual(reclaimed.ok ? reclaimed.lease.status : '', 'reclaimed');
    assert.strictEqual(reclaimed.ok ? reclaimed.lease.reclaim_history?.[0]?.previous_owner.session_id : '', 'session-a');
    assert.deepStrictEqual(reclaimed.ok ? reclaimed.lease.reclaim_history?.[0]?.locked_files : [], ['scripts/ops/lease-registry.ts']);
    assert.strictEqual(reclaimed.ok ? reclaimed.lease.reclaim_history?.[0]?.branch_status : '', 'exists');
    assert.strictEqual(reclaimed.ok ? reclaimed.lease.reclaim_history?.[0]?.pr_status : '', 'open');
    assert.strictEqual(unblocked.ok, true);
  });
});

test('release marks an active lease released without requiring stale reclaim', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-1056', ['scripts/ops/lease-registry.ts']);

    const result = releaseLease(
      {
        issue_id: 'UTV2-1056',
        actor: 'codex',
        reason: 'abandoning lane before implementation',
      },
      { registryDir, now: new Date('2026-05-18T12:05:00.000Z') },
    );

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'lease_released');
    assert.strictEqual(result.ok ? result.lease.status : '', 'released');
    assert.match(result.ok ? result.lease.reclaim_history?.[0]?.reason ?? '' : '', /^released:/);
  });
});

test('linked worktrees resolve the lease registry through the control checkout git directory', () => {
  // A platform-absolute root: on Windows a bare /repo resolves to \repo or C:\repo (WORK-2026121103).
  const repo = path.resolve('/repo');
  assert.strictEqual(
    resolveControlCheckoutRoot(
      path.join(repo, '.out', 'worktrees', 'codex__utv2-1690-terminal-release'),
      path.join(repo, '.git'),
    ),
    repo,
  );
  assert.strictEqual(resolveControlCheckoutRoot(repo, '.git'), repo);
});

test('a real linked worktree resolves to its control checkout', () => {
  // The real git path, not fixture strings: on Windows git prints C:/... with forward slashes.
  const control = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lease-control-')));
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  };
  try {
    git(control, 'init', '-q', '-b', 'main');
    git(control, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const worktree = path.join(control, '.out', 'worktrees', 'codex__utv2-1690-terminal-release');
    git(control, 'worktree', 'add', '-q', '-b', 'lane', worktree);
    assert.strictEqual(path.normalize(resolveControlCheckoutRoot(worktree)), path.normalize(control));
    assert.strictEqual(path.normalize(resolveControlCheckoutRoot(control)), path.normalize(control));
  } finally {
    fs.rmSync(control, { recursive: true, force: true });
  }
});

test('terminal lease release rolls back exactly when the manifest transition fails', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-1690', ['scripts/ops/lane-close.ts']);
    const leasePath = leasePathForIssue('UTV2-1690', registryDir);
    const before = fs.readFileSync(leasePath);

    const transition = beginTerminalLeaseRelease(
      {
        issue_id: 'UTV2-1690',
        actor: 'ops:lane-close',
        reason: 'terminal manifest transition',
      },
      { registryDir, now: new Date('2026-08-15T14:00:00.000Z') },
    );
    assert.strictEqual(readAllLeases(registryDir)[0]?.status, 'released');

    transition.rollback();
    assert.deepStrictEqual(fs.readFileSync(leasePath), before);
    assert.strictEqual(readAllLeases(registryDir)[0]?.status, 'active');
  });
});

test('terminal lease release commit is durable and cleanup replay adds no synthetic history', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-1690', ['scripts/ops/lane-close.ts']);
    const transition = beginTerminalLeaseRelease(
      {
        issue_id: 'UTV2-1690',
        actor: 'ops:lane-close',
        reason: 'terminal manifest transition',
      },
      { registryDir, now: new Date('2026-08-15T14:00:00.000Z') },
    );
    transition.commit();
    transition.rollback();

    const first = readAllLeases(registryDir)[0];
    assert.strictEqual(first?.status, 'released');
    assert.strictEqual(first?.reclaim_history?.length, 1);
    releaseLease(
      { issue_id: 'UTV2-1690', actor: 'ops:lane-close', reason: 'cleanup replay' },
      { registryDir, now: new Date('2026-08-15T14:01:00.000Z') },
    );
    assert.strictEqual(readAllLeases(registryDir)[0]?.reclaim_history?.length, 1);
  });
});

test('active lease validation fails closed on missing lease and cwd drift', () => {
  withTempRegistry((registryDir) => {
    const missing = validateActiveLeaseForLane(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-lease',
        executor: 'codex-cli',
        cwd: process.cwd(),
        file_scope_lock: ['scripts/ops/lease-registry.ts'],
      },
      registryDir,
      new Date('2026-05-18T12:00:00.000Z'),
    );
    reserve(registryDir, 'UTV2-1056', ['scripts/ops/lease-registry.ts']);
    const drift = validateActiveLeaseForLane(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-lease',
        executor: 'codex-cli',
        cwd: path.join(process.cwd(), '.out', 'wrong'),
        file_scope_lock: ['scripts/ops/lease-registry.ts'],
      },
      registryDir,
      new Date('2026-05-18T12:00:00.000Z'),
    );
    const pass = validateActiveLeaseForLane(
      {
        issue_id: 'UTV2-1056',
        branch: 'codex/utv2-1056-lease',
        executor: 'codex-cli',
        cwd: process.cwd(),
        file_scope_lock: ['scripts/ops/lease-registry.ts'],
      },
      registryDir,
      new Date('2026-05-18T12:00:00.000Z'),
    );

    assert.match(missing[0] ?? '', /matching active lease required/);
    assert.match(drift[0] ?? '', /lease cwd mismatch/);
    assert.deepStrictEqual(pass, []);
  });
});

test('stale lane alert message exposes stale locks and infra skips visibly', () => {
  const message = buildStaleLaneAlertMessage({
    run_at: '2026-05-18T12:00:00.000Z',
    infra_errors: ['GitHub token missing'],
    drift: [
      {
        issue_id: 'UTV2-1056',
        kind: 'lease_stale_reclaim_required',
        detail:
          'lease expired at 2026-05-18T11:00:00.000Z; explicit reclaim required for locked files: scripts/ops/lease-registry.ts',
        manifest_status: 'stale_reclaim_required',
        pr_url: null,
        branch: 'codex/utv2-1056-lane-heartbeat-stale-reaper',
      },
    ],
  });

  assert.match(message, /1 drift item/);
  assert.match(message, /UTV2-1056/);
  assert.match(message, /lease_stale_reclaim_required/);
  assert.match(message, /explicit reclaim required/);
  assert.match(message, /1 check\(s\) skipped/);
});

// ── UTV2-1619 capability 13: resource release must be lifecycle-driven ───────
// Regression fixture for the measured defect: UTV2-1634 truth-closed at
// 2026-08-04T20:03:44Z and its lease was still `active` seventeen hours later,
// holding the exact files the next lane needed. Release was bound to TTL expiry
// rather than to the lane's recorded terminal transition.

test('ORPH-1: a lease held by a done lane is reported', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-1634', ['scripts/ops/shared.ts', 'scripts/ops/concurrency-rules.ts']);
    const findings = findLeasesHeldByTerminalLanes(
      new Map([['UTV2-1634', 'done']]),
      registryDir,
    );
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.issue_id, 'UTV2-1634');
    assert.equal(findings[0]?.lane_status, 'done');
    assert.equal(findings[0]?.lane_completed, true);
    assert.deepEqual(findings[0]?.held_scope, [
      'scripts/ops/concurrency-rules.ts',
      'scripts/ops/shared.ts',
    ]);
  });
});

test('ORPH-2: every terminal state is reported, and failure is distinguished from completion', () => {
  for (const [status, completed] of [
    ['done', true],
    ['merged', true],
    ['failed', false],
    ['superseded', false],
    ['cancelled', false],
  ] as const) {
    withTempRegistry((registryDir) => {
      reserve(registryDir, 'UTV2-9100', ['scripts/ops/shared.ts']);
      const findings = findLeasesHeldByTerminalLanes(
        new Map([['UTV2-9100', status]]),
        registryDir,
      );
      assert.equal(findings.length, 1, `terminal state "${status}" must be reported`);
      assert.equal(
        findings[0]?.lane_completed,
        completed,
        `"${status}" must report lane_completed=${completed}`,
      );
    });
  }
});

test('ORPH-3: a lease held by a live lane is not reported', () => {
  for (const status of ['started', 'in_progress', 'in_review', 'blocked', 'parked', 'reopened'] as const) {
    withTempRegistry((registryDir) => {
      reserve(registryDir, 'UTV2-9101', ['scripts/ops/shared.ts']);
      assert.deepEqual(
        findLeasesHeldByTerminalLanes(new Map([['UTV2-9101', status]]), registryDir),
        [],
        `"${status}" is not terminal and must not be reclaimed`,
      );
    });
  }
});

test('ORPH-4: an unknown lane state is skipped, never assumed terminal', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-9102', ['scripts/ops/shared.ts']);
    // Empty map = the lane's manifest could not be read. Reclaiming on absence
    // would destroy a live lane's lease whenever manifest lookup failed.
    assert.deepEqual(findLeasesHeldByTerminalLanes(new Map(), registryDir), []);
  });
});

test('ORPH-5: an already-released lease is not re-reported', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-9103', ['scripts/ops/shared.ts']);
    releaseLease(
      { issue_id: 'UTV2-9103', actor: 'griff843', reason: 'lane closed' },
      { registryDir },
    );
    assert.deepEqual(
      findLeasesHeldByTerminalLanes(new Map([['UTV2-9103', 'done']]), registryDir),
      [],
    );
  });
});

test('ORPH-6: issue id matching is case-insensitive', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-9104', ['scripts/ops/shared.ts']);
    assert.equal(
      findLeasesHeldByTerminalLanes(new Map([['utv2-9104'.toUpperCase(), 'failed']]), registryDir).length,
      1,
    );
  });
});

// Found by independent review of the ordering fix. Gating orphan detection on
// `active` alone made a lease permanently invisible the moment ANY earlier
// report run flipped it to `stale_reclaim_required` -- so a lease that lapsed
// its TTL before its lane reached a terminal state could never be reported,
// no matter how many times the report ran afterwards. The within-run ordering
// fix does not cover this, because the flip happened in a previous process.
test('a lease already marked stale in an earlier run is still reported as orphaned once its lane goes terminal', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-9107', ['scripts/ops/shared.ts'], '2026-05-18T11:00:00.000Z');

    // Run 1: lane state unknown, so no orphan -- but the expired lease is
    // marked `stale_reclaim_required` and that marking is persisted to disk.
    const firstRun = buildLeaseStaleReport(
      registryDir,
      new Date('2026-05-18T12:00:00.000Z'),
      new Map(),
    );
    assert.equal(firstRun.orphaned_count, 0, 'unknown lane state must never be assumed terminal');

    // Run 2: the lane has since reached a terminal state. The lease still holds
    // its file scope, so it is still an orphan.
    const secondRun = buildLeaseStaleReport(
      registryDir,
      new Date('2026-05-18T13:00:00.000Z'),
      new Map([['UTV2-9107', 'failed']]),
    );

    assert.equal(secondRun.orphaned_count, 1, 'a previously-marked stale lease is still an orphan');
    assert.equal(secondRun.orphaned_leases[0]?.issue_id, 'UTV2-9107');
    assert.equal(secondRun.orphaned_leases[0]?.lease_status, 'stale_reclaim_required');
    assert.equal(leaseReportExitCode(secondRun.orphaned_count), 1);
  });
});

// --- UTV2-1863: reclaim is gated on lane terminality, not only on the clock ---
//
// Before this, `reclaimLease` admitted a reclaim only when the TTL had lapsed.
// A lane that had merged, truth-closed and gone `done` on `main` therefore kept
// holding its file scope for the remainder of a 48-hour claude TTL, refusing
// the next lane on the same files with `lease_conflict`. Eight recorded
// occurrences: UTV2-1830, 1835, 1838, 1840, 1849, 1855, 1858, 1860.

function reserveActive(registryDir: string, issueId: string) {
  // Expires well after `NOW` below, so nothing here is admitted by the clock.
  return reserve(registryDir, issueId, ['scripts/ops/lease-registry.ts'], '2026-05-20T12:00:00.000Z');
}

const NOW = new Date('2026-05-18T13:00:00.000Z');

test('reclaim admits an unexpired active lease whose lane reached a terminal state', () => {
  withTempRegistry((registryDir) => {
    reserveActive(registryDir, 'UTV2-1830');
    const result = reclaimLease(
      {
        issue_id: 'UTV2-1830',
        actor: 'claude',
        reason: 'lane merged and truth-closed; lease outlived it',
      },
      {
        registryDir,
        now: NOW,
        laneStatusByIssue: new Map([['UTV2-1830', 'done']]),
      },
    );

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'lease_reclaimed');
    assert.strictEqual(result.ok ? result.lease.status : '', 'reclaimed');
    assert.strictEqual(
      result.ok ? result.lease.reclaim_history?.at(-1)?.admitted_by : undefined,
      'terminal_lane',
    );
  });
});

test('reclaim admits every terminal lane state, not only the successful ones', () => {
  for (const laneStatus of ['merged', 'done', 'failed', 'superseded', 'cancelled'] as const) {
    withTempRegistry((registryDir) => {
      reserveActive(registryDir, 'UTV2-1831');
      const result = reclaimLease(
        { issue_id: 'UTV2-1831', actor: 'claude', reason: `lane ${laneStatus}` },
        { registryDir, now: NOW, laneStatusByIssue: new Map([['UTV2-1831', laneStatus]]) },
      );
      assert.strictEqual(result.ok, true, `expected reclaim to be admitted for ${laneStatus}`);
      assert.strictEqual(
        result.ok ? result.lease.reclaim_history?.at(-1)?.admitted_by : undefined,
        'terminal_lane',
      );
    });
  }
});

// The inversion. Without it the test above would pass on an implementation that
// admitted everything, which is the failure mode a terminality gate invites.
test('reclaim still refuses an unexpired active lease whose lane is still running', () => {
  for (const laneStatus of ['in_progress', 'blocked'] as const) {
    withTempRegistry((registryDir) => {
      reserveActive(registryDir, 'UTV2-1832');
      const result = reclaimLease(
        { issue_id: 'UTV2-1832', actor: 'claude', reason: 'attempted takeover' },
        { registryDir, now: NOW, laneStatusByIssue: new Map([['UTV2-1832', laneStatus]]) },
      );
      assert.strictEqual(result.ok, false, `expected refusal for ${laneStatus}`);
      assert.strictEqual(result.code, 'lease_conflict');
      const stored = JSON.parse(
        fs.readFileSync(leasePathForIssue('UTV2-1832', registryDir), 'utf8'),
      ) as DispatchLease;
      assert.strictEqual(stored.status, 'active');
      assert.strictEqual(stored.reclaim_history ?? undefined, undefined);
    });
  }
});

// The load-bearing safety property, inherited from `findLeasesHeldByTerminalLanes`
// rather than reimplemented: an issue absent from the manifest map is UNKNOWN,
// never terminal. A reclaim path that read a missing manifest as "finished"
// would hand one lane's files to another on no evidence at all.
test('reclaim refuses when the lane state is unknown rather than assuming terminal', () => {
  withTempRegistry((registryDir) => {
    reserveActive(registryDir, 'UTV2-1833');
    const result = reclaimLease(
      { issue_id: 'UTV2-1833', actor: 'claude', reason: 'no manifest for this issue' },
      { registryDir, now: NOW, laneStatusByIssue: new Map() },
    );
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'lease_conflict');
  });
});

test('a lapsed TTL is still an independent admission rule and is recorded as one', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-1834', ['scripts/ops/lease-registry.ts'], '2026-05-18T12:30:00.000Z');
    const result = reclaimLease(
      { issue_id: 'UTV2-1834', actor: 'claude', reason: 'TTL lapsed' },
      {
        registryDir,
        now: NOW,
        // Still running, so only the clock can admit this one.
        laneStatusByIssue: new Map([['UTV2-1834', 'in_progress']]),
      },
    );
    assert.strictEqual(result.ok, true);
    assert.strictEqual(
      result.ok ? result.lease.reclaim_history?.at(-1)?.admitted_by : undefined,
      'lapsed_ttl',
    );
  });
});

test('reclaim matches the lane issue id case-insensitively', () => {
  withTempRegistry((registryDir) => {
    reserveActive(registryDir, 'UTV2-1835');
    const result = reclaimLease(
      { issue_id: 'utv2-1835', actor: 'claude', reason: 'lowercase issue id' },
      { registryDir, now: NOW, laneStatusByIssue: new Map([['UTV2-1835', 'merged']]) },
    );
    assert.strictEqual(result.ok, true);
    assert.strictEqual(
      result.ok ? result.lease.reclaim_history?.at(-1)?.admitted_by : undefined,
      'terminal_lane',
    );
  });
});

// ── WORK-2026092608: sweep leases whose lane already closed ──────────────────

function statusReader(
  statuses: Record<string, LaneStatusReading | null>,
): (issueId: string) => LaneStatusReading | null {
  return (issueId) => statuses[issueId] ?? null;
}

test('WORK-2026092608: a leaked lease on a done lane no longer refuses the next lane-start', () => {
  withTempRegistry((registryDir) => {
    // A finished lane whose CI closeout could not see the local registry.
    assert.equal(reserve(registryDir, 'UTV2-1954', ['scripts/ops/lane-start.ts']).ok, true);

    // Without the sweep, the next lane on the same file is refused.
    const blocked = reserve(registryDir, 'UTV2-2000', ['scripts/ops/lane-start.ts']);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.ok ? '' : blocked.code, 'lease_conflict');

    const sweep = sweepTerminalLaneLeases({
      readLaneStatus: statusReader({ 'UTV2-1954': { status: 'done', source: 'origin/main' } }),
      actor: 'ops:lane-start',
      registryDir,
      now: new Date('2026-05-18T12:30:00.000Z'),
    });
    assert.deepEqual(sweep.released, [{ issue_id: 'UTV2-1954', lane_status: 'done', source: 'origin/main' }]);
    assert.deepEqual(sweep.warnings, []);

    const released = readAllLeases(registryDir).find((lease) => lease.issue_id === 'UTV2-1954');
    assert.equal(released?.status, 'released');
    const record = released?.reclaim_history?.at(-1);
    assert.equal(record?.reclaimed_by, 'ops:lane-start');
    assert.match(record?.reason ?? '', /terminal \(done\) on origin\/main/);

    assert.equal(reserve(registryDir, 'UTV2-2000', ['scripts/ops/lane-start.ts']).ok, true);
  });
});

test('WORK-2026092608: the sweep never releases a lease for a lane that has not closed', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-1001', ['scripts/ops/a.ts']);
    reserve(registryDir, 'UTV2-1002', ['scripts/ops/b.ts']);
    reserve(registryDir, 'UTV2-1003', ['scripts/ops/c.ts']);
    reserve(registryDir, 'UTV2-1004', ['scripts/ops/d.ts']);
    reserve(registryDir, 'UTV2-1005', ['scripts/ops/e.ts']);

    const sweep = sweepTerminalLaneLeases({
      readLaneStatus: (issueId) => {
        if (issueId === 'UTV2-1001') return { status: 'in_progress', source: 'origin/main' };
        if (issueId === 'UTV2-1002') return { status: 'started', source: 'local' };
        // merged is not closed: its closeout is what releases the lease.
        if (issueId === 'UTV2-1003') return { status: 'merged', source: 'origin/main' };
        if (issueId === 'UTV2-1004') throw new Error('git show failed');
        return null; // UTV2-1005: no manifest anywhere
      },
      actor: 'ops:lane-start',
      registryDir,
    });

    assert.deepEqual(sweep.released, []);
    assert.deepEqual(
      sweep.retained.map((entry) => entry.issue_id).sort(),
      ['UTV2-1001', 'UTV2-1002', 'UTV2-1003', 'UTV2-1004', 'UTV2-1005'],
    );
    for (const lease of readAllLeases(registryDir)) {
      assert.equal(lease.status, 'active', `${lease.issue_id} must stay active`);
    }
  });
});

test('WORK-2026092608: the sweep releases every closed-without-completing terminal state', () => {
  withTempRegistry((registryDir) => {
    reserve(registryDir, 'UTV2-1011', ['scripts/ops/a.ts']);
    reserve(registryDir, 'UTV2-1012', ['scripts/ops/b.ts']);
    reserve(registryDir, 'UTV2-1013', ['scripts/ops/c.ts']);
    const sweep = sweepTerminalLaneLeases({
      readLaneStatus: statusReader({
        'UTV2-1011': { status: 'superseded', source: 'origin/main' },
        'UTV2-1012': { status: 'cancelled', source: 'origin/main' },
        'UTV2-1013': { status: 'failed', source: 'local' },
      }),
      actor: 'ops:lane-start',
      registryDir,
    });
    assert.deepEqual(sweep.released.map((entry) => entry.issue_id).sort(), ['UTV2-1011', 'UTV2-1012', 'UTV2-1013']);
  });
});

test('WORK-2026092608: an unreadable registry is a warning, never a throw', () => {
  withTempRegistry((registryDir) => {
    fs.writeFileSync(path.join(registryDir, 'UTV2-1020.json'), '{"not":"a lease"}\n', 'utf8');
    const sweep = sweepTerminalLaneLeases({
      readLaneStatus: () => ({ status: 'done', source: 'origin/main' }),
      actor: 'ops:lane-start',
      registryDir,
    });
    assert.deepEqual(sweep.released, []);
    assert.equal(sweep.warnings.length, 1);
    assert.match(sweep.warnings[0] ?? '', /registry unreadable/);
  });
});

// WORK-2026122208: legacy lane-start shares this registry with the vendored
// lane-state kit (.agent-os/vendor/lane-state.mjs). The kit closes it with
// `.local-admission-closed` while shared lane state holds authority (resume)
// or a hand-over is pending (import); the kit's own reserve refuses then, and
// the legacy reserve must too, or two writers admit lanes at once.
test('WORK-2026122208: reserveLease refuses while the lane-state kit has closed local admission', () => {
  withTempRegistry((registryDir) => {
    fs.writeFileSync(
      path.join(registryDir, '.local-admission-closed'),
      `${JSON.stringify({
        schema_version: 1,
        reason: "resume-shared hands this registry's authority to shared lane state",
        request_id: 'r-1',
        not_after: '2026-12-22T14:15:00.000Z',
        closed_at: '2026-12-22T14:00:00.000Z',
      })}\n`,
    );
    const refused = reserve(registryDir, 'UTV2-2208', ['scripts/ops/lease-registry.ts']);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'lease_admission_closed');
    assert.equal(fs.existsSync(leasePathForIssue('UTV2-2208', registryDir)), false, 'no lease written');
    assert.equal(fs.existsSync(path.join(registryDir, '.registry.lock')), false, 'lock released');

    // An unreadable or odd-shaped fence still closes admission.
    fs.rmSync(path.join(registryDir, '.local-admission-closed'));
    fs.mkdirSync(path.join(registryDir, '.local-admission-closed'));
    assert.equal(reserve(registryDir, 'UTV2-2208', ['scripts/ops/lease-registry.ts']).code, 'lease_admission_closed');

    // Once the kit lifts the fence, admission is open again.
    fs.rmSync(path.join(registryDir, '.local-admission-closed'), { recursive: true });
    assert.equal(reserve(registryDir, 'UTV2-2208', ['scripts/ops/lease-registry.ts']).code, 'lease_reserved');
  });
});

test('WORK-2026122208: a kit delegation guard blocks overlapping legacy scope only, and the kit bookkeeping files are ignored', () => {
  withTempRegistry((registryDir) => {
    // Shape written by `agent-os lanes delegate` (Agent-OS fc204f8) beside its own records.
    const guard = {
      schema_version: 1,
      issue_id: 'DELEGATION-D2',
      branch: 'agent-os/lane-state',
      executor: 'claude',
      cwd: process.cwd(),
      file_scope_lock: ['scripts/ops'],
      heartbeat_at: '2026-05-18T12:00:00.000Z',
      expires_at: '2026-05-25T12:00:00.000Z',
      owner: OWNER,
      status: 'active',
    };
    fs.writeFileSync(path.join(registryDir, 'DELEGATION-D2.json'), `${JSON.stringify(guard, null, 2)}\n`);
    fs.writeFileSync(path.join(registryDir, '.delegation-d2'), '{}\n');
    fs.writeFileSync(path.join(registryDir, '.registry-id'), 'bd0d2d88-7191-4cff-a340-b26e86bb8319\n');
    fs.writeFileSync(path.join(registryDir, '.shared-authority-import'), '{}\n');

    const inside = reserve(registryDir, 'UTV2-2208', ['scripts/ops/lease-registry.ts']);
    assert.equal(inside.ok, false);
    assert.equal(inside.code, 'lease_conflict');
    assert.equal(!inside.ok && inside.conflicting_lease?.issue_id, 'DELEGATION-D2');

    assert.equal(reserve(registryDir, 'UTV2-2209', ['apps/api/src/server.ts']).code, 'lease_reserved');
    // The legacy reclaim cannot take the partition back; only `lanes undelegate` ends it.
    assert.throws(() => reclaimLease({ issue_id: 'DELEGATION-D2', actor: 'test', reason: 'test' }, { registryDir, laneStatusByIssue: new Map() }), /Invalid issue id/);
  });
});

test('WORK-2026122208: reserveLease serializes on the registry lock the kit takes', () => {
  withTempRegistry((registryDir) => {
    // A lock held by a live process on this host: the reserve waits, then fails closed
    // instead of reading and writing beside the kit.
    fs.writeFileSync(
      path.join(registryDir, '.registry.lock'),
      JSON.stringify({ host: os.hostname(), pid: process.pid, acquired_at: new Date().toISOString() }),
    );
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        `import('./scripts/ops/lease-registry.ts').then((m) => {
          const r = (m.reserveLease ?? m.default.reserveLease)({ issue_id: 'UTV2-2210', branch: 'codex/utv2-2210', executor: 'codex-cli', cwd: process.cwd(),
            file_scope_lock: ['scripts/ops/lease-registry.ts'], owner: ${JSON.stringify(OWNER)} }, { registryDir: ${JSON.stringify(registryDir)} });
          process.stdout.write(JSON.stringify({ code: r.code, message: r.message }));
        });`,
      ],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 60_000 },
    );
    const result = JSON.parse(child.stdout || '{}') as { code?: string; message?: string };
    assert.equal(result.code, 'lease_admission_closed', child.stderr);
    assert.match(result.message ?? '', /Cannot verify local lease admission/);
    assert.equal(fs.existsSync(leasePathForIssue('UTV2-2210', registryDir)), false);
  });
});
