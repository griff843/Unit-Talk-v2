// UTV2-1834 — a rollback that restores the image but not the configuration puts
// production into a pairing that was never deployed and never tested. These
// tests hold both halves of the fix: deploy.yml must snapshot the OUTGOING
// configuration before it overwrites anything, and rollback.sh must restore the
// snapshot that matches the tag it is rolling back to.
//
// The structural assertions alone would pass against a snapshot step that
// snapshots the wrong thing, so the last test executes the two shell bodies for
// real against a temp directory and asserts the round trip.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import { parse as parseYaml } from 'yaml';

const REPO_ROOT = process.cwd();
const DEPLOY_WORKFLOW_PATH = resolve(REPO_ROOT, '.github/workflows/deploy.yml');
const ROLLBACK_SCRIPT_PATH = resolve(REPO_ROOT, 'deploy/rollback.sh');

const deployWorkflowSource = readFileSync(DEPLOY_WORKFLOW_PATH, 'utf8');
const rollbackSource = readFileSync(ROLLBACK_SCRIPT_PATH, 'utf8');

const SNAPSHOT_STEP = 'Snapshot outgoing configuration for rollback';
const ENV_WRITE_STEP = 'Write .env.production to server';
const DEPLOY_JOBS = ['canary', 'promote'] as const;
const CONFIG_FILES = ['.env.production', '.env.web', '.env.smart-form'] as const;

type WorkflowRecord = Record<string, unknown>;
type WorkflowStep = Record<string, unknown>;

function jobSteps(jobId: string): WorkflowStep[] {
  const workflow = parseYaml(deployWorkflowSource) as WorkflowRecord;
  const jobs = workflow['jobs'] as WorkflowRecord;
  assert.ok(jobs && typeof jobs === 'object', 'deploy.yml must define jobs');
  const job = jobs[jobId] as WorkflowRecord;
  assert.ok(job && typeof job === 'object', `deploy.yml must define the "${jobId}" job`);
  const steps = job['steps'];
  assert.ok(Array.isArray(steps), `"${jobId}" steps must be an array`);
  return steps as WorkflowStep[];
}

function stepIndex(jobId: string, name: string): number {
  return jobSteps(jobId).findIndex((step) => step && step['name'] === name);
}

function snapshotRunScript(jobId: string): string {
  const step = jobSteps(jobId).find((candidate) => candidate && candidate['name'] === SNAPSHOT_STEP);
  assert.ok(step, `"${jobId}" must contain the "${SNAPSHOT_STEP}" step`);
  const run = (step as WorkflowStep)['run'];
  assert.equal(typeof run, 'string', `"${SNAPSHOT_STEP}" in "${jobId}" must be a run step`);
  return run as string;
}

// The step ships the remote work as a quoted heredoc so nothing expands on the
// runner. Pulling that body back out is what lets the functional test execute
// the exact bytes the deploy would send.
function snapshotRemoteBody(jobId: string): string {
  const script = snapshotRunScript(jobId);
  const match = script.match(/<<'SNAPSHOT_REMOTE'\n([\s\S]*?)\nSNAPSHOT_REMOTE/);
  assert.ok(match, `"${SNAPSHOT_STEP}" in "${jobId}" must send a quoted SNAPSHOT_REMOTE heredoc`);
  return match![1];
}

for (const jobId of DEPLOY_JOBS) {
  test(`${jobId}: snapshots the outgoing configuration before overwriting it`, () => {
    const snapshotAt = stepIndex(jobId, SNAPSHOT_STEP);
    const writeAt = stepIndex(jobId, ENV_WRITE_STEP);

    assert.notEqual(snapshotAt, -1, `"${jobId}" must contain the "${SNAPSHOT_STEP}" step`);
    assert.notEqual(writeAt, -1, `"${jobId}" must contain the "${ENV_WRITE_STEP}" step`);

    // Ordering is the whole control. A snapshot taken after the first env write
    // captures the INCOMING configuration and silently makes rollback useless.
    assert.ok(
      snapshotAt < writeAt,
      `"${SNAPSHOT_STEP}" (index ${snapshotAt}) must precede "${ENV_WRITE_STEP}" (index ${writeAt}) in "${jobId}"`,
    );
  });

  test(`${jobId}: keys the snapshot on the outgoing release, not the incoming tag`, () => {
    const body = snapshotRemoteBody(jobId);

    // .unit-talk-release still holds the OUTGOING tag at this point in the job;
    // it is only advanced after the env writes. Keying on the incoming image tag
    // would name the snapshot after a release that was never configured by it.
    assert.match(body, /cat \.unit-talk-release/, `"${jobId}" must read the outgoing tag from .unit-talk-release`);
    assert.doesNotMatch(
      body,
      /IMAGE_TAG|UNIT_TALK_IMAGE_TAG|github\.sha/,
      `"${jobId}" must not key the snapshot on the incoming image tag`,
    );

    // A host with no prior release has nothing to snapshot; refusing there would
    // make the first deploy of a new host fail for no safety benefit.
    assert.match(body, /if \[ ! -f \.unit-talk-release \]/, `"${jobId}" must tolerate a first-ever deploy`);
  });

  // Kept separate from the keying test so that dropping a file and mis-keying the
  // tag produce distinguishable failures rather than the same red test.
  test(`${jobId}: snapshots every configuration file the deploy overwrites`, () => {
    const body = snapshotRemoteBody(jobId);
    for (const file of CONFIG_FILES) {
      assert.ok(body.includes(file), `"${jobId}" snapshot must cover ${file}`);
    }
  });
}

