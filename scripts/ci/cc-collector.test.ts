import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const groups = {
  matrix: 243,
  discovery: 31,
  faults: 109,
  integration: 32,
  boundaries: 45,
};

for (const [group, count] of Object.entries(groups)) {
  test(`offline CC collector: ${group} (${count} cases)`, (t) => {
    const child = spawnSync(
      'python3',
      ['-I', '-B', 'scripts/ci/cc-collector-test.py', group],
      { encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH } },
    );
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const names: unknown = JSON.parse(child.stdout);
    assert.ok(Array.isArray(names));
    assert.ok(names.every((name) => typeof name === 'string' && name.length > 0));
    assert.equal(names.length, count);
    assert.equal(new Set(names).size, count);
    t.diagnostic(`${group}: ${count} named cases passed`);
  });
}
