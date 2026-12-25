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

/** Repository scripts a workflow runs, directly or through package.json. */
function scriptsReachedBy(text: string, seen = new Set<string>()): Set<string> {
  const reached = new Set<string>();
  for (const [file] of text.matchAll(/scripts\/[\w./-]+\.(?:ts|mjs|cjs|js|sh)/g)) {
    if (!/\.test\.ts$/.test(file) && fs.existsSync(path.join(ROOT, file))) reached.add(file);
  }
  for (const [, name = ''] of text.matchAll(/pnpm (?:run )?(?:-s |--silent )?([a-z][\w:-]*)/g)) {
    const command = PACKAGE_SCRIPTS[name];
    if (!command || seen.has(name)) continue;
    seen.add(name);
    for (const file of scriptsReachedBy(command, seen)) reached.add(file);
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

test('ordinary work is not reserved, and environment files are', () => {
  assert.deepEqual(
    findOwnerReservedPaths([
      'apps/api/src/submission-service.ts',
      'apps/smart-form/app/page.tsx',
      'packages/db/src/repositories.ts',
      'docs/mission/plan.md',
      '.env.example',
      'package.json',
    ]),
    [],
  );
  assert.deepEqual(
    findOwnerReservedPaths(['.env', 'apps/web/.env.production', 'local.env', './CLAUDE.md', '.github\\workflows\\ci.yml'])
      .map((entry) => entry.group),
    ['secrets', 'secrets', 'secrets', 'approval_rules', 'deployment_and_automation'],
  );
});
