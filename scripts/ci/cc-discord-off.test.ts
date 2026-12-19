import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  readFileSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

function exercise(scenario: string) {
  const run = spawnSync(
    'python3',
    ['-I', 'scripts/ci/cc-release-test.py', scenario],
    {
      encoding: 'utf8',
      timeout: 10000,
      env: { PATH: process.env.PATH },
    },
  );
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout) as {
    result: string;
    calls: string[];
    pending: boolean;
    time: number;
    receipt: string | null;
    actual: string | null;
  };
}

test('CC activation and separate pinned reversal observe the longer retry interval', () => {
  const forward = exercise('success');
  assert.equal(forward.result, 'ok');
  assert.equal(forward.receipt, 'success');
  assert.equal(forward.actual, 'b');
  assert.equal(forward.time, 1310);
  const back = exercise('rollback');
  assert.deepEqual(back.calls, ['b', 'a']);
  assert.equal(back.actual, null);
  assert.equal(back.pending, false);
  assert.equal(back.receipt, 'rejoined');
  assert.equal(back.time, 1620);
  for (const scenario of [
    'repeat',
    'wrong-history',
    'stack-drift',
    'stacked',
  ]) {
    const refused = exercise(scenario);
    assert.equal(refused.result, 'Hold');
    assert.deepEqual(refused.calls, ['b']);
  }
});

for (const scenario of [
  'gateway',
  'missing',
  'stale',
  'partial',
  'delivery',
  'webhook',
  'pull',
  'busy',
  'full-writer',
  'hold',
  'bad-sha',
  'wrong-digest',
  'incompatible',
]) {
  test('preflight refuses ' + scenario + ' without replacement', () => {
    const run = exercise(scenario);
    assert.notEqual(run.result, 'ok');
    assert.deepEqual(run.calls, []);
    assert.equal(run.pending, false);
    assert.equal(run.actual, null);
  });
}

for (const scenario of [
  'startup',
  'smoke',
  'late-gap',
  'failed-restore',
  'lost-lock',
  'disconnect',
  'drift',
  'deny-lost',
  'cancel',
  'unauthorized',
]) {
  test('failure remains visible for ' + scenario, () => {
    const run = exercise(scenario);
    const restored = ['startup', 'smoke'].includes(scenario);
    const attempted =
      restored || ['late-gap', 'failed-restore'].includes(scenario);
    assert.notEqual(run.result, 'ok');
    assert.deepEqual(run.calls, attempted ? ['b', 'a'] : ['b']);
    assert.equal(run.actual, null);
    assert.equal(run.pending, !restored);
    assert.equal(run.receipt, restored ? 'restored' : 'unresolved');
  });
}

test('manual workflow shares concurrency and cannot run standard activation', () => {
  const source = readFileSync('.github/workflows/cc-discord-off.yml', 'utf8');
  const flow = parse(source);
  assert.deepEqual(Object.keys(flow.on), ['workflow_dispatch']);
  assert.equal(flow.on.workflow_dispatch.inputs.mode.default, 'hold');
  assert.deepEqual(
    flow.concurrency,
    parse(readFileSync('.github/workflows/deploy.yml', 'utf8')).concurrency,
  );
  assert.equal(flow.jobs.request.environment, 'production');
  assert.doesNotMatch(
    source,
    /deploy-commands|discord-bot|webhook|docker compose|rollback.sh|ssh-keyscan/,
  );
  assert.match(source, /StrictHostKeyChecking=yes/);
});

