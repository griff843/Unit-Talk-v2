// Loaded by merge-gate-verdict.test.ts, which test:ops runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { findOwnerReservedPaths, RESERVED_GROUPS } from './owner-reserved-paths.cjs';
import { ROOT } from './shared.js';

const WORKFLOWS = path.join(ROOT, '.github/workflows');
const PACKAGE_SCRIPTS = (
  JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
).scripts;

// Credentials that reach production data, production hosts, members, or main.
const PRODUCTION_SECRET = /^(?:SUPABASE_|UNIT_TALK_WAREHOUSE_|UNIT_TALK_DEPLOY_SSH_KEY$|DISCORD_BOT_TOKEN$|SYNC_BOT_TOKEN$)/;

const PACKAGE_DIRS = new Map(
  fs.readdirSync(path.join(ROOT, 'packages')).flatMap((dir): Array<[string, string]> => {
    const file = path.join(ROOT, 'packages', dir, 'package.json');
    return fs.existsSync(file)
      ? [[(JSON.parse(fs.readFileSync(file, 'utf8')) as { name: string }).name, `packages/${dir}`]]
      : [];
  }),
);

const PRODUCTION_SECRET_USE = new RegExp(`secrets\\.(?:${PRODUCTION_SECRET.source.slice(1)})`.replaceAll('$', '\\b'));

/** The repository path an import names, before its extension is resolved; null for anything installed. */
function importTarget(from: string, specifier: string): string | null {
  if (specifier.startsWith('.')) return path.posix.join(path.posix.dirname(from), specifier);
  const [scope, name, ...rest] = specifier.split('/');
  const dir = PACKAGE_DIRS.get(`${scope}/${name}`);
  return dir ? path.posix.join(dir, 'src', rest.join('/') || 'index') : null;
}

/** Repository files a workflow runs, directly, through package.json, or by import. */
function scriptsReachedBy(text: string, seen = new Set<string>()): Set<string> {
  const reached = new Set<string>();
  for (const [file] of text.matchAll(/(?:scripts|deploy)\/[\w./-]+\.\w+/g)) {
    if (fs.existsSync(path.join(ROOT, file))) reached.add(file);
  }
  for (const [, name = ''] of text.matchAll(/pnpm (?:run )?(?:-s |--silent )?([a-z][\w:-]*)/g)) {
    const command = PACKAGE_SCRIPTS[name];
    if (!command || seen.has(name)) continue;
    seen.add(name);
    for (const file of scriptsReachedBy(command, seen)) reached.add(file);
  }
  const queue = [...reached];
  for (let file = queue.pop(); file; file = queue.pop()) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const [, specifier = ''] of source.matchAll(/(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const target = importTarget(file, specifier);
      if (!target) continue;
      const found = [target, target.replace(/\.js$/, '.ts'), `${target}.ts`, `${target}/index.ts`].find(
        (candidate) => fs.existsSync(path.join(ROOT, candidate)) && fs.statSync(path.join(ROOT, candidate)).isFile(),
      );
      if (found && !reached.has(found)) {
        reached.add(found);
        queue.push(found);
      }
    }
  }
  return reached;
}

