import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import {
  parseRequiredSurfaces,
  publishCoverage,
  renderAnnotations,
  renderSummary,
  resolveExitCode,
  type FlowReport,
} from './coverage.js';
import { PERSONA_DIR_ENV } from './auth-state.js';
import { runSkill } from '../runner.js';
import { apiLaunch, assertInMemory, containedEnv, portInUse } from '../fixtures/smart-form.js';
import { unitTalkAdapter } from '../adapters/unit-talk/index.js';
import { getPersona } from '../personas/index.js';
import type { QASkill } from './types.js';

const flow = (surface: string, outcome: FlowReport['outcome'], reason = 'why'): FlowReport => (
  { surface, flow: 'some_flow', outcome, reason }
);

test('a required surface that could not be tested never exits as a pass or a review', () => {
  assert.equal(resolveExitCode([flow('smart_form', 'not_run')], ['smart_form']), 3);
  assert.equal(resolveExitCode([flow('smart_form', 'not_run'), flow('command_center', 'pass')], ['smart_form']), 3);
});

test('a surface that is not required keeps the existing exit code when it could not be tested', () => {
  assert.equal(resolveExitCode([flow('command_center', 'not_run'), flow('smart_form', 'pass')], ['smart_form']), 1);
  assert.equal(resolveExitCode([flow('smart_form', 'not_run')], []), 1);
});

test('a real failure wins, and only a full pass exits 0', () => {
  assert.equal(resolveExitCode([flow('smart_form', 'not_run'), flow('command_center', 'fail')], ['smart_form']), 2);
  assert.equal(resolveExitCode([flow('smart_form', 'review')], ['smart_form']), 1);
  assert.equal(resolveExitCode([flow('smart_form', 'pass')], ['smart_form']), 0);
});

test('--require-run without a surface is refused instead of requiring nothing', () => {
  assert.deepEqual(parseRequiredSurfaces(undefined), []);
  assert.deepEqual(parseRequiredSurfaces('smart_form, command_center'), ['smart_form', 'command_center']);
  for (const value of [true, '', ' , ', '--fixture']) {
    assert.throws(() => parseRequiredSurfaces(value), /--require-run needs/);
  }
});

test('the summary and annotations say NOT TESTED and why', async () => {
  const reports = [flow('smart_form', 'not_run', 'no saved sign-in\nrun a | b'), flow('command_center', 'not_run')];
  assert.match(renderSummary(reports), /\| smart_form \| some_flow \| NOT TESTED \| no saved sign-in run a \\\| b \|/);

  const [required, optional] = renderAnnotations(reports, ['smart_form']);
  assert.equal(required, '::error title=smart_form some_flow: NOT TESTED::no saved sign-in%0Arun a | b');
  assert.match(optional ?? '', /^::warning title=command_center some_flow: NOT TESTED::/);

  const dir = await mkdtemp(join(tmpdir(), 'qa-coverage-'));
  try {
    const path = join(dir, 'summary.md');
    publishCoverage(reports, ['smart_form'], { GITHUB_STEP_SUMMARY: path });
    assert.match(await readFile(path, 'utf-8'), /NOT TESTED/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a missing saved sign-in is a skipped result, not a crash and not a pass', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qa-coverage-'));
  const previous = process.env[PERSONA_DIR_ENV];
  process.env[PERSONA_DIR_ENV] = join(dir, 'empty');
  const skill: QASkill = {
    id: 'smart-form/needs-auth',
    product: 'unit-talk',
    surface: 'smart_form',
    flow: 'needs_auth',
    supportedPersonas: ['operator'],
    description: 'needs auth',
    requiresAuth: true,
    run: async () => { throw new Error('the browser must not start'); },
  };
  try {
    const result = await runSkill({
      skill,
      persona: getPersona('operator'),
      adapter: unitTalkAdapter,
      env: 'local',
      mode: 'fast',
      artifactsBaseDir: dir,
    });
    assert.equal(result.status, 'SKIP');
    assert.match(result.verdictReason, /Missing Playwright storage state for unit-talk\/operator/);
    assert.equal(result.steps[0]?.status, 'skip');
  } finally {
    if (previous === undefined) delete process.env[PERSONA_DIR_ENV];
    else process.env[PERSONA_DIR_ENV] = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test('the fixture blanks credentials from the shell and from env files', () => {
  const env = containedEnv(
    { PATH: '/bin', DISCORD_BOT_TOKEN: 'real', ALLOWED_CAPPER_EMAILS: 'a@b.c=real' },
    ['SGO_API_KEY', 'OPS_WEBHOOK_URL', 'PORT'],
    { AUTH_SECRET: 'one-time' },
  );
  assert.deepEqual(env, {
    PATH: '/bin',
    DISCORD_BOT_TOKEN: '',
    ALLOWED_CAPPER_EMAILS: '',
    SGO_API_KEY: '',
    OPS_WEBHOOK_URL: '',
    AUTH_SECRET: 'one-time',
  });
});

test('the fixture starts the API where it can find no env file', () => {
  // The API falls back to env files in its working directory for any blank value.
  const { args, cwd } = apiLaunch('/an/empty/dir');
  assert.equal(cwd, '/an/empty/dir');
  assert.ok(isAbsolute(args.at(-1) ?? ''));
});

test('the fixture refuses an API whose data is not in memory', () => {
  assert.doesNotThrow(() => assertInMemory({ persistenceMode: 'in_memory' }));
  assert.throws(() => assertInMemory({ persistenceMode: 'database' }), /reported "database"/);
  assert.throws(() => assertInMemory({}), /reported "undefined"/);
  assert.throws(() => assertInMemory(null));
});

test('the fixture notices a port that is already taken', async () => {
  const server = createServer();
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  assert.equal(await portInUse(address.port), true);
  await new Promise<void>((done) => { server.close(() => done()); });
  assert.equal(await portInUse(address.port), false);
});

test('qa-fast requires Smart Form and lets only exit code 1 through', async () => {
  const workflow = await readFile(resolve(process.cwd(), '.github/workflows/qa-fast.yml'), 'utf-8');
  assert.match(workflow, /pnpm qa:experience --mode fast --changed-only --fixture --require-run smart_form\n/);
  assert.match(workflow, /if \[ "\$exit_code" -eq 1 \]; then\n\s+exit 0\n\s+fi\n\s+exit "\$exit_code"\n/);
});