test('rollback.sh restores the configuration snapshot for the tag it rolls back to', () => {
  for (const file of CONFIG_FILES) {
    assert.ok(rollbackSource.includes(file), `rollback.sh must restore ${file}`);
  }

  // A missing snapshot must not abort the rollback: rolling the code back alone
  // is still strictly better than leaving the failed release running. But it has
  // to say so, or an operator will believe the configuration came back too.
  assert.match(
    rollbackSource,
    /WARNING: no configuration snapshot/,
    'rollback.sh must warn explicitly when no snapshot exists for the tag',
  );

  const restoreBefore = rollbackSource.indexOf('.env.production');
  const composeUp = rollbackSource.indexOf('docker compose up');
  assert.ok(restoreBefore !== -1 && composeUp !== -1, 'rollback.sh must both restore config and start containers');
  assert.ok(
    restoreBefore < composeUp,
    'rollback.sh must restore configuration before starting the containers that read it',
  );
});

/**
 * Windows has no POSIX permission bits: chmod 0600 reads back as 0666 there, so
 * the mode assertions run only on POSIX. The deploy host is Linux, and Linux CI
 * keeps them (decision recorded on #1908; WORK-2026121117). Every byte-level
 * assertion still runs on Windows.
 */
const POSIX_MODES = process.platform !== 'win32';

