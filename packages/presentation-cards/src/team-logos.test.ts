import assert from 'node:assert/strict';
import { cp, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import sharp from 'sharp';
import {
  darkened,
  loadTeam,
  loadTeamList,
  luminance,
  sha256,
} from './index.js';
const directory = fileURLToPath(new URL('../assets/teams/', import.meta.url));
const list = await loadTeamList();
test('WORK-2026121553 the logo list has exactly the 124 teams of four leagues', () => {
  const counts: Record<string, number> = {};
  for (const [id, team] of Object.entries(list)) {
    counts[team.league] = (counts[team.league] ?? 0) + 1;
    assert.ok(id.endsWith(`_${team.league}`), id);
  }
  assert.deepEqual(counts, { NBA: 30, MLB: 30, NFL: 32, NHL: 32 });
});
test('WORK-2026121553 every team has its name, code, color, source and an unaltered file', async () => {
  const seen = new Set<string>();
  for (const [id, team] of Object.entries(list)) {
    for (const value of [team.name, team.nickname, team.code])
      assert.ok(value.trim(), id);
    assert.equal(team.city === '', id === 'OAKLAND_ATHLETICS_MLB', id);
    assert.match(team.color, /^#[0-9A-F]{6}$/iu, id);
    assert.match(team.source, /^https:\/\/a\.espncdn\.com\//u, id);
    assert.equal(team.file, `${id}.png`);
    const bytes = await readFile(join(directory, team.file));
    assert.equal(bytes.length, team.bytes, id);
    assert.equal(sha256(bytes), team.sha256, id);
    assert.ok(!seen.has(team.sha256), `${id} shares a file`);
    seen.add(team.sha256);
    const { width, height, format } = await sharp(bytes).metadata();
    assert.ok(format === 'png' && width <= 480 && height <= 480, id);
  }
});
test('WORK-2026121553 no logo file is extra or missing', async () => {
  assert.deepEqual(
    (await readdir(directory)).sort(),
    [...Object.values(list).map((team) => team.file), 'team-logos.json'].sort(),
  );
});
test('WORK-2026121553 white text stays readable on every darkened team color', () => {
  for (const [id, team] of Object.entries(list)) {
    const contrast = 1.05 / (luminance(darkened(team.color)) + 0.05);
    assert.ok(contrast >= 4.5, `${id} ${contrast}`);
  }
});
test('WORK-2026121553 a missing, altered or refused logo leaves the team without one', async () => {
  const id = 'UTAH_JAZZ_NBA';
  assert.ok((await loadTeam(id, 'owner-accepted'))?.logo);
  assert.equal((await loadTeam(id, 'documented-only'))?.logo, undefined);
  assert.equal(
    (await loadTeam(id, 'owner-accepted', 'public-website'))?.logo,
    undefined,
  );
  const copy = await mkdtemp(join(tmpdir(), 'team-logos-'));
  await cp(join(directory, 'team-logos.json'), join(copy, 'team-logos.json'));
  const missing = await loadTeam(id, 'owner-accepted', undefined, copy);
  assert.equal(missing?.code, 'UTA');
  assert.equal(missing?.logo, undefined);
  // A real, readable picture, but of another team.
  await writeFile(
    join(copy, `${id}.png`),
    await readFile(join(directory, 'CHICAGO_BULLS_NBA.png')),
  );
  assert.equal(
    (await loadTeam(id, 'owner-accepted', undefined, copy))?.logo,
    undefined,
  );
});
test('WORK-2026121553 an id that is not in the list is not a team', async () => {
  for (const id of ['', 'constructor', '__proto__', 'Utah Jazz'])
    assert.equal(await loadTeam(id, 'owner-accepted'), null);
});
