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

/** Repository scripts a workflow runs, directly, through package.json, or by relative import. */
function scriptsReachedBy(text: string, seen = new Set<string>()): Set<string> {
  const reached = new Set<string>();
  for (const [file] of text.matchAll(/scripts\/[\w./-]+\.(?:ts|mjs|cjs|js|sh)/g)) {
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
    for (const [, specifier = ''] of source.matchAll(/(?:from|import|require)\s*\(?\s*['"](\.[^'"]+)['"]/g)) {
      const target = path.posix.join(path.posix.dirname(file), specifier);
      const found = [target, target.replace(/\.js$/, '.ts'), `${target}.ts`].find(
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

test('every script an automatic workflow runs with production credentials is owner-reserved', () => {
  const missing: string[] = [];
  let checked = 0;
  for (const name of fs.readdirSync(WORKFLOWS).filter((file) => file.endsWith('.yml'))) {
    const text = fs.readFileSync(path.join(WORKFLOWS, name), 'utf8');
    const on = (parse(text) as { on: unknown }).on;
    const triggers = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on as object);
    // A dispatch-only workflow is started by hand, so a merge alone runs nothing.
    if (triggers.every((trigger) => trigger === 'workflow_dispatch')) continue;
    const secrets = [...text.matchAll(/secrets\.(\w+)/g)].map((match) => match[1] ?? '');
    if (!secrets.some((secret) => PRODUCTION_SECRET.test(secret))) continue;
    checked += 1;
    for (const file of scriptsReachedBy(text)) {
      if (findOwnerReservedPaths([file]).length === 0) missing.push(`${name}: ${file}`);
    }
  }
  assert.ok(checked >= 8, `only ${checked} workflows were recognised; the detection has broken`);
  assert.deepEqual(missing, []);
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
      'packages/db/src/repositories.ts',
      'docs/mission/plan.md',
      '.env.example',
    ]),
    [],
  );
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
  assert.equal(reserved([hunk, line('+', 'test:new')].join('\n')), false);

  // Installing runs lifecycle scripts of every workspace project.
  for (const filename of ['apps/web/package.json', 'packages/db/package.json']) {
    assert.equal(findOwnerReservedPaths([{ filename, patch: [hunk, line('+', 'postinstall')].join('\n') }]).length, 1);
    assert.equal(findOwnerReservedPaths([{ filename, patch: [hunk, line('+', 'test')].join('\n') }]).length, 0);
  }
  assert.equal(findOwnerReservedPaths(['tsconfig.json', 'tsconfig.base.json']).length, 2);

  assert.equal(reserved(), true, 'no patch to judge');
  assert.equal(reserved([hunk, line('+', 'ingestor:alert-check')].join('\n')), true);
  assert.equal(reserved([hunk, line('+', 'test:ops'), line('+', 'postinstall')].join('\n')), true);
  assert.equal(reserved([hunk, line('+', 'pretest')].join('\n')), true);
  assert.equal(reserved([hunk, `${line('+', 'test:ops')} "ops:reconcile": "x",`].join('\n')), true, 'two entries on one line');
});

test('no automatic production workflow runs a test script, the one part of package.json left open', () => {
  for (const name of fs.readdirSync(WORKFLOWS).filter((file) => file.endsWith('.yml'))) {
    const text = fs.readFileSync(path.join(WORKFLOWS, name), 'utf8');
    if (![...text.matchAll(/secrets\.(\w+)/g)].some(([, secret = '']) => PRODUCTION_SECRET.test(secret))) continue;
    assert.doesNotMatch(text, /pnpm (?:run )?test\b/, name);
  }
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