test('full-stack claim, restore and prune refuse a split or interrupted release', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-writer-'));
  try {
    const workflow = readFileSync('.github/workflows/deploy.yml', 'utf8');
    const claim = parse(workflow)
      .jobs.canary.steps.find(
        (step: { name: string }) => step.name === 'Fence other release writers',
      )
      .run.split("<<'WRITER'\n")[1]
      .split('\nWRITER')[0];
    const dry = spawnSync(
      'bash',
      ['deploy/rollback.sh', '--tag', 'abc1234', '--dry-run', '--path', dir],
      { encoding: 'utf8' },
    );
    assert.equal(dry.status, 0);
    mkdirSync(join(dir, '.cc-release'));
    for (const name of ['pending', 'current']) {
      const path = join(dir, '.cc-release', name + '.json');
      writeFileSync(path, '{}');
      assert.equal(
        spawnSync('bash', ['-c', claim, 'claim', dir, '1-1']).status,
        1,
      );
      const guard = dry.stdout.slice(
        dry.stdout.indexOf('set -eu'),
        dry.stdout.indexOf('if [ -f .unit-talk-release'),
      );
      assert.equal(spawnSync('bash', ['-c', guard]).status, 1);
      rmSync(path);
    }
    assert.match(
      workflow.split("<<'RECLAIM_REMOTE'")[1],
      /test ! -e \.cc-release\/current.json/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('existing pending journal prevents takeover', () => {
  const run = exercise('pending');
  assert.equal(run.result, 'Hold');
  assert.equal(run.pending, true);
  assert.deepEqual(run.calls, []);
});

for (const scenario of [
  'changed-approval',
  'expired',
  'unknown-target',
  ...[
    'gateway',
    'rest',
    'webhook',
    'proxy',
    'blocked',
    'enqueue',
    'retry',
    'claim',
    'send',
  ].map((name) => 'counter-' + name),
]) {
  test('evidence rejects ' + scenario, () => {
    const run = exercise(scenario);
    assert.equal(run.result, 'Hold');
    assert.deepEqual(run.calls, []);
  });
}

test('actual host command builder pins both images and only replaces CC in either direction', () => {
  const captured = spawnSync(
    'python3',
    ['-I', 'scripts/ci/cc-release-test.py', 'host'],
    { encoding: 'utf8', env: { PATH: process.env.PATH } },
  );
  assert.equal(captured.status, 0, captured.stderr);
  const commands = JSON.parse(captured.stdout) as [string[], unknown][];
  assert.equal(commands.length, 6);
  const repo = 'ghcr.io/griff843/unit-talk-v2/command-center@sha256:';
  for (const [index, digit] of ['a', 'b'].entries()) {
    const hash = digit.repeat(64);
    assert.deepEqual(commands[index * 2][0], [
      'docker',
      'image',
      'inspect',
      repo + hash,
    ]);
    assert.deepEqual(commands[index * 2 + 1][0], [
      'docker',
      'tag',
      repo + hash,
      'unit-talk-cc-retain:' + hash,
    ]);
    const [args, override] = commands[5 - index];
    assert.deepEqual(args.slice(args.indexOf('up')), [
      'up',
      '-d',
      '--no-deps',
      '--no-build',
      '--pull',
      'never',
      '--wait',
      '--wait-timeout',
      '90',
      'command-center',
    ]);
    assert.deepEqual(override, {
      services: { 'command-center': { image: repo + hash } },
    });
  }
});

test('workflow rejects bad request and mismatched host receipt using a local stub', () => {
  const flow = parse(
    readFileSync('.github/workflows/cc-discord-off.yml', 'utf8'),
  );
  const [validate, submit] = flow.jobs.request.steps as { run: string }[];
  const dir = mkdtempSync(join(tmpdir(), 'cc-request-'));
  try {
    const env = {
      PATH: dir + ':' + process.env.PATH,
      RUNNER_TEMP: dir,
      TMPDIR: dir,
      MODE: 'discord-off',
      OP: 'deploy',
      GITHUB_SHA: 'a'.repeat(40),
      GITHUB_REF: 'refs/heads/main',
      GITHUB_RUN_ID: '42',
      GITHUB_RUN_ATTEMPT: '1',
      PRIOR: 'sha256:' + 'a'.repeat(64),
      TARGET: 'sha256:' + 'b'.repeat(64),
      CC_HOST: 'fixture.invalid',
      CC_KEY: 'fixture',
      CC_HOST_KEY: 'fixture',
      GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    };
    const run = (script: string, overrides = {}) =>
      spawnSync('bash', ['-c', script], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...env, ...overrides },
        timeout: 5000,
      });
    for (const bad of [
      { MODE: 'hold' },
      { PRIOR: env.TARGET },
      { OP: 'activate' },
      { TARGET: 'latest' },
      { GITHUB_REF: 'refs/heads/other' },
    ])
      assert.notEqual(run(validate.run, bad).status, 0);
    assert.equal(run(validate.run).status, 0);
    // The test shell supplies a function, never the system SSH client.
    const submitWithStub = (body: string) =>
      run('ssh() { ' + body + '; }\n' + submit.run);
    assert.notEqual(submitWithStub('true').status, 0);
    assert.notEqual(submitWithStub("echo '{}'").status, 0);
    const accepted = submitWithStub("jq '{verified:.}'");
    assert.equal(accepted.status, 0, accepted.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('full-stack claim and release serialize with the same host directory', () => {
  const workflow = parse(readFileSync('.github/workflows/deploy.yml', 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), 'cc-claim-'));
  try {
    const run = (job: string, owner: string) => {
      const step = workflow.jobs[job].steps.find((s: { run?: string }) =>
        s.run?.includes("<<'WRITER'"),
      );
      const code = step.run.split("<<'WRITER'\n")[1].split('\nWRITER')[0];
      return spawnSync('bash', ['-c', code, 'fixture', dir, owner]).status;
    };
    assert.equal(run('canary', '42-1'), 0);
    assert.notEqual(run('canary', '43-1'), 0);
    assert.notEqual(run('promote', '43-1'), 0);
    assert.equal(run('promote', '42-1'), 0);
    assert.notEqual(run('smoke', '43-1'), 0);
    assert.equal(run('smoke', '42-1'), 0);
    assert.equal(run('canary', '43-1'), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host adapter uses read-only smoke and restores on a failed sign-in boundary', () => {
  assert.deepEqual(exercise('adapter'), { calls: ['b'], receipt: 'success' });
  assert.deepEqual(exercise('edge'), {
    calls: ['b', 'a'],
    receipt: 'restored',
  });
});

test('pre-activation failures release the fence only on a proven intact prior', () => {
  for (const scenario of ['pre-failure', 'pre-cancel', 'pre-drift']) {
    const run = exercise(scenario);
    assert.notEqual(run.result, 'ok');
    assert.deepEqual(run.calls, []);
    assert.equal(run.pending, scenario === 'pre-drift');
    assert.equal(run.receipt, run.pending ? 'unresolved' : 'refused');
  }
});

test('recovery checks terminal attempt and host owner without starting a rollback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-recover-'));
  try {
    const marker = join(dir, '.unit-talk-full-writer');
    const inflight = join(dir, '.unit-talk-deploy-inflight');
    writeFileSync(marker, '42-1');
    writeFileSync(inflight, '42');
    writeFileSync(join(dir, '.unit-talk-writer.lock'), '');
    const recover = (status: string, owner: string, idle = true) =>
      spawnSync(
        'bash',
        [
          '-c',
          [
            'gh() { echo "$RESPONSE"; }',
            'ssh() { bash -s -- "$ROOT" "$OWNER"; }',
            'source deploy/rollback.sh "$@"',
          ].join('\n'),
          'fixture',
          '--reconcile-writer',
          owner,
          ...(idle ? ['--confirmed-idle'] : []),
          '--host',
          'fixture.invalid',
          '--user',
          'test',
          '--path',
          dir,
        ],
        {
          env: {
            PATH: process.env.PATH,
            ROOT: dir,
            OWNER: owner,
            RESPONSE: JSON.stringify({
              id: 42,
              run_attempt: 1,
              path: '.github/workflows/deploy.yml',
              status,
            }),
          },
        },
      ).status;
    assert.notEqual(recover('completed', '42-1', false), 0);
    assert.notEqual(recover('in_progress', '42-1'), 0);
    assert.notEqual(recover('completed', '42-2'), 0);
    assert.equal(readFileSync(marker, 'utf8'), '42-1');
    writeFileSync(marker, '43-1');
    assert.notEqual(recover('completed', '42-1'), 0);
    assert.equal(readFileSync(marker, 'utf8'), '43-1');
    writeFileSync(marker, '42-1');
    assert.equal(recover('completed', '42-1'), 0);
    assert.equal(readFileSync(inflight, 'utf8'), '42');
    assert.throws(() => readFileSync(marker), { code: 'ENOENT' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pinned rollback requires current approval and healthy destination even with a broken split', () => {
  for (const scenario of ['unhealthy-split', 'fresh-restart']) {
    const run = exercise(scenario);
    assert.deepEqual(run.calls, ['b', 'a']);
    assert.equal(run.receipt, 'rejoined');
    assert.equal(run.pending, false);
    assert.equal(run.actual, null);
  }
  const stale = exercise('unapproved-restart');
  assert.deepEqual(stale.calls, ['b']);
  assert.equal(stale.result, 'Hold');
  const unhealthy = exercise('bad-target');
  assert.deepEqual(unhealthy.calls, ['b', 'a']);
  assert.equal(unhealthy.pending, true);
  assert.equal(unhealthy.receipt, 'unresolved');
});

test('only a definitive Compose failure with the same running instance can release the marker', () => {
  for (const scenario of [
    'compose-unchanged',
    'compose-changed',
    'compose-timeout',
  ]) {
    const run = exercise(scenario);
    assert.deepEqual(run.calls, ['b']);
    assert.equal(run.pending, scenario !== 'compose-unchanged');
    assert.equal(run.receipt, run.pending ? 'unresolved' : 'refused');
  }
});

test('API down after rollback needs separate metadata-only retirement of the pinned running stack', () => {
  for (const scenario of [
    'recover-down',
    'recover-restart',
    'recover-interrupted',
  ]) {
    const run = exercise(scenario);
    assert.equal(run.result, 'ok');
    assert.deepEqual(run.calls, ['b', 'a']);
    assert.equal(run.pending, false);
    assert.equal(run.actual, null);
    assert.equal(run.receipt, 'reconciled');
    assert.equal(run.time, 1620);
  }
  for (const reason of [
    'wrong',
    'busy',
    'stopped',
    'wrong-image',
    'unapproved-restart',
    'drift',
    'gap',
  ]) {
    const run = exercise('recover-' + reason);
    assert.notEqual(run.result, 'ok', reason);
    assert.deepEqual(run.calls, ['b', 'a']);
    assert.equal(run.pending, true);
    assert.equal(run.actual, 'b');
  }
});

test('interrupted deployments can settle only to a verified stack or a fenced split', () => {
  for (const scenario of [
    'interrupted-prior',
    'interrupted-split',
    'interrupted-split-rollback',
  ]) {
    const run = exercise(scenario);
    assert.equal(run.result, 'ok');
    assert.equal(run.pending, false);
    assert.equal(run.actual, scenario === 'interrupted-split' ? 'b' : null);
    assert.deepEqual(
      run.calls,
      scenario.endsWith('rollback') ? ['b', 'a'] : ['b'],
    );
  }
});

test('restart allowance ignores dynamic endpoint leases and binds network configuration', () => {
  assert.equal(exercise('network').result, 'ok');
});

test('API outage during deploy and restore permits metadata recovery only after stack return', () => {
  const run = exercise('interrupted-api');
  assert.deepEqual(run.calls, ['b', 'a']);
  assert.equal(run.receipt, 'reconciled');
  assert.equal(run.pending, false);
  assert.equal(run.actual, null);
});