test('every script a workflow runs with production credentials and no environment approval is owner-reserved', () => {
  const missing: string[] = [];
  let checked = 0;
  let packageFiles = 0;
  for (const name of fs.readdirSync(WORKFLOWS).filter((file) => file.endsWith('.yml'))) {
    let text = fs.readFileSync(path.join(WORKFLOWS, name), 'utf8');
    const { on, jobs } = parse(text) as { on: unknown; jobs: Record<string, { environment?: unknown }> };
    const triggers = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on as object);
    // A dispatch-only workflow can be started by any session. Only a job that waits for an
    // environment's approval has a decision by the owner between the merge and the run.
    if (triggers.every((trigger) => trigger === 'workflow_dispatch')) {
      text = JSON.stringify(
        Object.values(jobs).filter((job) => !job.environment && PRODUCTION_SECRET_USE.test(JSON.stringify(job))),
      )
        .replaceAll(/echo '[^']*'/g, '')
        // KNOWN GAP: deploy.yml runs the whole test suite with production database keys before its
        // first approval. That is every test and source file, so no path list can close it: the job
        // has to stop holding those keys. Until then only the rule that Griff starts a deploy does.
        .replaceAll('pnpm verify:static', '');
    }
    const secrets = [...text.matchAll(/secrets\.(\w+)/g)].map((match) => match[1] ?? '');
    if (!secrets.some((secret) => PRODUCTION_SECRET.test(secret))) continue;
    checked += 1;
    for (const file of scriptsReachedBy(text)) {
      if (file.startsWith('packages/')) packageFiles += 1;
      if (findOwnerReservedPaths([file]).length === 0) missing.push(`${name}: ${file}`);
    }
  }
  assert.ok(checked >= 18, `only ${checked} workflows were recognised; the detection has broken`);
  assert.ok(packageFiles >= 100, `only ${packageFiles} workspace files were reached; import following has broken`);
  assert.deepEqual(missing, []);
});