test('snapshot then rollback restores the exact bytes and mode that were overwritten', () => {
  const dir = mkdtempSync(join(tmpdir(), 'utv2-1834-'));
  const outgoingTag = 'e48106fc0000000000000000000000000000abcd';
  const original: Record<string, string> = {
    '.env.production': 'SUPABASE_URL=https://old.example\nRUNTIME_MODE=fail_closed\n',
    '.env.web': 'NEXT_PUBLIC_API_BASE_URL=https://old.example\n',
    '.env.smart-form': 'ALLOWED_CAPPER_EMAILS=someone@example.com=griff843\n',
  };

  try {
    writeFileSync(join(dir, '.unit-talk-release'), `${outgoingTag}\n`);
    for (const [name, body] of Object.entries(original)) {
      writeFileSync(join(dir, name), body);
      chmodSync(join(dir, name), 0o600);
    }

    // 1. Run the real snapshot body the deploy would ssh to the host.
    const snapshot = spawnSync('bash', ['-s', '--', dir], {
      input: snapshotRemoteBody('promote'),
      encoding: 'utf8',
      cwd: dir,
    });
    assert.equal(snapshot.status, 0, `snapshot body failed: ${snapshot.stderr}`);

    for (const name of CONFIG_FILES) {
      const snapPath = join(dir, `${name}.${outgoingTag}`);
      assert.equal(readFileSync(snapPath, 'utf8'), original[name], `${name} snapshot must be byte-identical`);
      if (POSIX_MODES) assert.equal(statSync(snapPath).mode & 0o777, 0o600, `${name} snapshot must be mode 0600`);
    }

    // 2. Simulate the deploy overwriting every env file in place, exactly as the
    //    "Write .env.* to server" steps do.
    for (const name of CONFIG_FILES) {
      writeFileSync(join(dir, name), 'BROKEN=1\n');
    }
    writeFileSync(join(dir, '.unit-talk-release'), 'aaaaaaaabbbbbbbbccccccccddddddddeeeeeeee\n');

    // 3. Roll back to the outgoing tag using the script's own emitted remote
    //    command, with only the docker lines removed — there is no daemon here.
    const dryRun = spawnSync(
      'bash',
      [ROLLBACK_SCRIPT_PATH, '--dry-run', '--tag', outgoingTag, '--path', dir],
      { encoding: 'utf8', cwd: REPO_ROOT },
    );
    assert.equal(dryRun.status, 0, `rollback dry run failed: ${dryRun.stderr}`);

    const remoteCommand = dryRun.stdout
      .split('\n')
      .filter((line) => !line.includes('docker compose'))
      .filter((line) => !line.startsWith('Rollback dry run passed'))
      .join('\n');
    assert.ok(remoteCommand.includes('.env.smart-form'), 'emitted remote command must carry the restore loop');

    const restore = spawnSync('bash', ['-s'], { input: remoteCommand, encoding: 'utf8', cwd: dir });
    assert.equal(restore.status, 0, `restore failed: ${restore.stderr}`);

    for (const name of CONFIG_FILES) {
      assert.equal(
        readFileSync(join(dir, name), 'utf8'),
        // WORK-2026121520: ingestion is always off after a rollback.
        // WORK-2026121566: so are the worker's pick cards and game threads.
        name === '.env.production'
          ? `${original[name]}\nUNIT_TALK_INGESTOR_AUTORUN=false\nUNIT_TALK_PICK_CARDS_ENABLED=false\nUNIT_TALK_GAME_THREADS_ENABLED=false\n`
          : original[name],
        `${name} must be restored to the configuration that ran with ${outgoingTag}`,
      );
      if (POSIX_MODES) {
        assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600, `${name} must be restored as mode 0600`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rolling back to a tag with no snapshot warns and still rolls the code back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'utv2-1834-nosnap-'));
  const tag = '1111111122222222333333334444444455555555';
  try {
    writeFileSync(join(dir, '.env.production'), 'CURRENT=1\n');
    const dryRun = spawnSync(
      'bash',
      [ROLLBACK_SCRIPT_PATH, '--dry-run', '--tag', tag, '--path', dir],
      { encoding: 'utf8', cwd: REPO_ROOT },
    );
    assert.equal(dryRun.status, 0, `rollback dry run failed: ${dryRun.stderr}`);

    const remoteCommand = dryRun.stdout
      .split('\n')
      .filter((line) => !line.includes('docker compose'))
      .filter((line) => !line.startsWith('Rollback dry run passed'))
      .join('\n');

    const restore = spawnSync('bash', ['-s'], { input: remoteCommand, encoding: 'utf8', cwd: dir });
    assert.equal(restore.status, 0, 'a missing snapshot must not abort the rollback');
    assert.match(
      restore.stderr,
      /WARNING: no configuration snapshot for 1111111122222222333333334444444455555555/,
      'the operator must be told the configuration did not come back',
    );
    // The code half still happened.
    assert.equal(readFileSync(join(dir, '.unit-talk-release'), 'utf8').trim(), tag);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// UTV2-1835 — the snapshot is keyed on .unit-talk-release, which only advances
// after the env writes. That leaves a window: a deploy that fails between the
// two has already replaced the configuration on disk while the release record
// still names the previous, still-running release.
//
// Two behaviours have to hold at once, and they pull in opposite directions:
//
//   - A RETRY after a failed attempt must not overwrite the snapshot, because
//     what is on disk is the failed attempt's configuration.
//   - A REDEPLOY of the same tag (a secret rotation with no code change — the
//     documented recovery from a bad configuration) must refresh it, or the
//     stored copy silently diverges from what is running.
//
// The in-flight marker is the only thing that distinguishes them, so it is
// tested in both directions and its lifecycle is asserted structurally.
const RELEASE_ADVANCE_STEP: Record<(typeof DEPLOY_JOBS)[number], string> = {
  canary: 'Release API canary',
  promote: 'Promote all production containers',
};
const INFLIGHT = '.unit-talk-deploy-inflight';

function seedHost(dir: string, tag: string, config: Record<string, string>): void {
  writeFileSync(join(dir, '.unit-talk-release'), `${tag}\n`);
  for (const [name, body] of Object.entries(config)) {
    writeFileSync(join(dir, name), body);
    chmodSync(join(dir, name), 0o600);
  }
}

function runSnapshot(jobId: (typeof DEPLOY_JOBS)[number], dir: string) {
  return spawnSync('bash', ['-s', '--', dir, 'test-run-id'], {
    input: snapshotRemoteBody(jobId),
    encoding: 'utf8',
    cwd: dir,
  });
}

for (const jobId of DEPLOY_JOBS) {
  // Establishes that the window this defect lives in actually exists. If the
  // release record were advanced before the env writes there would be no
  // window, and the tests below would be guarding nothing.
  test(`${jobId}: the release record advances only after the configuration is written`, () => {
    const writeAt = stepIndex(jobId, ENV_WRITE_STEP);
    const advanceAt = stepIndex(jobId, RELEASE_ADVANCE_STEP[jobId]);
    assert.notEqual(advanceAt, -1, `"${jobId}" must contain "${RELEASE_ADVANCE_STEP[jobId]}"`);
    assert.ok(
      writeAt < advanceAt,
      `"${ENV_WRITE_STEP}" (${writeAt}) must precede "${RELEASE_ADVANCE_STEP[jobId]}" (${advanceAt})`,
    );
  });

  // The marker is only meaningful if it is raised before the writes and cleared
  // at the exact moment the configuration on disk becomes the release's own.
  // A marker that is never cleared would freeze every future snapshot; one that
  // is never raised restores the original defect.
  test(`${jobId}: the in-flight marker is raised by the snapshot and cleared at the release record`, () => {
    assert.match(
      snapshotRemoteBody(jobId),
      new RegExp(`> ${INFLIGHT.replace(/\./g, '\\.')}`),
      `"${SNAPSHOT_STEP}" in "${jobId}" must raise the in-flight marker before the env writes`,
    );
    const advance = jobSteps(jobId).find((s) => s && s['name'] === RELEASE_ADVANCE_STEP[jobId]);
    const run = (advance as WorkflowStep)['run'] as string;
    const releaseAt = run.indexOf('> .unit-talk-release');
    const clearAt = run.indexOf(`rm -f ${INFLIGHT}`);
    assert.ok(clearAt !== -1, `"${RELEASE_ADVANCE_STEP[jobId]}" must clear the in-flight marker`);
    assert.ok(
      releaseAt !== -1 && releaseAt < clearAt,
      'the marker must be cleared only after the release record has advanced',
    );
  });

  test(`${jobId}: a retry after a failed deploy does not overwrite the running release's snapshot`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'utv2-1835-retry-'));
    const runningTag = 'e48106fc9a5eb5904b322833d0968da5ae0b0665';
    const original: Record<string, string> = {
      '.env.production': 'RUNTIME_MODE=fail_closed\n',
      '.env.web': 'NEXT_PUBLIC_API_BASE_URL=https://old.example\n',
      '.env.smart-form': 'ALLOWED_CAPPER_EMAILS=old-shape-that-admits-the-operator\n',
    };
    try {
      seedHost(dir, runningTag, original);

      // Deploy #1: snapshot (which raises the marker), then write the new
      // configuration, then die — before the release record advances. The
      // marker is left behind, exactly as the real job would leave it.
      assert.equal(runSnapshot(jobId, dir).status, 0, 'first snapshot must succeed');
      assert.ok(statSync(join(dir, INFLIGHT)).isFile(), 'the snapshot step must raise the marker');
      for (const name of CONFIG_FILES) {
        writeFileSync(join(dir, name), 'REPLACED_BY_FAILED_DEPLOY=1\n');
      }

      // Deploy #2: the operator retries the same dispatch.
      assert.equal(runSnapshot(jobId, dir).status, 0, 'retry snapshot must succeed');

      for (const name of CONFIG_FILES) {
        assert.equal(
          readFileSync(join(dir, `${name}.${runningTag}`), 'utf8'),
          original[name],
          `${name}.${runningTag} must still hold the configuration that ran with ${runningTag}, ` +
            'not what a failed deploy left behind',
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The counterpart. Without this, "never overwrite" would be indistinguishable
  // from a correct fix while quietly breaking the documented recovery path:
  // edit the secret, re-dispatch the same release.
  test(`${jobId}: redeploying the same tag after a completed deploy refreshes the snapshot`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'utv2-1835-resnap-'));
    const tag = 'e48106fc9a5eb5904b322833d0968da5ae0b0665';
    try {
      seedHost(dir, tag, { '.env.smart-form': 'ALLOWED_CAPPER_EMAILS=admits-nobody\n' });

      // A completed deploy: snapshot ran, and the release step cleared the
      // marker. What is on disk genuinely is this release's configuration.
      assert.equal(runSnapshot(jobId, dir).status, 0, 'first snapshot must succeed');
      rmSync(join(dir, INFLIGHT));

      // The operator corrects the secret and re-dispatches the same release.
      writeFileSync(join(dir, '.env.smart-form'), 'ALLOWED_CAPPER_EMAILS=corrected\n');
      chmodSync(join(dir, '.env.smart-form'), 0o600);
      assert.equal(runSnapshot(jobId, dir).status, 0, 'redeploy snapshot must succeed');

      assert.equal(
        readFileSync(join(dir, `.env.smart-form.${tag}`), 'utf8'),
        'ALLOWED_CAPPER_EMAILS=corrected\n',
        'a completed deploy of the same tag must refresh the snapshot, or the stored ' +
          'copy diverges from the configuration actually running',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${jobId}: pruning never evicts the snapshot for the release on the host`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'utv2-1835-prune-'));
    const runningTag = 'e48106fc9a5eb5904b322833d0968da5ae0b0665';
    const original = 'ALLOWED_CAPPER_EMAILS=old-shape-that-admits-the-operator\n';
    try {
      seedHost(dir, runningTag, { '.env.smart-form': original });

      // Snapshot first, so it is the OLDEST by mtime — the position a
      // mtime-ordered prune evicts from. The marker is left in place so the
      // second run cannot refresh it and mask the eviction.
      assert.equal(runSnapshot(jobId, dir).status, 0, 'snapshot must succeed');

      // Eight newer snapshots, as a run of failed retries at other tags leaves.
      for (let i = 0; i < 8; i += 1) {
        writeFileSync(join(dir, `.env.smart-form.${String(i).repeat(40)}`), `NEWER=${i}\n`);
      }

      assert.equal(runSnapshot(jobId, dir).status, 0, 'second snapshot must succeed');
      assert.equal(
        readFileSync(join(dir, `.env.smart-form.${runningTag}`), 'utf8'),
        original,
        'the snapshot for the release on the host must survive the prune',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

// WORK-2026092403 — the production host kept every release image it ever
// pulled (398 images, 141 GB on 2026-09-24), logged every container without
// rotation, and installed two monitoring cron jobs that could never start.
// The image reclaim is executed for real against a stub `docker`, because a
// structural assertion would pass against a reclaim that removes the image a
// rollback needs.
const RECLAIM_STEP = 'Reclaim superseded release images';
const IMAGE_NAMESPACE = 'ghcr.io/griff843/unit-talk-v2';

function reclaimStep(): WorkflowStep {
  const step = jobSteps('promote').find((candidate) => candidate && candidate['name'] === RECLAIM_STEP);
  assert.ok(step, `promote must contain the "${RECLAIM_STEP}" step`);
  return step as WorkflowStep;
}

function reclaimRemoteBody(): string {
  const run = reclaimStep()['run'];
  assert.equal(typeof run, 'string', `"${RECLAIM_STEP}" must be a run step`);
  const match = (run as string).match(/<<'RECLAIM_REMOTE'\n([\s\S]*?)\nRECLAIM_REMOTE/);
  assert.ok(match, `"${RECLAIM_STEP}" must send a quoted RECLAIM_REMOTE heredoc`);
  return match![1];
}

// A stand-in for the docker CLI: `image ls` lists IMAGES, `image rm` records
// the reference it was asked to remove and refuses any reference in IN_USE,
// exactly as the real CLI refuses an image a container references.
function runReclaim(dir: string, images: string[], inUse: string[]) {
  const bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin]);
  writeFileSync(join(dir, 'images.txt'), images.join('\n') + '\n');
  writeFileSync(join(dir, 'in-use.txt'), inUse.join('\n') + '\n');
  writeFileSync(
    join(bin, 'docker'),
    [
      '#!/usr/bin/env bash',
      `STATE='${dir}'`,
      'case "$1 $2" in',
      '  "image ls") cat "$STATE/images.txt" ;;',
      '  "image rm")',
      '    if grep -qxF "$3" "$STATE/in-use.txt"; then exit 1; fi',
      '    echo "$3" >> "$STATE/removed.txt" ;;',
      '  "system df"*) echo "Images: 1GB (0B reclaimable)" ;;',
      '  *) exit 0 ;;',
      'esac',
      '',
    ].join('\n'),
  );
  chmodSync(join(bin, 'docker'), 0o755);
  const result = spawnSync('bash', ['-s', '--', dir, IMAGE_NAMESPACE], {
    input: reclaimRemoteBody(),
    encoding: 'utf8',
    cwd: dir,
    env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}` },
  });
  let removed: string[] = [];
  try {
    removed = readFileSync(join(dir, 'removed.txt'), 'utf8').split('\n').filter(Boolean);
  } catch {
    removed = [];
  }
  return { result, removed };
}

test('promote reclaims images only after every production check, and cannot fail the deploy', () => {
  const steps = jobSteps('promote');
  const index = stepIndex('promote', RECLAIM_STEP);
  assert.ok(index >= 0, `promote must contain "${RECLAIM_STEP}"`);
  assert.equal(index, steps.length - 1, 'the reclaim must be the last promote step, after every check passed');
  assert.equal(reclaimStep()['continue-on-error'], true, 'a failed reclaim must never fail a deploy');
  assert.doesNotMatch(reclaimRemoteBody(), /--force|\s-f\s|prune -a|system prune/, 'the reclaim must never force-remove');
});

// WORK-2026121520: container limits are chosen against the server's real size,
// so the deploy prints it. A host where either command fails must still pass.
test('reclaim prints the server memory and CPU count, and neither can fail it', () => {
  const stub = (dir: string, name: string, lines: string[]) => {
    const bin = join(dir, 'bin');
    spawnSync('mkdir', ['-p', bin]);
    writeFileSync(join(bin, name), ['#!/usr/bin/env bash', ...lines, ''].join('\n'));
    chmodSync(join(bin, name), 0o755);
  };
  const run = (free: string[], nproc: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'work-2026121520-size-'));
    try {
      writeFileSync(join(dir, '.unit-talk-release'), `${'a'.repeat(40)}\n`);
      stub(dir, 'free', free);
      stub(dir, 'nproc', nproc);
      return runReclaim(dir, [], []).result;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const ok = run(
    [
      '[ "$*" = "-m" ] || exit 1',
      'echo "               total        used        free      shared  buff/cache   available"',
      'echo "Mem:            7751        2210         512          40        5029        5241"',
      'echo "Swap:           2047           3        2044"',
    ],
    ['echo 4'],
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^memory: 7751 MB total, 5241 MB available$/m);
  assert.match(ok.stdout, /^cpu count: 4$/m);

  const broken = run(['exit 1'], ['exit 1']);
  assert.equal(broken.status, 0, 'a host without these commands must not fail the step');
  assert.doesNotMatch(broken.stdout, /^memory:/m);
  assert.match(broken.stdout, /^cpu count: unknown$/m);
});

test('reclaim keeps the running release, the previous one and every snapshotted release', () => {
  const dir = mkdtempSync(join(tmpdir(), 'work-2026092403-'));
  const current = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const previous = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const snapshotted = 'cccccccccccccccccccccccccccccccccccccccc';
  const stale = 'dddddddddddddddddddddddddddddddddddddddd';
  const staleInUse = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  try {
    writeFileSync(join(dir, '.unit-talk-release'), `${current}\n`);
    writeFileSync(join(dir, '.unit-talk-release.previous'), `${previous}\n`);
    writeFileSync(join(dir, `.env.production.${snapshotted}`), 'X=1\n');
    const images = [
      ...[current, previous, snapshotted, stale].map((tag) => `${IMAGE_NAMESPACE}/api:${tag}`),
      `${IMAGE_NAMESPACE}/worker:${stale}`,
      `${IMAGE_NAMESPACE}/api:${staleInUse}`,
      'louislam/uptime-kuma:1',
      `grafana/grafana:${stale}`,
    ];
    const { result, removed } = runReclaim(dir, images, [`${IMAGE_NAMESPACE}/api:${staleInUse}`]);
    assert.equal(result.status, 0, `reclaim body failed: ${result.stderr}`);
    assert.deepEqual(
      removed.sort(),
      [`${IMAGE_NAMESPACE}/api:${stale}`, `${IMAGE_NAMESPACE}/worker:${stale}`].sort(),
      'only superseded Unit Talk release images may be removed',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reclaim removes nothing when the host records no release', () => {
  const dir = mkdtempSync(join(tmpdir(), 'work-2026092403-'));
  try {
    const { result, removed } = runReclaim(dir, [`${IMAGE_NAMESPACE}/api:${'d'.repeat(40)}`], []);
    assert.equal(result.status, 0, `reclaim body failed: ${result.stderr}`);
    assert.deepEqual(removed, [], 'with no release record there is nothing it can prove safe to remove');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every production container rotates its log', () => {
  const compose = parseYaml(
    readFileSync(resolve(REPO_ROOT, 'deploy/production/docker-compose.yml'), 'utf8'),
    { merge: true },
  ) as WorkflowRecord;
  const services = compose['services'] as Record<string, WorkflowRecord>;
  const names = Object.keys(services);
  assert.ok(names.length >= 11, 'the production compose file must define its services');
  for (const name of names) {
    const logging = services[name]!['logging'] as WorkflowRecord | undefined;
    assert.ok(logging, `${name} must declare logging`);
    assert.equal(logging['driver'], 'json-file', `${name} must use the json-file driver`);
    const options = logging['options'] as Record<string, string>;
    assert.ok(options?.['max-size'], `${name} must bound its log size`);
    assert.ok(Number(options?.['max-file']) >= 1, `${name} must bound its log file count`);
  }
});

test('monitoring cron jobs log where the deploy user can write', () => {
  const source = readFileSync(resolve(REPO_ROOT, '.github/workflows/deploy-monitoring.yml'), 'utf8');
  const cronLines = source.split('\n').filter((line) => /\* \* \* \*/.test(line));
  assert.ok(cronLines.length >= 2, 'both monitoring cron jobs must still be installed');
  for (const line of cronLines) {
    assert.doesNotMatch(line, />>\s*\/var\/log\//, `cron must not redirect into /var/log: ${line.trim()}`);
    assert.match(line, />> \$\{LOG_PATH\}\//, `cron must redirect under LOG_PATH: ${line.trim()}`);
  }
  assert.match(source, /LOG_PATH="\$\{DEPLOY_PATH\}\/logs"/, 'LOG_PATH must live under DEPLOY_PATH');
  assert.match(source, /mkdir -p '\$\{LOG_PATH\}'/, 'the log directory must be created before cron uses it');
});

// WORK-2026121520 — every rollback leaves provider ingestion off, without ever
// holding back the API or worker.
function emittedRollback(dir: string, tag: string): string {
  const dryRun = spawnSync('bash', [ROLLBACK_SCRIPT_PATH, '--dry-run', '--tag', tag, '--path', dir], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });
  assert.equal(dryRun.status, 0, dryRun.stderr);
  return dryRun.stdout.split('\n').filter((line) => !line.startsWith('Rollback dry run passed')).join('\n');
}

function runRollback(prepare: (dir: string, tag: string) => void, services = 'api\nworker\ningestor\ncaddy') {
  const dir = mkdtempSync(join(tmpdir(), 'work-1520-rollback-'));
  const tag = '2222222222333333333344444444445555555555';
  try {
    prepare(dir, tag);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'docker'),
      `#!/usr/bin/env bash\necho "$*" >> '${join(dir, 'docker.log')}'\n` +
        `case "$*" in 'compose config --services') printf '%s' '${services}';; esac\n`,
    );
    chmodSync(join(bin, 'docker'), 0o755);
    const result = spawnSync('bash', ['-s'], {
      input: emittedRollback(dir, tag),
      encoding: 'utf8',
      cwd: dir,
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env['PATH']}` },
    });
    const envPath = join(dir, '.env.production');
    return {
      status: result.status,
      log: `${result.stdout}${result.stderr}`,
      env: existsSync(envPath) ? readFileSync(envPath, 'utf8') : null,
      mode: existsSync(envPath) ? statSync(envPath).mode & 0o777 : null,
      docker: readFileSync(join(dir, 'docker.log'), 'utf8').trim().split('\n'),
      released: existsSync(join(dir, '.unit-talk-release')),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// WORK-2026121566: every rollback also adds the worker's two switches, off,
// when the restored file has no line for them.
const SWITCHES_ADDED = 'UNIT_TALK_PICK_CARDS_ENABLED=false\nUNIT_TALK_GAME_THREADS_ENABLED=false\n';

const ENV_WITH_INGESTION = [
  'SYNDICATE_MACHINE_ENABLED=true',
  'UNIT_TALK_INGESTOR_AUTORUN=true',
  'UNIT_TALK_INGESTOR_SCHEDULING_ENABLED=true',
  'UNIT_TALK_WORKER_AUTORUN=true',
  'UNIT_TALK_DISCORD_TARGET_MAP={"a":"1"}',
  '',
].join('\n');

test('a rollback run by hand pulls only images the server lacks', () => {
  const result = runRollback((dir) => writeFileSync(join(dir, '.env.production'), ENV_WITH_INGESTION));
  assert.equal(result.status, 0, result.log);
  // A plain pull needs the registry login, which has expired by then.
  assert.deepEqual(result.docker.filter((call) => call.startsWith('compose pull')), ['compose pull --policy missing']);
});

test('the sign-in allow-list is never in place unreadable during a rollback', () => {
  const list = 'command-center-auth/allowed-emails.txt';
  let script = '';
  const result = runRollback((dir, tag) => {
    writeFileSync(join(dir, '.env.production'), ENV_WITH_INGESTION);
    mkdirSync(join(dir, 'command-center-auth'));
    mkdirSync(join(dir, 'caddy-sites'));
    writeFileSync(join(dir, list), 'old\n');
    writeFileSync(join(dir, `${list}.${tag}`), 'restored\n', { mode: 0o600 });
    writeFileSync(join(dir, `.env.command-center-auth.${tag}`), 'A=1\n');
    writeFileSync(join(dir, `caddy-sites/command-center.caddy.${tag}`), 'site\n');
    script = emittedRollback(dir, tag);
  });
  assert.equal(result.status, 0, result.log);
  // Nothing may copy onto the live path: a copy carries the snapshot's 0600.
  assert.doesNotMatch(script, /cp [^\n]* command-center-auth\/allowed-emails\.txt$/mu);
  assert.match(script, /chmod 644 (\S+)\n\s*mv -f \1 command-center-auth\/allowed-emails\.txt$/mu);
});

for (const [name, prepare] of [
  ['a snapshot that had it on, including an active-mode one', (dir: string, tag: string) => {
    writeFileSync(join(dir, '.env.production'), 'CURRENT=1\n');
    writeFileSync(join(dir, `.env.production.${tag}`), ENV_WITH_INGESTION);
  }],
  ['no snapshot and a current file that had it on', (dir: string) => {
    writeFileSync(join(dir, '.env.production'), ENV_WITH_INGESTION);
  }],
] as const) {
  test(`WORK-2026121520: rollback turns ingestion off with ${name}`, () => {
    const result = runRollback(prepare);
    assert.equal(result.status, 0, result.log);
    assert.equal(
      result.env,
      ENV_WITH_INGESTION.replace('UNIT_TALK_INGESTOR_AUTORUN=true', 'UNIT_TALK_INGESTOR_AUTORUN=false') + SWITCHES_ADDED,
      'only the one line may change, and the two switches are added off',
    );
    if (POSIX_MODES) assert.equal(result.mode, 0o600);
    assert.match(result.log, /provider ingestion is OFF after this rollback.*set the GitHub variable UNIT_TALK_SGO_INGESTION_ENABLED to false/u);
    assert.ok(result.docker.includes('compose up -d --remove-orphans'), 'every service starts as before');
    assert.ok(!result.docker.some((call) => /stop|rm -f/u.test(call)));
    assert.ok(result.released);
  });
}

test('WORK-2026121520: every duplicate or exported autorun line is turned off, and an absent one is added', () => {
  const mixed = runRollback((dir) => {
    writeFileSync(join(dir, '.env.production'), 'UNIT_TALK_INGESTOR_AUTORUN=false\nexport UNIT_TALK_INGESTOR_AUTORUN = true\n');
  });
  assert.equal(mixed.env, 'UNIT_TALK_INGESTOR_AUTORUN=false\nexport UNIT_TALK_INGESTOR_AUTORUN=false\n' + SWITCHES_ADDED);
  const absent = runRollback((dir) => writeFileSync(join(dir, '.env.production'), 'A=1'));
  assert.equal(absent.env, 'A=1\nUNIT_TALK_INGESTOR_AUTORUN=false\n' + SWITCHES_ADDED);
});

for (const [name, services, activation] of [
  ['names every other service', 'api\nworker\ningestor\ncaddy', 'compose up -d --remove-orphans api worker caddy'],
  ['scales the ingestor to zero if the list cannot be read', '', 'compose up -d --remove-orphans --scale ingestor=0'],
] as const) {
  test(`WORK-2026121520: when the edit fails, rollback ${name} and never starts the ingestor`, () => {
    const result = runRollback((dir) => {
      writeFileSync(join(dir, '.env.production'), ENV_WITH_INGESTION);
      // A directory where the temporary file goes makes the edit fail.
      mkdirSync(join(dir, '.env.production.ingestion-off'));
    }, services);
    assert.equal(result.status, 0, result.log);
    assert.equal(result.env, ENV_WITH_INGESTION + SWITCHES_ADDED, 'a failed ingestion edit must leave its line whole');
    assert.match(result.log, /WARNING: could not set UNIT_TALK_INGESTOR_AUTORUN=false - the ingestor is stopped.*set the GitHub variable UNIT_TALK_SGO_INGESTION_ENABLED to false/u);
    assert.doesNotMatch(result.log, /provider ingestion is OFF/u);
    const up = result.docker.filter((call) => call.startsWith('compose up'));
    assert.deepEqual(up.map((call) => call.trim()), [activation]);
    assert.ok(result.docker.includes('compose stop ingestor'));
    assert.ok(result.docker.indexOf('compose stop ingestor') < result.docker.indexOf(up[0]!));
    assert.ok(result.docker.includes('compose rm -f ingestor'));
    assert.ok(result.released, 'the rest of the rollback must complete');
  });
}

// WORK-2026121566 — every rollback leaves the worker's pick cards and game
// threads off, separately from the ingestion edit, and never holds back a service.
const SWITCHES_OFF_MESSAGE =
  /pick cards and game threads are OFF after this rollback.*set the GitHub variables UNIT_TALK_PICK_CARDS_ENABLED and UNIT_TALK_GAME_THREADS_ENABLED to false/u;
const SWITCHES_WARNING =
  /WARNING: could not set UNIT_TALK_PICK_CARDS_ENABLED=false and UNIT_TALK_GAME_THREADS_ENABLED=false - the configuration is left as restored, so pick cards or game threads may be ON/u;

const ENV_WITH_SWITCHES = [
  'SYNDICATE_MACHINE_ENABLED=true',
  'UNIT_TALK_INGESTOR_AUTORUN=false',
  'UNIT_TALK_PICK_CARDS_ENABLED=true',
  'UNIT_TALK_GAME_THREADS_ENABLED=true',
  'UNIT_TALK_GAME_THREADS_CHANNEL_ID=123456789012345678',
  'export UNIT_TALK_PICK_CARDS_ENABLED = true',
  '  UNIT_TALK_GAME_THREADS_ENABLED=yes',
  'UNIT_TALK_PICK_CARDS_ENABLED_NOTE=keep me',
  '',
].join('\n');
const ENV_SWITCHES_OFF = [
  'SYNDICATE_MACHINE_ENABLED=true',
  'UNIT_TALK_INGESTOR_AUTORUN=false',
  'UNIT_TALK_PICK_CARDS_ENABLED=false',
  'UNIT_TALK_GAME_THREADS_ENABLED=false',
  'UNIT_TALK_GAME_THREADS_CHANNEL_ID=123456789012345678',
  'export UNIT_TALK_PICK_CARDS_ENABLED=false',
  '  UNIT_TALK_GAME_THREADS_ENABLED=false',
  'UNIT_TALK_PICK_CARDS_ENABLED_NOTE=keep me',
  '',
].join('\n');

for (const [name, prepare] of [
  ['a snapshot that had them on, twice and with export', (dir: string, tag: string) => {
    writeFileSync(join(dir, '.env.production'), 'CURRENT=1\n');
    writeFileSync(join(dir, `.env.production.${tag}`), ENV_WITH_SWITCHES);
  }],
  ['no snapshot and a current file that had them on', (dir: string) => {
    writeFileSync(join(dir, '.env.production'), ENV_WITH_SWITCHES);
  }],
] as const) {
  test(`WORK-2026121566: rollback turns pick cards and game threads off with ${name}`, () => {
    const result = runRollback(prepare);
    assert.equal(result.status, 0, result.log);
    assert.equal(result.env, ENV_SWITCHES_OFF, 'only the lines that set a switch may change');
    if (POSIX_MODES) assert.equal(result.mode, 0o600);
    assert.match(result.log, SWITCHES_OFF_MESSAGE);
    assert.doesNotMatch(result.log, /WARNING: could not set UNIT_TALK_PICK_CARDS_ENABLED/u);
    assert.ok(result.docker.includes('compose up -d --remove-orphans'), 'every service starts as before');
    assert.ok(result.released);
  });
}

test('WORK-2026121566: missing switch lines are added off, after a line with no newline too', () => {
  const absent = runRollback((dir) => writeFileSync(join(dir, '.env.production'), 'UNIT_TALK_INGESTOR_AUTORUN=false\nA=1'));
  assert.equal(absent.env, 'UNIT_TALK_INGESTOR_AUTORUN=false\nA=1\n' + SWITCHES_ADDED);
  assert.match(absent.log, SWITCHES_OFF_MESSAGE);
  const one = runRollback((dir) =>
    writeFileSync(join(dir, '.env.production'), 'UNIT_TALK_INGESTOR_AUTORUN=false\nUNIT_TALK_GAME_THREADS_ENABLED=true\n'));
  assert.equal(one.env, 'UNIT_TALK_INGESTOR_AUTORUN=false\nUNIT_TALK_GAME_THREADS_ENABLED=false\nUNIT_TALK_PICK_CARDS_ENABLED=false\n');
});

for (const [name, ingestionFails] of [
  ['alone', false],
  ['together with the ingestion edit', true],
] as const) {
  test(`WORK-2026121566: when the switch edit fails ${name}, the file stays whole and every other service starts`, () => {
    const result = runRollback((dir) => {
      writeFileSync(join(dir, '.env.production'), ingestionFails ? ENV_WITH_INGESTION + ENV_WITH_SWITCHES : ENV_WITH_SWITCHES);
      // A directory where the temporary file goes makes the edit fail.
      mkdirSync(join(dir, '.env.production.switches-off'));
      if (ingestionFails) mkdirSync(join(dir, '.env.production.ingestion-off'));
    });
    assert.equal(result.status, 0, result.log);
    assert.equal(result.env, ingestionFails ? ENV_WITH_INGESTION + ENV_WITH_SWITCHES : ENV_WITH_SWITCHES, 'a failed edit must leave the file whole');
    assert.match(result.log, SWITCHES_WARNING);
    assert.doesNotMatch(result.log, /pick cards and game threads are OFF/u);
    const up = result.docker.filter((call) => call.startsWith('compose up')).map((call) => call.trim());
    assert.deepEqual(up, [ingestionFails ? 'compose up -d --remove-orphans api worker caddy' : 'compose up -d --remove-orphans']);
    assert.ok(result.released, 'the rest of the rollback must complete');
  });
}

test('WORK-2026121566: the ingestion edit still happens when the switch edit fails, and the other way round', () => {
  const switchesFail = runRollback((dir) => {
    writeFileSync(join(dir, '.env.production'), ENV_WITH_INGESTION);
    mkdirSync(join(dir, '.env.production.switches-off'));
  });
  assert.equal(switchesFail.env, ENV_WITH_INGESTION.replace('UNIT_TALK_INGESTOR_AUTORUN=true', 'UNIT_TALK_INGESTOR_AUTORUN=false'));
  assert.match(switchesFail.log, /provider ingestion is OFF after this rollback/u);
  const ingestionFail = runRollback((dir) => {
    writeFileSync(join(dir, '.env.production'), ENV_WITH_INGESTION + ENV_WITH_SWITCHES);
    mkdirSync(join(dir, '.env.production.ingestion-off'));
  });
  assert.equal(ingestionFail.env, ENV_WITH_INGESTION + ENV_SWITCHES_OFF);
  assert.match(ingestionFail.log, SWITCHES_OFF_MESSAGE);
});
