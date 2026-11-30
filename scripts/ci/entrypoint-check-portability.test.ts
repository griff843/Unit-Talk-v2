/**
 * WORK-2026113002 — mechanical guard for the Windows entrypoint-check bug.
 *
 * `import.meta.url === \`file://${process.argv[1]}\`` never matches on Windows:
 * `import.meta.url` is `file:///C:/repo/x.ts` while `process.argv[1]` is
 * `C:\repo\x.ts`. A script written that way imports cleanly and then does nothing,
 * which is how `pnpm ops:preflight` exited 0 on Windows without writing a token.
 * The portable form, already used across `scripts/`, is
 * `import.meta.url === pathToFileURL(process.argv[1]).href`.
 *
 * Core invariant 11: a rule that can be enforced mechanically must not live only in
 * prose, so this test fails the build when the broken form reappears.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCANNED_ROOTS = ['scripts', 'apps', 'packages'] as const;
const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.next', 'build', 'coverage', '.turbo']);
const SOURCE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);

/** Matches `import.meta.url === \`file://${process.argv[1]}\`` (either operand order). */
const BROKEN_ENTRYPOINT_CHECK =
  /import\.meta\.url\s*===?\s*`file:\/\/\$\{\s*process\.argv\[1\]\s*\}`|`file:\/\/\$\{\s*process\.argv\[1\]\s*\}`\s*===?\s*import\.meta\.url/;

function findBrokenChecks(source: string): number[] {
  return source
    .split('\n')
    .flatMap((line, index) => (BROKEN_ENTRYPOINT_CHECK.test(line) ? [index + 1] : []));
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) collectSourceFiles(path.join(dir, entry.name), out);
    } else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

test('the scanner flags the broken entrypoint check and accepts the portable one', () => {
  assert.deepEqual(findBrokenChecks('if (import.meta.url === `file://${process.argv[1]}`) {'), [1]);
  assert.deepEqual(
    findBrokenChecks('const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;'),
    [1],
  );
  assert.deepEqual(
    findBrokenChecks('if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {'),
    [],
  );
});

test('the broken form never matches the URL Node gives a Windows module', () => {
  const windowsArgv = 'C:\\repo\\scripts\\ops\\preflight.ts';
  const windowsImportMetaUrl = 'file:///C:/repo/scripts/ops/preflight.ts';
  assert.notEqual(windowsImportMetaUrl, `file://${windowsArgv}`);
});

test('no script uses an entrypoint check that never matches on Windows', () => {
  const offenders: string[] = [];
  for (const root of SCANNED_ROOTS) {
    const absolute = path.join(REPO_ROOT, root);
    if (!fs.existsSync(absolute)) continue;
    for (const file of collectSourceFiles(absolute)) {
      if (file === fileURLToPath(import.meta.url)) continue;
      for (const line of findBrokenChecks(fs.readFileSync(file, 'utf8'))) {
        offenders.push(`${path.relative(REPO_ROOT, file).split(path.sep).join('/')}:${line}`);
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    'use `import.meta.url === pathToFileURL(process.argv[1]).href` (from node:url) instead',
  );
});
