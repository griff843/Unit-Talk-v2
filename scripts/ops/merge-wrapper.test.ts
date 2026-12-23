import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildMergeCommand,
  MERGE_TRANSPORT_ENV,
  buildRestPrMergeCommand,
  classifyRestMergeFailure,
  parseRestMergeResponse,
  resolveMergeTransport,
  runAuthorizedPrMerge,
  runMergeWrapper,
  runPreMergeAuthorizationCheck,
  MAIN_SYNC_STASH_MESSAGE,
  MAIN_SYNC_STASH_PATHS,
  type CommandRunner,
} from './merge-wrapper.js';
import { acquireMergeLock, readMergeLock, releaseMergeLock } from './merge-mutex.js';

function withTempOps(
  run: (paths: { lockPath: string; deferredDir: string }) => void,
): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'utv2-merge-wrapper-'));
  try {
    run({
      lockPath: path.join(dir, 'merge-lock.json'),
      deferredDir: path.join(dir, 'deferred-merges'),
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function okRunner(calls: string[][]): CommandRunner {
  return (command, args) => {
    calls.push([command, ...args]);
    return {
      status: 0,
      stdout: Buffer.from('ok'),
      stderr: Buffer.from(''),
      error: undefined,
    };
  };
}

function failRunner(calls: string[][]): CommandRunner {
  return (command, args) => {
    calls.push([command, ...args]);
    return {
      status: 1,
      stdout: Buffer.from(''),
      stderr: Buffer.from('failed'),
      error: undefined,
    };
  };
}

// The wrapper builds the script path with path.join, so on Windows it has backslashes (WORK-2026121103).
const PRE_MERGE_AUTH_SCRIPT = path.join('scripts', 'ops', 'pre-merge-authorization.ts');
const PRE_MERGE_AUTH_COMMAND = ['pnpm', 'exec', 'tsx', PRE_MERGE_AUTH_SCRIPT];

function isPreMergeAuthorizationCall(command: string, args: string[]): boolean {
  return [command, ...args].slice(0, PRE_MERGE_AUTH_COMMAND.length).every(
    (value, index) => value === PRE_MERGE_AUTH_COMMAND[index],
  );
}

/**
 * A CommandRunner for `pr-merge` tests that intercepts the pre-merge
 * authorization subprocess call (UTV2-1592) and answers it with a fixed
 * `authorized` receipt, while delegating every other command (the actual
 * `gh pr merge`, etc.) to a plain ok/fail runner. This lets existing
 * pr-merge tests (written before the authorization gate existed) keep
 * asserting on the merge command itself without a real network call.
 */
function prMergeRunner(options: { authorized: boolean; reason?: string; calls: string[][] }): CommandRunner {
  return (command, args) => {
    options.calls.push([command, ...args]);
    if (isPreMergeAuthorizationCall(command, args)) {
      const receipt = {
        prNumber: 761,
        headSha: 'deadbeef',
        requiredChecks: [],
        pmVerdict: { commentUrl: null, parsedHeadSha: null, valid: options.authorized },
        authorized: options.authorized,
        ...(options.reason ? { reason: options.reason } : {}),
      };
      return {
        status: options.authorized ? 0 : 1,
        stdout: Buffer.from(JSON.stringify(receipt)),
        stderr: Buffer.from(''),
        error: undefined,
      };
    }
    return {
      status: 0,
      stdout: Buffer.from('ok'),
      stderr: Buffer.from(''),
      error: undefined,
    };
  };
}

const BASE_INPUT = {
  issue_id: 'UTV2-1061',
  branch: 'codex/utv2-1061-merge-wrapper',
  pr: '761',
  cwd: process.cwd(),
};

test('buildMergeCommand constructs PR update-branch command', () => {
  const command = buildMergeCommand({
    ...BASE_INPUT,
    operation: 'pr-update-branch',
  });

  assert.deepStrictEqual(command, {
    command: 'gh',
    args: ['api', 'repos/{owner}/{repo}/pulls/761/update-branch', '-X', 'PUT'],
    deferred: false,
  });
});

test('buildMergeCommand constructs immediate squash PR merge command', () => {
  const command = buildMergeCommand({
    ...BASE_INPUT,
    operation: 'pr-merge',
    merge_method: 'squash',
  });

  assert.deepStrictEqual(command, {
    command: 'gh',
    args: ['pr', 'merge', '761', '--squash'],
    deferred: false,
  });
});

test('buildMergeCommand constructs post-merge main sync command', () => {
  const command = buildMergeCommand({
    ...BASE_INPUT,
    operation: 'main-sync',
  });

  assert.deepStrictEqual(command, {
    command: 'git',
    args: ['pull', '--ff-only', 'origin', 'main'],
    deferred: false,
  });
});

test('wrapper fails closed when another unexpired merge lock exists', () => {
  withTempOps(({ lockPath, deferredDir }) => {
    const calls: string[][] = [];
    const held = acquireMergeLock(
      {
        issue_id: 'UTV2-1055',
        branch: 'codex/utv2-1055-merge-mutex',
        pr: '759',
        cwd: process.cwd(),
        reason: 'unit-test-held-lock',
        owner: {
          user: 'codex-test',
          host: 'unit-test',
          pid: 1001,
          session_id: 'held-lock',
        },
        expires_at: '2099-05-18T19:00:00.000Z',
      },
      { lockPath, now: new Date('2026-05-18T18:00:00.000Z') },
    );
    const second = runMergeWrapper(
      {
        ...BASE_INPUT,
        operation: 'pr-update-branch',
      },
      { lockPath, deferredDir, runner: okRunner(calls) },
    );

    assert.strictEqual(held.ok, true);
    assert.strictEqual(second.ok, false);
    assert.strictEqual(second.code, 'merge_wrapper_lock_held');
    assert.deepStrictEqual(calls, []);
  });
});

test('wrapper releases the lock after command failure', () => {
  withTempOps(({ lockPath, deferredDir }) => {
    const calls: string[][] = [];
    const result = runMergeWrapper(
      {
        ...BASE_INPUT,
        operation: 'pr-update-branch',
      },
      { lockPath, deferredDir, runner: failRunner(calls) },
    );
    const lock = readMergeLock(lockPath);

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'merge_wrapper_command_failed');
    assert.deepStrictEqual(calls, [
      ['gh', 'api', 'repos/{owner}/{repo}/pulls/761/update-branch', '-X', 'PUT'],
    ]);
    assert.strictEqual(lock.ok ? lock.lock.status : '', 'released');
  });
});

function mainSyncRunner(options: {
  stashed: boolean;
  pullOk: boolean;
  popConflict?: boolean;
}): { runner: CommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: CommandRunner = (command, args) => {
    calls.push([command, ...args]);

    if (command === 'git' && args[0] === 'stash' && args[1] === 'push') {
      return {
        status: 0,
        stdout: Buffer.from(
          options.stashed
            ? 'Saved working directory and index state On main: ops-merge-wrapper:main-sync:autostash'
            : 'No local changes to save',
        ),
        stderr: Buffer.from(''),
        error: undefined,
      };
    }

    if (command === 'git' && args[0] === 'pull') {
      return {
        status: options.pullOk ? 0 : 1,
        stdout: Buffer.from(options.pullOk ? 'Updating abc123..def456\nFast-forward' : ''),
        stderr: Buffer.from(options.pullOk ? '' : 'fatal: Not possible to fast-forward, aborting.'),
        error: undefined,
      };
    }

    if (command === 'git' && args[0] === 'stash' && args[1] === 'pop') {
      if (options.popConflict) {
        return {
          status: 1,
          stdout: Buffer.from(''),
          stderr: Buffer.from('CONFLICT (modify/delete): docs/06_status/lanes/UTV2-2001.json deleted in HEAD'),
          error: undefined,
        };
      }
      return {
        status: 0,
        stdout: Buffer.from('Dropped refs/stash@{0} (deadbeef)'),
        stderr: Buffer.from(''),
        error: undefined,
      };
    }

    throw new Error(`Unexpected command in mainSyncRunner: ${command} ${args.join(' ')}`);
  };

  return { runner, calls };
}

const MAIN_SYNC_INPUT = {
  issue_id: 'UTV2-2001',
  branch: 'main',
  operation: 'main-sync' as const,
};

// UTV2-1790: `main-sync` now measures the worktree BEFORE it stashes or pulls and
// refuses over a tree that is mid-merge/rebase/cherry-pick/revert, because a
// `--ff-only` pull there can advance a detached HEAD out from under the operation
// in progress and still report success. These fixtures are about the stash/pull/pop
// command SEQUENCE, and their runners answer every vector with a blanket response
// that the pre-flight would correctly read as unanswerable -- so they state their
// clean-worktree premise explicitly instead. The pre-flight itself is proven
// against real git in scripts/ops/ops-merge-wrapper.test.ts.
const CLEAN_WORKTREE_PROBE = (): { clean: boolean; detail: string } => ({
  clean: true,
  detail: 'test fixture posits a clean worktree',
});

test('main-sync: a failed stash over a clean tree releases its own acquisition', () => {
  withTempOps(({ lockPath, deferredDir }) => {
    const calls: string[][] = [];
    let probes = 0;
    const result = runMergeWrapper(MAIN_SYNC_INPUT, {
      lockPath,
      deferredDir,
      runner: failRunner(calls),
      residueProbe: () => {
        probes += 1;
        return CLEAN_WORKTREE_PROBE();
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'merge_wrapper_stash_failed');
    assert.equal(probes, 2, 'measure before stashing and again after the failure');
    assert.equal(calls.length, 1, 'do not pull after stash failure');
    assert.deepEqual(calls[0].slice(0, 3), ['git', 'stash', 'push']);
    assert.equal(result.release?.code, 'merge_lock_released');
    assert.equal(readMergeLock(lockPath).lock?.status, 'released');
  });
});

test('main-sync: nothing to stash runs the pull with no pop', () => {
  withTempOps(({ lockPath, deferredDir }) => {
    const { runner, calls } = mainSyncRunner({ stashed: false, pullOk: true });
    const result = runMergeWrapper(MAIN_SYNC_INPUT, {
      lockPath,
      deferredDir,
      runner,
      residueProbe: CLEAN_WORKTREE_PROBE,
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.ok && result.code, 'merge_wrapper_completed');
    assert.deepStrictEqual(calls, [
      [
        'git',
        'stash',
        'push',
        '--include-untracked',
        '--message',
        MAIN_SYNC_STASH_MESSAGE,
        '--',
        ...MAIN_SYNC_STASH_PATHS,
      ],
      ['git', 'pull', '--ff-only', 'origin', 'main'],
    ]);
    assert.deepStrictEqual(
      result.ok ? result.main_sync_stash : undefined,
      { attempted: true, stashed: false, popped: false },
    );
  });
});

test('main-sync: untracked lane files are stashed, pulled, then popped in order', () => {
  withTempOps(({ lockPath, deferredDir }) => {
    const { runner, calls } = mainSyncRunner({ stashed: true, pullOk: true });
    const result = runMergeWrapper(MAIN_SYNC_INPUT, {
      lockPath,
      deferredDir,
      runner,
      residueProbe: CLEAN_WORKTREE_PROBE,
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.ok && result.code, 'merge_wrapper_completed');
    assert.strictEqual(calls.length, 3);
    assert.deepStrictEqual(calls[0].slice(0, 3), ['git', 'stash', 'push']);
    assert.deepStrictEqual(calls[1], ['git', 'pull', '--ff-only', 'origin', 'main']);
    assert.deepStrictEqual(calls[2], ['git', 'stash', 'pop']);
    assert.deepStrictEqual(
      result.ok ? result.main_sync_stash : undefined,
      { attempted: true, stashed: true, popped: true },
    );
  });
});

test('main-sync: stash is still popped for cleanup when the pull fails', () => {
  withTempOps(({ lockPath, deferredDir }) => {
    const { runner, calls } = mainSyncRunner({ stashed: true, pullOk: false });
    const result = runMergeWrapper(MAIN_SYNC_INPUT, {
      lockPath,
      deferredDir,
      runner,
      residueProbe: CLEAN_WORKTREE_PROBE,
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(!result.ok && result.code, 'merge_wrapper_command_failed');
    assert.deepStrictEqual(calls[1], ['git', 'pull', '--ff-only', 'origin', 'main']);
    assert.deepStrictEqual(calls[2], ['git', 'stash', 'pop']);
    assert.deepStrictEqual(
      !result.ok ? result.main_sync_stash : undefined,
      { attempted: true, stashed: true, popped: true },
    );
  });
});

test('main-sync: a stash pop conflict surfaces a clear error and keeps the stash', () => {
  withTempOps(({ lockPath, deferredDir }) => {
    const { runner, calls } = mainSyncRunner({ stashed: true, pullOk: true, popConflict: true });
    const result = runMergeWrapper(MAIN_SYNC_INPUT, {
      lockPath,
      deferredDir,
      runner,
      residueProbe: CLEAN_WORKTREE_PROBE,
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(!result.ok && result.code, 'merge_wrapper_stash_pop_conflict');
    assert.deepStrictEqual(calls[2], ['git', 'stash', 'pop']);
    assert.match(!result.ok ? result.message : '', /git stash list/);
    assert.match(!result.ok ? result.message : '', /git stash pop/);
    assert.match(!result.ok ? result.message : '', new RegExp(MAIN_SYNC_STASH_MESSAGE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.deepStrictEqual(
      !result.ok ? result.main_sync_stash : undefined,
      { attempted: true, stashed: true, popped: false },
    );
  });
});

test('wrapper records deferred auto-merge after releasing the lock', () => {
  withTempOps(({ lockPath, deferredDir }) => {
    const calls: string[][] = [];
    const result = runMergeWrapper(
      {
        ...BASE_INPUT,
        operation: 'pr-merge',
        auto: true,
        merge_method: 'squash',
      },
      {
        lockPath,
        deferredDir,
        runner: prMergeRunner({ authorized: true, calls }),
        now: new Date('2026-05-18T18:00:00.000Z'),
      },
    );
    const lock = readMergeLock(lockPath);
    const recordPath = path.join(deferredDir, 'UTV2-1061.json');
    const record = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as {
      lock_released: boolean;
      command: string[];
      note: string;
    };

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.code, 'merge_wrapper_deferred');
    assert.deepStrictEqual(calls, [
      ['pnpm', 'exec', 'tsx', PRE_MERGE_AUTH_SCRIPT, '--owner', 'griff843', '--repo', 'Unit-Talk-v2', '--pr', '761'],
      ['gh', 'pr', 'merge', '761', '--squash', '--auto'],
    ]);
    assert.strictEqual(lock.ok ? lock.lock.status : '', 'released');
    assert.strictEqual(record.lock_released, true);
    assert.deepStrictEqual(record.command, [
      'gh',
      'pr',
      'merge',
      '761',
      '--squash',
      '--auto',
    ]);
    assert.match(record.note, /Reconciler or closeout must verify/);
  });
});

test('UTV2-1592: pr-merge invokes the merge runner when pre-merge authorization succeeds', () => {
  withTempOps(({ lockPath, deferredDir }) => {
    const calls: string[][] = [];
    const result = runMergeWrapper(
      {
        ...BASE_INPUT,
        operation: 'pr-merge',
        merge_method: 'squash',
      },
      { lockPath, deferredDir, runner: prMergeRunner({ authorized: true, calls }) },
    );

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.ok && result.code, 'merge_wrapper_completed');
    assert.strictEqual(calls.length, 2);
    assert.deepStrictEqual(calls[1], ['gh', 'pr', 'merge', '761', '--squash']);
  });
});

test('UTV2-1592: pr-merge refuses to invoke the merge runner when pre-merge authorization fails', () => {
  withTempOps(({ lockPath, deferredDir }) => {
    const calls: string[][] = [];
    const result = runMergeWrapper(
      {
        ...BASE_INPUT,
        operation: 'pr-merge',
        merge_method: 'squash',
      },
      {
        lockPath,
        deferredDir,
        runner: prMergeRunner({
          authorized: false,
          reason: 'required checks missing or failing on head deadbeef: Executor Result Validation',
          calls,
        }),
      },
    );
    const lock = readMergeLock(lockPath);

    assert.strictEqual(result.ok, false);
    assert.strictEqual(!result.ok && result.code, 'merge_wrapper_authorization_failed');
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].slice(0, 3), ['pnpm', 'exec', 'tsx']);
    assert.match(!result.ok ? result.message : '', /Executor Result Validation/);
    // The mutex must still be released even though the merge never ran.
    assert.strictEqual(lock.ok ? lock.lock.status : '', 'released');
  });
});

test('UTV2-1592: pre-merge authorization gate does not apply to pr-update-branch or main-sync', () => {
  withTempOps(({ lockPath, deferredDir }) => {
    const calls: string[][] = [];
    // A runner that would fail the authorization JSON contract if the gate
    // were (incorrectly) applied to a non-pr-merge operation -- proves the
    // gate is scoped to pr-merge only.
    const result = runMergeWrapper(
      { ...BASE_INPUT, operation: 'pr-update-branch' },
      { lockPath, deferredDir, runner: okRunner(calls) },
    );

    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(calls, [
      ['gh', 'api', 'repos/{owner}/{repo}/pulls/761/update-branch', '-X', 'PUT'],
    ]);
  });
});

// ---------------------------------------------------------------------------
// UTV2-1592 PM amendment: runPreMergeAuthorizationCheck / runAuthorizedPrMerge
// fail-closed hardening (nonzero exit, timeout/signal, malformed/missing
// output) and the shared authorization-and-merge primitive itself.
// ---------------------------------------------------------------------------

test('UTV2-1592 amendment: an authorized:true receipt is refused when the subprocess exits non-zero', () => {
  const runner: CommandRunner = () => ({
    status: 1,
    stdout: Buffer.from(
      JSON.stringify({
        authorized: true,
        prNumber: 761,
        headSha: 'deadbeef',
        requiredChecks: [],
        pmVerdict: { commentUrl: null, parsedHeadSha: null, valid: true },
      }),
    ),
    stderr: Buffer.from(''),
    error: undefined,
  });

  const result = runPreMergeAuthorizationCheck('761', runner, process.cwd());

  assert.strictEqual(result.authorized, false);
  assert.match(result.reason ?? '', /non-zero status/);
});

test('UTV2-1592 amendment: a subprocess timeout/signal (run.error set) fails closed', () => {
  const runner: CommandRunner = () => ({
    status: null,
    stdout: Buffer.from(''),
    stderr: Buffer.from(''),
    error: Object.assign(new Error('spawnSync pnpm ETIMEDOUT'), { code: 'ETIMEDOUT' }),
  });

  const result = runPreMergeAuthorizationCheck('761', runner, process.cwd());

  assert.strictEqual(result.authorized, false);
  assert.match(result.reason ?? '', /failed to execute/);
});

test('UTV2-1592 amendment: malformed JSON output fails closed', () => {
  const runner: CommandRunner = () => ({
    status: 0,
    stdout: Buffer.from('not valid json{{{'),
    stderr: Buffer.from(''),
    error: undefined,
  });

  const result = runPreMergeAuthorizationCheck('761', runner, process.cwd());

  assert.strictEqual(result.authorized, false);
  assert.match(result.reason ?? '', /no valid receipt/);
});

test('UTV2-1592 amendment: missing output (a silently killed subprocess) fails closed', () => {
  const runner: CommandRunner = () => ({
    status: null,
    stdout: Buffer.from(''),
    stderr: Buffer.from(''),
    error: undefined,
  });

  const result = runPreMergeAuthorizationCheck('761', runner, process.cwd());

  assert.strictEqual(result.authorized, false);
  assert.match(result.reason ?? '', /no valid receipt/);
});

test('UTV2-1592 amendment: runPreMergeAuthorizationCheck passes a bounded (non-zero) timeout to the runner', () => {
  let capturedOptions: { cwd: string; timeoutMs?: number } | undefined;
  const runner: CommandRunner = (_command, _args, options) => {
    capturedOptions = options;
    return {
      status: 0,
      stdout: Buffer.from(JSON.stringify({ authorized: true })),
      stderr: Buffer.from(''),
      error: undefined,
    };
  };

  runPreMergeAuthorizationCheck('761', runner, process.cwd());

  assert.ok(
    typeof capturedOptions?.timeoutMs === 'number' && capturedOptions.timeoutMs > 0,
    'expected a bounded (>0) timeoutMs to be passed to the runner',
  );
});

test('UTV2-1592 amendment: runAuthorizedPrMerge never invokes the merge command when authorization is denied', () => {
  const calls: string[][] = [];
  const runner: CommandRunner = (command, args) => {
    calls.push([command, ...args]);
    return {
      status: 1,
      stdout: Buffer.from(JSON.stringify({ authorized: false, reason: 'denied' })),
      stderr: Buffer.from(''),
      error: undefined,
    };
  };

  const result = runAuthorizedPrMerge({ pr: '761', merge_method: 'squash' }, runner, process.cwd());

  assert.strictEqual(result.authorized, false);
  assert.strictEqual(result.run, undefined);
  assert.strictEqual(calls.length, 1, 'the merge command must never run after a denial');
  assert.deepStrictEqual(calls[0]?.slice(0, 3), ['pnpm', 'exec', 'tsx']);
});

test('UTV2-1592 amendment: runAuthorizedPrMerge invokes the merge command only after authorization succeeds', () => {
  const calls: string[][] = [];
  const runner: CommandRunner = (command, args) => {
    calls.push([command, ...args]);
    if (command === 'pnpm') {
      return {
        status: 0,
        stdout: Buffer.from(JSON.stringify({ authorized: true })),
        stderr: Buffer.from(''),
        error: undefined,
      };
    }
    return { status: 0, stdout: Buffer.from('merged'), stderr: Buffer.from(''), error: undefined };
  };

  const result = runAuthorizedPrMerge({ pr: '761', merge_method: 'squash' }, runner, process.cwd());

  assert.strictEqual(result.authorized, true);
  assert.ok(result.run);
  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual(calls[1], ['gh', 'pr', 'merge', '761', '--squash']);
});

// WORK-2026122301 -- opt-in REST merge transport. Default behaviour is covered
// by the UTV2-1592 tests above and must not move.
const REST_HEAD = 'dc4132a5202321e35131d7d69a560b22e548e4fd';

const REST_MERGE_SHA = '9cf9d2a0000000000000000000000000000000ab';
const REST_MERGED_BODY = JSON.stringify({ sha: REST_MERGE_SHA, merged: true, message: 'Pull Request successfully merged' });

function restTransportRunner(options: {
  receipt: Record<string, unknown>;
  authorizationStatus?: number;
  mergeStdout?: string;
  mergeStatus?: number;
  calls: string[][];
}): CommandRunner {
  return (command, args) => {
    options.calls.push([command, ...args]);
    if (command === 'pnpm') {
      return {
        status: options.authorizationStatus ?? 0,
        stdout: Buffer.from(JSON.stringify(options.receipt)),
        stderr: Buffer.from(''),
        error: undefined,
      };
    }
    return {
      status: options.mergeStatus ?? 0,
      stdout: Buffer.from(options.mergeStdout ?? REST_MERGED_BODY),
      stderr: Buffer.from(''),
      error: undefined,
    };
  };
}

test('WORK-2026122301: resolveMergeTransport defaults to gh-pr-merge and refuses an unknown value', () => {
  assert.deepStrictEqual(resolveMergeTransport({}), { ok: true, transport: 'gh-pr-merge' });
  assert.deepStrictEqual(resolveMergeTransport({ [MERGE_TRANSPORT_ENV]: '  ' }), {
    ok: true,
    transport: 'gh-pr-merge',
  });
  assert.deepStrictEqual(resolveMergeTransport({ [MERGE_TRANSPORT_ENV]: 'rest' }), {
    ok: true,
    transport: 'rest',
  });
  for (const bad of ['REST', 'graphql', 'true', '1', 'rest,gh-pr-merge']) {
    const resolved = resolveMergeTransport({ [MERGE_TRANSPORT_ENV]: bad });
    assert.strictEqual(resolved.ok, false, `"${bad}" must be refused, not defaulted`);
  }
});

test('WORK-2026122301: with no transport set the merge command is exactly the existing gh pr merge', () => {
  const calls: string[][] = [];
  const result = runAuthorizedPrMerge(
    { pr: '761', merge_method: 'squash', env: {} },
    restTransportRunner({ receipt: { authorized: true, headSha: REST_HEAD }, calls }),
    process.cwd(),
  );
  assert.strictEqual(result.authorized, true);
  assert.deepStrictEqual(calls[1], ['gh', 'pr', 'merge', '761', '--squash']);
});

test('WORK-2026122301: rest transport merges over gh api only after authorization, pinned to the authorized head', () => {
  const calls: string[][] = [];
  const result = runAuthorizedPrMerge(
    { pr: '761', merge_method: 'squash', env: { [MERGE_TRANSPORT_ENV]: 'rest' } },
    restTransportRunner({ receipt: { authorized: true, headSha: REST_HEAD }, calls }),
    process.cwd(),
  );
  assert.strictEqual(result.authorized, true);
  assert.ok(result.run);
  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual(calls[0]?.slice(0, 3), ['pnpm', 'exec', 'tsx'], 'authorization runs first');
  assert.deepStrictEqual(calls[1], [
    'gh',
    'api',
    'repos/griff843/Unit-Talk-v2/pulls/761/merge',
    '-X',
    'PUT',
    '-f',
    'merge_method=squash',
    '-f',
    `sha=${REST_HEAD}`,
  ]);
  assert.deepStrictEqual(result.command.args, calls[1]?.slice(1), 'the reported command is the one that ran');
});

test('WORK-2026122301: rest transport never merges when authorization is denied', () => {
  const calls: string[][] = [];
  const result = runAuthorizedPrMerge(
    { pr: '761', env: { [MERGE_TRANSPORT_ENV]: 'rest' } },
    restTransportRunner({
      receipt: { authorized: false, reason: 'denied', headSha: REST_HEAD },
      authorizationStatus: 1,
      calls,
    }),
    process.cwd(),
  );
  assert.strictEqual(result.authorized, false);
  assert.strictEqual(result.run, undefined);
  assert.strictEqual(calls.length, 1);
});

test('WORK-2026122301: rest transport never merges on a clean-exit denial that still names a head SHA', () => {
  const calls: string[][] = [];
  const result = runAuthorizedPrMerge(
    { pr: '761', env: { [MERGE_TRANSPORT_ENV]: 'rest' } },
    restTransportRunner({
      receipt: { authorized: false, reason: 'required check failing', headSha: REST_HEAD },
      authorizationStatus: 0,
      calls,
    }),
    process.cwd(),
  );
  assert.strictEqual(result.authorized, false);
  assert.strictEqual(result.run, undefined);
  assert.strictEqual(calls.length, 1, 'only the authorization check ran');
});

test('WORK-2026122301: rest transport refuses an authorized receipt that names no usable head SHA', () => {
  for (const headSha of [undefined, '', 'dc4132a', REST_HEAD.toUpperCase(), `${REST_HEAD}0`, 42, null]) {
    const calls: string[][] = [];
    const result = runAuthorizedPrMerge(
      { pr: '761', env: { [MERGE_TRANSPORT_ENV]: 'rest' } },
      restTransportRunner({ receipt: { authorized: true, headSha }, calls }),
      process.cwd(),
    );
    assert.strictEqual(result.authorized, false, `headSha=${String(headSha)} must be refused`);
    assert.strictEqual(result.run, undefined);
    assert.strictEqual(calls.length, 1, 'no merge command, and no fallback to gh pr merge');
    assert.match(result.reason ?? '', /full head SHA/);
  }
});

test('WORK-2026122301: rest transport refuses a deferred (--auto) merge instead of merging immediately', () => {
  const calls: string[][] = [];
  const result = runAuthorizedPrMerge(
    { pr: '761', auto: true, env: { [MERGE_TRANSPORT_ENV]: 'rest' } },
    restTransportRunner({ receipt: { authorized: true, headSha: REST_HEAD }, calls }),
    process.cwd(),
  );
  assert.strictEqual(result.authorized, false);
  assert.strictEqual(result.run, undefined);
  assert.strictEqual(calls.length, 1);
  assert.match(result.reason ?? '', /--auto/);
});

test('WORK-2026122301: an unrecognised transport runs nothing at all, not even the authorization check', () => {
  const calls: string[][] = [];
  const result = runAuthorizedPrMerge(
    { pr: '761', env: { [MERGE_TRANSPORT_ENV]: 'graphql' } },
    restTransportRunner({ receipt: { authorized: true, headSha: REST_HEAD }, calls }),
    process.cwd(),
  );
  assert.strictEqual(result.authorized, false);
  assert.strictEqual(result.run, undefined);
  assert.strictEqual(calls.length, 0);
});

test('WORK-2026122301: buildRestPrMergeCommand rejects a non-numeric PR and an unknown method', () => {
  assert.throws(() =>
    buildRestPrMergeCommand({ pr: '761/merge?x=1', expected_head_sha: REST_HEAD }),
  );
  assert.throws(() =>
    buildRestPrMergeCommand({
      pr: '761',
      merge_method: 'fast-forward' as never,
      expected_head_sha: REST_HEAD,
    }),
  );
});

test('WORK-2026122301: pr-merge through runMergeWrapper uses the rest transport and still releases the lock', () => {
  const previous = process.env[MERGE_TRANSPORT_ENV];
  process.env[MERGE_TRANSPORT_ENV] = 'rest';
  try {
    withTempOps(({ lockPath, deferredDir }) => {
      const calls: string[][] = [];
      const result = runMergeWrapper(
        { ...BASE_INPUT, operation: 'pr-merge', merge_method: 'squash' },
        {
          lockPath,
          deferredDir,
          runner: restTransportRunner({ receipt: { authorized: true, headSha: REST_HEAD }, calls }),
        },
      );
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.ok && result.code, 'merge_wrapper_completed');
      assert.strictEqual(calls.length, 2);
      assert.ok(calls[1]?.includes(`sha=${REST_HEAD}`));
      assert.ok(!calls.some((call) => call[1] === 'pr' && call[2] === 'merge'), 'gh pr merge never runs');
      assert.strictEqual(result.ok && result.release?.ok, true, 'the merge lock is released');
    });
  } finally {
    if (previous === undefined) delete process.env[MERGE_TRANSPORT_ENV];
    else process.env[MERGE_TRANSPORT_ENV] = previous;
  }
});

// WORK-2026122301 (review of 9077bbd): the REST response body decides, not the
// exit code.
const UNCONFIRMED_BODIES: Array<[string, string]> = [
  ['merged:false', JSON.stringify({ merged: false, message: 'Base branch was modified' })],
  ['merged missing', JSON.stringify({ sha: REST_MERGE_SHA })],
  ['merged is the string "true"', JSON.stringify({ sha: REST_MERGE_SHA, merged: 'true' })],
  ['no sha', JSON.stringify({ merged: true })],
  ['short sha', JSON.stringify({ merged: true, sha: '9cf9d2a' })],
  ['sha not a string', JSON.stringify({ merged: true, sha: 12345 })],
  ['invalid JSON', '<html>502 Bad Gateway</html>'],
  ['truncated JSON', '{"sha":"9cf9d2a0000000000000000000000000000000ab","merged":tr'],
  ['empty body', ''],
  ['JSON array', JSON.stringify([{ merged: true, sha: REST_MERGE_SHA }])],
  ['JSON null', 'null'],
];

test('WORK-2026122301: parseRestMergeResponse confirms only merged:true with a full merge SHA', () => {
  assert.deepStrictEqual(parseRestMergeResponse(REST_MERGED_BODY), {
    confirmed: true,
    merge_sha: REST_MERGE_SHA,
  });
  for (const [label, body] of UNCONFIRMED_BODIES) {
    const outcome = parseRestMergeResponse(body);
    assert.strictEqual(outcome.confirmed, false, `${label} must not confirm a merge`);
  }
});

test('WORK-2026122301: a clean-exit REST response that does not confirm the merge is never a successful run', () => {
  for (const [label, body] of UNCONFIRMED_BODIES) {
    const calls: string[][] = [];
    const result = runAuthorizedPrMerge(
      { pr: '761', env: { [MERGE_TRANSPORT_ENV]: 'rest' } },
      restTransportRunner({ receipt: { authorized: true, headSha: REST_HEAD }, mergeStdout: body, calls }),
      process.cwd(),
    );
    assert.strictEqual(result.rest?.confirmed, false, label);
    assert.notStrictEqual(result.run?.status, 0, `${label}: run.status must not read as success`);
    assert.match(String(result.run?.stderr), /Do not retry/, label);
    assert.strictEqual(calls.length, 2, `${label}: the merge request is sent once and never repeated`);
  }
});

test('WORK-2026122301: an unconfirmed REST merge is reported as merge_unconfirmed, not completed and not command_failed', () => {
  const previous = process.env[MERGE_TRANSPORT_ENV];
  process.env[MERGE_TRANSPORT_ENV] = 'rest';
  try {
    for (const [label, body] of UNCONFIRMED_BODIES) {
      withTempOps(({ lockPath, deferredDir }) => {
        const calls: string[][] = [];
        const result = runMergeWrapper(
          { ...BASE_INPUT, operation: 'pr-merge', merge_method: 'squash' },
          {
            lockPath,
            deferredDir,
            runner: restTransportRunner({
              receipt: { authorized: true, headSha: REST_HEAD },
              mergeStdout: body,
              calls,
            }),
          },
        );
        assert.strictEqual(result.ok, false, `${label}: must not be ok (ok is what triggers closeout)`);
        assert.strictEqual(result.code, 'merge_wrapper_merge_unconfirmed', label);
        assert.ok(!('merge_sha' in result), `${label}: no merge SHA is reported`);
        assert.match(result.ok ? '' : (result.message ?? ''), /Do not retry and do not run closeout/, label);
        assert.strictEqual(
          calls.filter((call) => call[0] === 'gh').length,
          1,
          `${label}: exactly one merge request, no retry`,
        );
        assert.strictEqual(result.release, undefined, `${label}: no release is reported`);
        assert.strictEqual(
          readMergeLock(lockPath).lock?.status,
          'held',
          `${label}: the merge mutex stays held until the outcome is reconciled`,
        );
        assert.match(result.ok ? '' : (result.message ?? ''), /ops:merge-lock release/, label);
      });
    }
  } finally {
    if (previous === undefined) delete process.env[MERGE_TRANSPORT_ENV];
    else process.env[MERGE_TRANSPORT_ENV] = previous;
  }
});

function restFailureRunner(options: {
  status: number | null;
  stderr: string;
  error?: Error;
  calls: string[][];
}): CommandRunner {
  return (command, args) => {
    options.calls.push([command, ...args]);
    if (command === 'pnpm') {
      return {
        status: 0,
        stdout: Buffer.from(JSON.stringify({ authorized: true, headSha: REST_HEAD })),
        stderr: Buffer.from(''),
        error: undefined,
      };
    }
    return {
      status: options.status,
      stdout: Buffer.from(''),
      stderr: Buffer.from(options.stderr),
      error: options.error,
    };
  };
}

const DEFINITIVE_REJECTIONS: Array<[string, string]> = [
  ['409 head moved', 'gh: Head branch was modified. Review and try the merge again. (HTTP 409)'],
  ['405 not mergeable', 'gh: Pull Request is not mergeable (HTTP 405)'],
  ['403 forbidden', 'gh: Resource not accessible by integration (HTTP 403)'],
  ['422 validation', 'gh: Validation Failed (HTTP 422)'],
];

const UNKNOWN_FAILURES: Array<[string, { status: number | null; stderr: string; error?: Error }]> = [
  ['connection dropped, no HTTP status', { status: 1, stderr: 'Put "https://api.github.com/...": unexpected EOF' }],
  ['502 from GitHub', { status: 1, stderr: 'gh: Server Error (HTTP 502)' }],
  ['504 gateway timeout', { status: 1, stderr: 'gh: (HTTP 504)' }],
  ['mixed 409 and 502', { status: 1, stderr: 'gh: (HTTP 502)\ngh: (HTTP 409)' }],
  ['cancelled (gh exit 2)', { status: 2, stderr: '' }],
  ['killed by signal', { status: null, stderr: '' }],
  ['spawn timeout', { status: null, stderr: '', error: new Error('spawnSync gh ETIMEDOUT') }],
  ['empty stderr', { status: 1, stderr: '' }],
];

test('WORK-2026122301: classifyRestMergeFailure treats only a GitHub 4xx answer as a definitive rejection', () => {
  for (const [label, stderr] of DEFINITIVE_REJECTIONS) {
    const verdict = classifyRestMergeFailure({
      status: 1,
      stdout: Buffer.from(''),
      stderr: Buffer.from(stderr),
      error: undefined,
    });
    assert.strictEqual(verdict.definitive, true, label);
  }
  for (const [label, failure] of UNKNOWN_FAILURES) {
    const verdict = classifyRestMergeFailure({
      status: failure.status,
      stdout: Buffer.from(''),
      stderr: Buffer.from(failure.stderr),
      error: failure.error,
    });
    assert.strictEqual(verdict.definitive, false, `${label} must not be read as a rejection`);
  }
});

test('WORK-2026122301: a REST merge GitHub rejects with a 4xx stays an ordinary command failure and releases the lock', () => {
  const previous = process.env[MERGE_TRANSPORT_ENV];
  process.env[MERGE_TRANSPORT_ENV] = 'rest';
  try {
    for (const [label, stderr] of DEFINITIVE_REJECTIONS) {
      withTempOps(({ lockPath, deferredDir }) => {
        const calls: string[][] = [];
        const result = runMergeWrapper(
          { ...BASE_INPUT, operation: 'pr-merge', merge_method: 'squash' },
          { lockPath, deferredDir, runner: restFailureRunner({ status: 1, stderr, calls }) },
        );
        assert.strictEqual(result.ok, false, label);
        assert.strictEqual(result.code, 'merge_wrapper_command_failed', label);
        assert.strictEqual(readMergeLock(lockPath).lock?.status, 'released', label);
      });
    }
  } finally {
    if (previous === undefined) delete process.env[MERGE_TRANSPORT_ENV];
    else process.env[MERGE_TRANSPORT_ENV] = previous;
  }
});

test('WORK-2026122301: a REST merge that fails without a definitive rejection is unconfirmed and keeps the lock', () => {
  const previous = process.env[MERGE_TRANSPORT_ENV];
  process.env[MERGE_TRANSPORT_ENV] = 'rest';
  try {
    for (const [label, failure] of UNKNOWN_FAILURES) {
      withTempOps(({ lockPath, deferredDir }) => {
        const calls: string[][] = [];
        const result = runMergeWrapper(
          { ...BASE_INPUT, operation: 'pr-merge', merge_method: 'squash' },
          { lockPath, deferredDir, runner: restFailureRunner({ ...failure, calls }) },
        );
        assert.strictEqual(result.ok, false, label);
        assert.strictEqual(result.code, 'merge_wrapper_merge_unconfirmed', label);
        assert.strictEqual(result.release, undefined, label);
        assert.strictEqual(readMergeLock(lockPath).lock?.status, 'held', label);
        assert.strictEqual(calls.filter((call) => call[0] === 'gh').length, 1, `${label}: no retry`);
      });
    }
  } finally {
    if (previous === undefined) delete process.env[MERGE_TRANSPORT_ENV];
    else process.env[MERGE_TRANSPORT_ENV] = previous;
  }
});

test('WORK-2026122301: on the default transport a failed gh pr merge is unchanged: command_failed, lock released', () => {
  withTempOps(({ lockPath, deferredDir }) => {
    const calls: string[][] = [];
    const result = runMergeWrapper(
      { ...BASE_INPUT, operation: 'pr-merge', merge_method: 'squash' },
      { lockPath, deferredDir, runner: restFailureRunner({ status: 1, stderr: 'unexpected EOF', calls }) },
    );
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'merge_wrapper_command_failed');
    assert.strictEqual(readMergeLock(lockPath).lock?.status, 'released');
  });
});

test('WORK-2026122301: a confirmed REST merge reports the merge SHA GitHub returned', () => {
  const previous = process.env[MERGE_TRANSPORT_ENV];
  process.env[MERGE_TRANSPORT_ENV] = 'rest';
  try {
    withTempOps(({ lockPath, deferredDir }) => {
      const calls: string[][] = [];
      const result = runMergeWrapper(
        { ...BASE_INPUT, operation: 'pr-merge', merge_method: 'squash' },
        {
          lockPath,
          deferredDir,
          runner: restTransportRunner({ receipt: { authorized: true, headSha: REST_HEAD }, calls }),
        },
      );
      assert.strictEqual(result.ok && result.code, 'merge_wrapper_completed');
      assert.strictEqual(result.ok && result.merge_sha, REST_MERGE_SHA);
      assert.deepStrictEqual(
        result.command,
        calls[1],
        'the reported command is the REST request that ran, not the default gh pr merge vector',
      );
    });
  } finally {
    if (previous === undefined) delete process.env[MERGE_TRANSPORT_ENV];
    else process.env[MERGE_TRANSPORT_ENV] = previous;
  }
});

test('WORK-2026122301: the default transport never reports a merge_sha and ignores the response body', () => {
  withTempOps(({ lockPath, deferredDir }) => {
    const calls: string[][] = [];
    const result = runMergeWrapper(
      { ...BASE_INPUT, operation: 'pr-merge', merge_method: 'squash' },
      {
        lockPath,
        deferredDir,
        runner: restTransportRunner({
          receipt: { authorized: true, headSha: REST_HEAD },
          mergeStdout: 'not json at all',
          calls,
        }),
      },
    );
    assert.strictEqual(result.ok && result.code, 'merge_wrapper_completed');
    assert.ok(!('merge_sha' in result));
    assert.deepStrictEqual(calls[1], ['gh', 'pr', 'merge', '761', '--squash']);
  });
});

test('UTV2-1592: buildMergeCommand({ operation: "pr-merge" }) is never executed anywhere outside runAuthorizedPrMerge', () => {
  const dirname = path.dirname(fileURLToPath(import.meta.url));
  const mergeWrapperSource = fs.readFileSync(path.join(dirname, 'merge-wrapper.ts'), 'utf8');
  const opsMergeWrapperSource = fs.readFileSync(path.join(dirname, 'ops-merge-wrapper.ts'), 'utf8');

  // merge-train's drain (ops-merge-wrapper.ts) must not construct its own
  // 'pr-merge' command directly -- it must go through the shared primitive.
  assert.doesNotMatch(opsMergeWrapperSource, /buildMergeCommand\(\{\s*\n?\s*operation:\s*'pr-merge'/);
  assert.match(opsMergeWrapperSource, /runAuthorizedPrMerge\(/);

  // runAuthorizedPrMerge must be called exactly once in merge-wrapper.ts
  // beyond its own declaration (inside runMergeWrapper's pr-merge branch).
  // If a second direct pr-merge execution path is ever added here, this
  // count changes and the test fails -- the mechanical proxy for "every
  // buildMergeCommand()-for-pr-merge execution path is authorization-gated".
  const occurrences = mergeWrapperSource.match(/runAuthorizedPrMerge\(/g) ?? [];
  assert.strictEqual(
    occurrences.length,
    2,
    `expected exactly 2 occurrences of "runAuthorizedPrMerge(" (1 declaration + 1 call site), found ${occurrences.length}`,
  );
});


test('wrapper cleanup proves its own acquisition when the same lane acquires a replacement', () => {
  withTempOps(({ lockPath, deferredDir }) => {
    let replacement: ReturnType<typeof acquireMergeLock> | undefined;
    const result = runMergeWrapper({
      issue_id: 'UTV2-1055', branch: 'codex/utv2-1055', operation: 'pr-update-branch', pr: '1055',
    }, {
      lockPath, deferredDir,
      runner: () => {
        const held = readMergeLock(lockPath);
        assert(held.ok);
        assert(releaseMergeLock({ issue_id: held.lock.issue_id, expected: held.lock }, { lockPath }).ok);
        replacement = acquireMergeLock({ ...held.lock, owner: { ...held.lock.owner, session_id: 'replacement' } }, { lockPath });
        assert(replacement.ok);
        return { status: 0, stdout: Buffer.from('ok'), stderr: Buffer.from('') };
      },
    });
    assert.equal(result.release?.code, 'merge_lock_owner_mismatch');
    assert.deepEqual(readMergeLock(lockPath).lock, replacement?.lock);
  });
});