// Posts to Discord, signs in as the bot, or puts a pick in the queue to be sent.
const REACHES_MEMBERS =
  /discord(?:app)?\.com\/api|\.login\(|\b(?:enqueueDistribution\w*|postRecap\w*|deliverOutbox\w*)\(|\boutbox(?:Repository)?\s*\.enqueue\w*\(/;
// These reach only the private QA server, or a throwaway proof database.
const NOT_MEMBERS = /^apps\/(?:qa-agent\/|api\/src\/scripts\/)/;

test('every source file that posts to members or queues something for them is owner-reserved', () => {
  const senders = fs
    .globSync('{apps,packages}/*/src/**/*.{ts,tsx}', { cwd: ROOT })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => !/\.test\.tsx?$/.test(file) && !NOT_MEMBERS.test(file))
    .filter((file) => REACHES_MEMBERS.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
  assert.ok(senders.length >= 15, `only ${senders.length} files were found; the detection has broken`);
  assert.deepEqual(senders.filter((file) => findOwnerReservedPaths([file]).length === 0), []);
  // What those files rely on: who may see a message, and how a privileged connection is opened.
  for (const file of [
    'packages/contracts/src/delivery-audience.ts',
    'apps/api/src/recap-service.ts',
    'apps/api/src/recap-card-step.ts',
    'apps/api/src/recap-scheduler.ts',
    'apps/worker/src/delivery-adapters.ts',
    'packages/db/src/privileged-client-boundary.ts',
    'packages/presentation-cards/src/recap-cards.ts',
    'apps/discord-bot/src/handlers/member-tier-sync-handler.ts',
    'apps/command-center/src/app/operations/discord/actions.ts',
    'apps/api/src/apply-all-migrations.ts',
    'apps/api/src/grant-rpc-access.ts',
    // Tests that hold those rules in place.
    'apps/api/src/recap-service.test.ts',
    'apps/api/src/recap-card-cases.ts',
    'apps/worker/src/delivery-adapters.test.ts',
    'packages/db/src/privileged-client-boundary.test.ts',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), file);
    assert.equal(findOwnerReservedPaths([file]).length, 1, file);
  }
});

test('every named reserved file exists, so a rename cannot silently unreserve it', () => {
  for (const group of RESERVED_GROUPS) {
    for (const file of group.files ?? []) {
      assert.ok(fs.existsSync(path.join(ROOT, file)), `${group.id}: ${file}`);
    }
    for (const prefix of group.prefixes ?? []) {
      assert.ok(fs.existsSync(path.join(ROOT, prefix)), `${group.id}: ${prefix}`);
    }
  }
});

test('the files that decide a merge reserve themselves', () => {
  for (const file of [
    '.github/workflows/merge-gate.yml',
    'scripts/ops/owner-reserved-paths.cjs',
    'scripts/ops/merge-gate-verdict.cjs',
    'scripts/ops/merge-approval.cjs',
    'docs/06_status/T1M_DELEGATION_FINAL_PM_DECISION.md',
    'scripts/ops/pre-merge-authorization.ts',
    'scripts/ops/truth-check-lib.ts',
    'scripts/ops/merge-wrapper.ts',
    'scripts/ci/file-scope-guard.ts',
    '.claude/settings.json',
    'docs/mission/intent.md',
  ]) {
    assert.equal(findOwnerReservedPaths([file])[0]?.group.length > 0, true, file);
  }
});

test('documents that set prices or approval rules are reserved', () => {
  for (const file of [
    'docs/03_product/WHOP_MEMBERSHIP_LIFECYCLE_CONTRACT.md',
    'docs/05_operations/MEMBER_TIER_MODEL_CONTRACT.md',
    'docs/05_operations/P0_PROTOCOL_SPEC.md',
    'docs/05_operations/LANE_MANIFEST_SPEC.md',
    'docs/05_operations/OPERATING_MODEL_SONNET5.md',
    'docs/05_operations/DELIVERY_KILL_SWITCH.md',
    'docs/05_operations/policies/t1-merge-gate.json',
  ]) {
    assert.equal(findOwnerReservedPaths([file]).length, 1, file);
  }
  // A product or operations document that states a member price, whatever its name.
  const unreserved: string[] = [];
  let priced = 0;
  for (const dir of ['docs/03_product', 'docs/05_operations']) {
    for (const name of fs.readdirSync(path.join(ROOT, dir), { recursive: true, encoding: 'utf8' })) {
      if (!name.endsWith('.md')) continue;
      const file = path.posix.join(dir, name.replaceAll('\\', '/'));
      if (!/\$(?:49|99)\.99\b/.test(fs.readFileSync(path.join(ROOT, file), 'utf8'))) continue;
      priced += 1;
      if (findOwnerReservedPaths([file]).length === 0) unreserved.push(file);
    }
  }
  assert.ok(priced >= 3, `only ${priced} priced documents were found; the detection has broken`);
  assert.deepEqual(unreserved, []);
});

test('ordinary work is not reserved, and environment files are', () => {
  assert.deepEqual(
    findOwnerReservedPaths([
      'apps/api/src/submission-service.ts',
      'apps/smart-form/app/page.tsx',
      'packages/db/src/repositories.test.ts',
      'apps/worker/src/runner.test.ts',
      'packages/intelligence/src/index.ts',
      'docs/mission/plan.md',
      '.env.example',
    ]),
    [],
  );
  // Merged code that scheduled jobs run with production keys, or that sends to members.
  for (const file of ['deploy/rollback-drill.sh', 'deploy/monitoring/disk-alert.sh', 'scripts/ops/verify-supervisor.sh', 'apps/api/Dockerfile', 'scripts/ops/approval-shadow.mjs', 'packages/db/src/repositories.ts', 'apps/worker/src/runner.ts', 'docker-compose.prod.yml', 'Dockerfile']) {
    assert.equal(findOwnerReservedPaths([file]).length, 1, file);
  }
  assert.deepEqual(
    findOwnerReservedPaths(['.env', 'apps/web/.env.production', 'local.env', './CLAUDE.md', '.github\\workflows\\ci.yml'])
      .map((entry) => entry.group),
    ['secrets', 'secrets', 'secrets', 'approval_rules', 'deployment_and_automation'],
  );
});

test('package.json is reserved unless only its test scripts change', () => {
  const reserved = (patch?: string) =>
    findOwnerReservedPaths([{ filename: 'package.json', ...(patch === undefined ? {} : { patch }) }]).length > 0;
  const line = (sign: string, name: string, value = 'tsx --test a.test.ts') => `${sign}    "${name}": "${value}",`;
  const hunk = '@@ -186,7 +186,7 @@';

  assert.equal(reserved([hunk, line('-', 'test:ops'), line('+', 'test:ops', 'tsx --test a.test.ts b.test.ts')].join('\n')), false);

  // Installing runs lifecycle scripts of every workspace project.
  for (const filename of ['apps/web/package.json', 'packages/db/package.json']) {
    assert.equal(findOwnerReservedPaths([{ filename, patch: [hunk, line('+', 'postinstall')].join('\n') }]).length, 1);
    assert.equal(findOwnerReservedPaths([{ filename, patch: [hunk, line('-', 'test'), line('+', 'test', 'tsx --test b.test.ts')].join('\n') }]).length, 0);
  }
  assert.equal(findOwnerReservedPaths(['tsconfig.json', 'tsconfig.base.json']).length, 2);

  assert.equal(reserved(), true, 'no patch to judge');
  assert.equal(reserved([hunk, line('+', 'ingestor:alert-check')].join('\n')), true);
  assert.equal(reserved([hunk, line('+', 'test:ops'), line('+', 'postinstall')].join('\n')), true);
  assert.equal(reserved([hunk, line('+', 'pretest')].join('\n')), true);
  assert.equal(reserved([hunk, `${line('+', 'test:ops')} "ops:reconcile": "x",`].join('\n')), true, 'two entries on one line');
});

test('a test script cannot lose its staging check, another script or a rule test without the owner', () => {
  const line = (sign: string, name: string, value: string) => `${sign}    "${name}": "${value}",`;
  const reserved = (...lines: string[]) =>
    findOwnerReservedPaths([{ filename: 'package.json', patch: ['@@ -1,3 +1,3 @@', ...lines].join('\n') }]).length > 0;
  const live = 'pnpm ci:assert-staging && tsx --test a.test.ts';
  const rule = 'scripts/ci/staging-path-enforcement.test.ts';

  assert.equal(reserved(line('-', 'test:t1-proof:live', live), line('+', 'test:t1-proof:live', `${live} && tsx --test b.test.ts`)), false);
  assert.equal(reserved(line('-', 'test:ops', `tsx --test ${rule} a.test.ts`), line('+', 'test:ops', `tsx --test ${rule} b.test.ts`)), false);
  assert.equal(reserved(line('-', 'test:qa', 'tsx --test qa/**/*.test.ts'), line('+', 'test:qa', 'tsx --test \\"qa/**/*.test.ts\\"')), false, 'quoting');

  assert.equal(reserved(line('-', 'test:t1-proof:live', live), line('+', 'test:t1-proof:live', 'tsx --test a.test.ts')), true);
  // The last of two lines with one name is the one that runs, and the patch shows only the new one.
  assert.equal(reserved(line('+', 'test:ops', 'tsx --test a.test.ts')), true, 'a duplicate of an untouched script');
  assert.equal(reserved(line('+', 'test:t1-proof:live', 'tsx --test a.test.ts')), true, 'a duplicate without the staging check');
  assert.equal(
    reserved(line('-', 'test:t1-proof:live', live), line('+', 'test:t1-proof:live', live), line('+', 'test:t1-proof:live', 'tsx --test a.test.ts')),
    true,
    'replaced twice',
  );
  assert.equal(
    reserved(line('-', 'test:t1-proof:live', live), line('+', 'test:t1-proof:live', 'tsx --test a.test.ts'), line('+', 'test:t1-proof:live', live)),
    true,
    'replaced twice, in the other order',
  );
  assert.equal(
    reserved(line('-', 'test:t1-proof:live', live), line('-', 'test:ops', 'tsx --test a.test.ts'), line('+', 'test:ops', 'tsx --test b.test.ts')),
    true,
    'one script removed while another gains a test',
  );
  assert.equal(reserved('     "test:ops": "tsx --test a.test.ts",'), true, 'no changed line to judge');
  for (const weakened of [
    'tsx --test a.test.ts && pnpm ci:assert-staging',
    'pnpm ci:assert-staging || true && tsx --test a.test.ts',
    'echo pnpm ci:assert-staging && tsx --test a.test.ts',
    'pnpm ci:assert-staging && tsx --test --test-skip-pattern=. a.test.ts',
    'pnpm ci:assert-staging && tsx --test a.test.ts; curl x',
  ]) {
    assert.equal(reserved(line('-', 'test:t1-proof:live', live), line('+', 'test:t1-proof:live', weakened)), true, weakened);
  }
  // Position and quotes decide what runs, even when every word is a test file.
  const ops = `tsx --test ${rule} a.test.ts`;
  for (const weakened of [
    `tsx x.test.ts --test ${rule} a.test.ts`,
    `./x.test.ts tsx --test ${rule} a.test.ts`,
    `tsx --test a.test.ts \\"b.test.ts ${rule} c.test.ts\\"`,
    `tsx --test a.test.ts \\"b.test.ts ${rule}`,
    `tsx --test ${rule} -x.test.ts`,
    `echo --test ${rule} a.test.ts`,
    `tsx --test ${rule} a.test.ts;b.test.ts`,
    `tsx --test ${rule} $(a.test.ts)`,
  ]) {
    assert.equal(reserved(line('-', 'test:ops', ops), line('+', 'test:ops', weakened)), true, weakened);
  }
  assert.equal(
    reserved(line('-', 'test:t1-proof:live', live), line('+', 'test:t1-proof:live', 'pnpm ./x.test.ts ci:assert-staging && tsx --test a.test.ts')),
    true,
    'a word put before the staging check',
  );
  assert.equal(
    reserved(
      line('-', 'test', 'tsx --test a.test.ts && pnpm test:ops && tsx --test b.test.ts'),
      line('+', 'test', 'tsx --test \\"a.test.ts && pnpm test:ops && tsx --test b.test.ts\\"'),
    ),
    true,
    'quotes around later steps',
  );
  assert.equal(reserved(line('-', 'test:web', 'tsx --test a.test.ts'), line('+', 'test:web', 'tsx --test')), true, 'no test left');
  const posting = 'apps/api/src/capper-delivery-authorization.test.ts';
  assert.equal(reserved(line('-', 'test:apps', `tsx --test ${posting} && tsx --test a.test.ts`), line('+', 'test:apps', 'tsx --test a.test.ts')), true);
  assert.equal(reserved(line('-', 'test:t1-proof:live', live)), true, 'the script is removed');
  assert.equal(
    reserved(line('-', 'test:ops', `tsx --test \\"${rule}\\" a.test.ts`), line('+', 'test:ops', 'tsx --test a.test.ts')),
    true,
    'a quoted rule test',
  );
  assert.equal(reserved(line('-', 'test', 'pnpm test:ops && pnpm test:apps'), line('+', 'test', 'pnpm test:apps')), true);
  assert.equal(reserved(line('-', 'test:ops', `tsx --test ${rule} a.test.ts`), line('+', 'test:ops', 'tsx --test a.test.ts')), true);
  assert.equal(
    reserved(line('-', 'test:ops', `tsx --test ${rule}`), line('+', 'test:ops', 'tsx --test a.test.ts'), line('+', 'test:unused', `tsx --test ${rule}`)),
    true,
    'moved to a script nothing runs',
  );
});

test('the live database test list is reserved unless entries are only added at the top of its test list', () => {
  const filename = 'docs/05_operations/db-writer-classification.json';
  const reserved = (lines?: string[], extra = {}) =>
    findOwnerReservedPaths([{ filename, ...(lines ? { patch: lines.join('\n') } : {}), ...extra }]).length > 0;
  const entry = (file = 'apps/api/src/t1-proof-new-live.test.ts', execution = '["pnpm test:t1-proof:live"]') => [
    '+    {', `+      "path": "${file}",`, '+      "owner": "api",', `+      "execution": ${execution}`, '+    },',
  ];
  const hunk = '@@ -2,6 +2,11 @@';
  const top = [hunk, '   "schema_version": 1,', '   "credentialed_tests": ['];
  const next = ['     {', '       "path": "apps/api/src/other.test.ts",', '       "owner": "api",'];

  // The line the rule looks for is the real one, once.
  const source = fs.readFileSync(path.join(ROOT, filename), 'utf8').split('\n');
  assert.equal(source.filter((line) => line === '  "credentialed_tests": [').length, 1);

  assert.equal(reserved([...top, ...entry(), ...next]), false);
  assert.equal(reserved([...top, ...entry(), ...entry('apps/worker/src/b-live.test.ts'), ...next]), false);

  assert.equal(reserved(), true, 'no patch to judge');
  assert.equal(reserved([...top, ...entry(), ...next], { previous_filename: 'docs/a.json' }), true, 'a rename');
  assert.equal(reserved([hunk, '   "production_read_only_entrypoints": [', ...entry(), ...next]), true, 'another list');
  assert.equal(reserved([hunk, '   "workflows": [', ...entry(), ...next]), true, 'the workflow list');
  assert.equal(reserved([hunk, '     },', ...entry(), ...next]), true, 'a place the patch does not prove');
  assert.equal(reserved([hunk, '+  "credentialed_tests": [', ...entry(), ...next]), true, 'a second list');
  assert.equal(reserved([...top, ...entry(), ...next, '-      "execution": ["pnpm test:db"]']), true, 'a removal');
  assert.equal(reserved([...top, ...next, '@@ -90,3 +90,8 @@', '   "workflows": [', ...entry(), '     {']), true, 'far from the list');
  assert.equal(reserved([...top, ...entry(), ...next, '@@ -90,3 +90,8 @@', '   "workflows": [', ...entry()]), true, 'a second place');
  assert.equal(reserved([...top, ...entry().slice(0, 4), ...next]), true, 'part of an entry');
  assert.equal(reserved([...top, ...entry('scripts/ci/production-post-migration-verify.ts'), ...next]), true, 'not an app test');
  assert.equal(reserved([...top, ...entry('apps/../scripts/ci/a.test.ts'), ...next]), true, 'a path that leaves apps');
  assert.equal(reserved([...top, ...entry(undefined, '["workflow_dispatch: Deploy"]'), ...next]), true, 'another command');
  assert.equal(reserved([...top, ...entry().map((l) => l.replace('"api",', '"api", "mode": "x",')), ...next]), true, 'an extra field');
  assert.equal(findOwnerReservedPaths([{ filename: 'docs/05_operations/other.json', patch: [...top, ...entry(), ...next].join('\n') }]).length, 1);
});

test('no automatic production workflow runs a test script, the one part of package.json left open', () => {
  for (const name of fs.readdirSync(WORKFLOWS).filter((file) => file.endsWith('.yml'))) {
    const text = fs.readFileSync(path.join(WORKFLOWS, name), 'utf8');
    if (![...text.matchAll(/secrets\.(\w+)/g)].some(([, secret = '']) => PRODUCTION_SECRET.test(secret))) continue;
    assert.doesNotMatch(text, /pnpm (?:run )?test\b/, name);
  }
});

test('the terms page is reserved', () => {
  assert.equal(findOwnerReservedPaths(['apps/web/src/app/terms/page.tsx'])[0]?.group, 'pricing_and_access');
});

test('every website file that states a membership price is reserved', () => {
  const files = fs
    .readdirSync(path.join(ROOT, 'apps/web/src'), { recursive: true, encoding: 'utf8' })
    .map((file) => `apps/web/src/${file.replaceAll('\\', '/')}`)
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file));
  const stating = files.filter((file) => /\$(?:1|49\.99|99\.99)(?![\d{])/.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
  assert.ok(stating.length >= 5, `only ${stating.length} files matched; the detection has broken`);
  assert.deepEqual(stating.filter((file) => findOwnerReservedPaths([file]).length === 0), []);
});
