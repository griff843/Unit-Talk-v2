import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { InMemoryParticipantRepository } from '../../../packages/db/src/runtime-repositories.js';
import type { ParticipantUpsertInput } from '../../../packages/db/src/repositories.js';
import type { ParticipantRow } from '../../../packages/db/src/types.js';
import { openDisposableDatabase, tempDir } from './disposable-db.js';
import { ANY_ROSTER, baselineOf, player, team } from './fixtures.js';
import { importPlan, MAX_SKIPPED, type Journal } from './importer.js';
import { planReferenceCatalog } from './planner.js';
import type { ProviderPlayer, ProviderSnapshot } from './types.js';

const HAWKS = 'ATLANTA_HAWKS_NBA';
const CELTICS = 'BOSTON_CELTICS_NBA';
const NOW = new Date('2026-12-24T13:00:00.000Z');

function snapshot(players: Array<[string, string, string]>, unread: string[] = []): ProviderSnapshot {
  const keys = ['teams:NBA', `players:${HAWKS}`, `players:${CELTICS}`] as const;
  return {
    provider: 'sgo', observedAt: '2026-12-24T12:00:00.000Z', sports: [], leagues: [], unreadableRows: 0,
    scopes: keys.map((key) => ({ key, complete: !unread.includes(key), pages: 1, objects: 1, problem: null })),
    teams: [HAWKS, CELTICS].map((teamID) => ({ teamID, leagueID: 'NBA', names: { long: teamID }, aliases: [] })),
    players: players.map(([playerID, displayName, teamID]): ProviderPlayer => ({ playerID, displayName, teamID, leagueID: 'NBA', position: 'G', jerseyNumber: '1', aliases: [] })),
  };
}

function setup(unread: string[] = []) {
  const mover = player('NBA', 'MOVER_1_NBA', 'Mover', HAWKS, { availability: { status: 'out' } });
  const baseline = baselineOf([team('NBA', HAWKS, 'Hawks'), team('NBA', CELTICS, 'Celtics'), mover]);
  const participants = new InMemoryParticipantRepository(structuredClone(baseline.participants) as unknown as ParticipantRow[]);
  const plan = planReferenceCatalog(baseline, snapshot([['MOVER_1_NBA', 'Mover', CELTICS], ['NEW_1_NBA', 'New', HAWKS]], unread), { rosterRules: ANY_ROSTER });
  const undone: Journal[] = [];
  const journalDir = tempDir('import-test');
  const run = (extra: Partial<Parameters<typeof importPlan>[0]> = {}) =>
    importPlan({
      baseline, plan, expectedPlanId: plan.planId, participants, journalDir, now: NOW,
      rollback: (journal) => { undone.push(journal); return { restored: 0, removed: 0, kept: [] }; },
      playedSince: async () => new Set(),
      ...extra,
    });
  const meta = async (id: string) => (await participants.findByExternalId(id))?.metadata as Record<string, unknown>;
  return { baseline, participants, plan, undone, journalDir, run, meta, mover };
}

test('the reviewed plan is applied once, and a repeat writes nothing', async () => {
  const s = setup();
  const first = await s.run();
  assert.deepEqual([first.written, first.alreadyApplied], [2, 0]);
  assert.equal((await s.meta('MOVER_1_NBA')).team_external_id, CELTICS);
  assert.deepEqual((await s.meta('MOVER_1_NBA')).availability, { status: 'out' });
  assert.deepEqual(await s.run(), { ...first, written: 0, alreadyApplied: 2 }, 'a repeat still names the journal that undoes it');
  assert.equal(fs.readdirSync(s.journalDir).length, 1);
});

test('an unreviewed, altered, old or future plan is refused before any write', async () => {
  const s = setup();
  await assert.rejects(s.run({ expectedPlanId: 'other' }), /not the reviewed other/);
  const altered = structuredClone(s.plan);
  (altered.changes[0] as { input: ParticipantUpsertInput }).input.metadata.team_external_id = CELTICS;
  altered.changes.pop();
  await assert.rejects(s.run({ plan: altered }), /not the reviewed/);
  await assert.rejects(s.run({ now: new Date('2026-12-25T12:30:00.000Z') }), /outside the last 24 hours/);
  await assert.rejects(s.run({ now: new Date('2026-12-24T11:00:00.000Z') }), /outside the last 24 hours/);
  assert.equal((await s.meta('MOVER_1_NBA')).team_external_id, HAWKS);
  assert.deepEqual(fs.readdirSync(s.journalDir), []);
});

test('a player added or moved since the plan keeps what is stored, and is reported', async () => {
  const s = setup();
  // The collector stored its own spelling of the new player, on another team.
  await s.participants.upsertByExternalId({ externalId: 'NEW_1_NBA', displayName: 'N. New', participantType: 'player', sport: 'NBA', league: 'NBA', metadata: { team_external_id: CELTICS } });
  const created = await s.run();
  assert.deepEqual([created.written, created.alreadyApplied], [1, 0]);
  assert.deepEqual(created.skipped, [{ externalId: 'NEW_1_NBA', reason: 'it was created by something else' }]);
  assert.deepEqual(await s.meta('NEW_1_NBA'), { team_external_id: CELTICS });
  assert.equal((await s.meta('MOVER_1_NBA')).team_external_id, CELTICS);
  const journal = JSON.parse(fs.readFileSync(created.journal as string, 'utf8')) as Journal;
  assert.deepEqual(journal.rows.map((row) => row.externalId), ['MOVER_1_NBA'], 'an undo cannot reach a skipped player');
  assert.deepEqual(await s.run(), { ...created, written: 0, alreadyApplied: 1 }, 'a repeat writes nothing and still reports the skip');

  // The collector already made the planned move, as it did in production on 2026-12-31.
  const t = setup();
  await t.participants.updateMetadata(t.mover.id, { team_external_id: CELTICS });
  const moved = await t.run();
  assert.deepEqual([moved.written, moved.skipped], [1, [{ externalId: 'MOVER_1_NBA', reason: 'its team or details changed' }]]);
  assert.equal('reference_catalog' in (await t.meta('MOVER_1_NBA')), false);
});

test('more changed players than the collector explains, a renamed row or a proof fixture is refused before any write', async () => {
  const ids = Array.from({ length: MAX_SKIPPED + 1 }, (_, i) => `NEW_${i}_NBA`);
  const baseline = baselineOf([team('NBA', HAWKS, 'Hawks'), team('NBA', CELTICS, 'Celtics')]);
  const plan = planReferenceCatalog(baseline, snapshot([...ids, 'LAST_1_NBA'].map((id): [string, string, string] => [id, id, HAWKS])), { rosterRules: ANY_ROSTER });
  const s = setup();
  const start = async (count: number) => {
    const participants = new InMemoryParticipantRepository(structuredClone(baseline.participants) as unknown as ParticipantRow[]);
    for (const id of ids.slice(0, count)) {
      await participants.upsertByExternalId({ externalId: id, displayName: id, participantType: 'player', sport: 'NBA', league: 'NBA', metadata: { team_external_id: HAWKS } });
    }
    return { participants, result: s.run({ baseline, plan, expectedPlanId: plan.planId, participants }) };
  };
  const over = await start(MAX_SKIPPED + 1);
  await assert.rejects(over.result, /NEW_0_NBA: it was created by something else/);
  assert.equal(await over.participants.findByExternalId('LAST_1_NBA'), null);
  assert.equal((await (await start(MAX_SKIPPED)).result).skipped.length, MAX_SKIPPED);

  const marked = setup();
  await marked.participants.updateMetadata(marked.mover.id, { proofIssue: 'UTV2-1' });
  await assert.rejects(marked.run(), /MOVER_1_NBA: it is a proof fixture/);
  const renamed = setup();
  const other = structuredClone(renamed.baseline.participants).map((row) => (row.id === renamed.mover.id ? { ...row, display_name: 'Someone Else' } : row));
  await assert.rejects(renamed.run({ participants: new InMemoryParticipantRepository(other as unknown as ParticipantRow[]) }), /MOVER_1_NBA: its name, sport or type changed/);
});

test('a team the collector writes back during the import is kept and reported, and the rest stays', async () => {
  // Written, then moved back before the final check, as in production on 2026-12-31.
  const after = (change: Record<string, unknown>) => {
    const s = setup();
    const participants = {
      listByExternalIds: s.participants.listByExternalIds.bind(s.participants),
      upsertManyByExternalId: async (inputs: ParticipantUpsertInput[]) => {
        const rows = await s.participants.upsertManyByExternalId(inputs);
        await s.participants.updateMetadata(s.mover.id, change);
        return rows;
      },
    };
    return { s, result: s.run({ participants }) };
  };
  const back = after({ team_external_id: HAWKS });
  const result = await back.result;
  assert.deepEqual([result.written, result.skipped, result.overwritten], [2, [], ['MOVER_1_NBA']]);
  assert.equal((await back.s.meta('MOVER_1_NBA')).team_external_id, HAWKS);
  assert.equal((await back.s.meta('NEW_1_NBA')).team_external_id, HAWKS);
  assert.equal(back.s.undone.length, 0);
  // On the planned team with other details, the write itself went wrong.
  const wrong = after({ position: 'C' });
  await assert.rejects(wrong.result, /import failed and was undone.*MOVER_1_NBA: not in its planned state/s);

  // Moved after the first check but before its own write.
  const t = setup();
  let reads = 0;
  const early = await t.run({
    participants: {
      listByExternalIds: async (ids: string[]) => {
        reads += 1;
        // The first two reads are the check: the players, then their teams.
        if (reads === 3) await t.participants.updateMetadata(t.mover.id, { team_external_id: 'MIAMI_HEAT_NBA' });
        return t.participants.listByExternalIds(ids);
      },
      upsertManyByExternalId: t.participants.upsertManyByExternalId.bind(t.participants),
    },
  });
  assert.deepEqual([early.written, early.skipped.map((entry) => entry.externalId)], [1, ['MOVER_1_NBA']]);
  assert.equal((await t.meta('MOVER_1_NBA')).team_external_id, 'MIAMI_HEAT_NBA');
});

test('after an undone import that left its new players, the same plan finishes without that run\'s journal', async () => {
  const s = setup();
  await s.run();
  // What a production undo leaves: the change is put back, the new player stays.
  await s.participants.updateMetadata(s.mover.id, { ...(s.mover.metadata as object), reference_catalog: undefined });
  const row = await s.participants.findByExternalId('MOVER_1_NBA');
  delete (row?.metadata as Record<string, unknown>).reference_catalog;
  const again = await s.run({ journalDir: tempDir('import-again'), now: new Date(NOW.getTime() + 1) });
  assert.deepEqual([again.written, again.alreadyApplied, again.skipped], [1, 1, []]);
  const journal = JSON.parse(fs.readFileSync(again.journal as string, 'utf8')) as Journal;
  assert.deepEqual(journal.rows.map((entry) => [entry.externalId, entry.id, entry.before?.team_external_id ?? null]), [['MOVER_1_NBA', s.mover.id, HAWKS], ['NEW_1_NBA', null, null]]);
});

test('a recent game outranks the roster, so that player keeps the stored team and is reported', async () => {
  const s = setup();
  const asked: unknown[] = [];
  const result = await s.run({ playedSince: async (ids, since) => { asked.push([ids, since]); return new Set(ids); } });
  assert.deepEqual(asked, [[[s.mover.id], '2026-12-10']], 'only players whose team would change, from 14 days before the roster read');
  assert.equal(result.written, 1);
  assert.match(result.skipped[0]?.reason ?? '', /a recent game has this player on the stored team/);
  assert.equal((await s.meta('MOVER_1_NBA')).team_external_id, HAWKS);
  await assert.rejects(setup().run({ playedSince: () => Promise.reject(new Error('could not read recent games')) }), /could not read recent games/);
});

test('a new injury report since the plan is not a change', async () => {
  const s = setup();
  await s.participants.updateMetadata(s.mover.id, { availability: { status: 'questionable' } });
  assert.equal((await s.run()).written, 2);
  assert.deepEqual((await s.meta('MOVER_1_NBA')).availability, { status: 'questionable' });
});

test('a half-read league waits, and older provider data cannot undo a newer link', async () => {
  const s = setup([`players:${HAWKS}`]);
  assert.equal(s.plan.changes.length, 0);
  assert.match(s.plan.held[0]?.reason ?? '', /1 of 2 rosters were read, so 2 changes wait/);
  const newer = player('NBA', 'MOVER_1_NBA', 'Mover', HAWKS, { reference_catalog: { observed_at: '2026-12-24T12:30:00.000Z' } });
  const plan = planReferenceCatalog(baselineOf([team('NBA', HAWKS, 'Hawks'), team('NBA', CELTICS, 'Celtics'), newer]), snapshot([['MOVER_1_NBA', 'Mover', CELTICS]]), { rosterRules: ANY_ROSTER });
  assert.equal(plan.changes.length, 0);
  assert.match(plan.findings.conflicts[0]?.detail ?? '', /after this provider data/);
});

test('a failed write, or a writer that drops stored details, is undone from a journal saved first', async () => {
  const s = setup();
  const failing = {
    listByExternalIds: s.participants.listByExternalIds.bind(s.participants),
    upsertManyByExternalId: async () => {
      assert.ok(fs.readdirSync(s.journalDir).length > 0, 'the journal is on disk before the first write');
      throw new Error('connection lost');
    },
  };
  await assert.rejects(s.run({ participants: failing }), /import failed and was undone.*connection lost/);
  assert.deepEqual(s.undone[0]?.rows.map((row) => [row.externalId, row.before?.team_external_id ?? null]), [['MOVER_1_NBA', HAWKS], ['NEW_1_NBA', null]]);
  // How the upsert behaves before WORK-2026122402.
  const t = setup();
  const dropping = {
    listByExternalIds: t.participants.listByExternalIds.bind(t.participants),
    upsertManyByExternalId: async (inputs: ParticipantUpsertInput[]) => {
      const rows = await t.participants.upsertManyByExternalId(inputs);
      for (const row of rows) delete (row.metadata as Record<string, unknown>).availability;
      return rows;
    },
  };
  await assert.rejects(t.run({ participants: dropping }), /MOVER_1_NBA: lost availability/);
  assert.equal(t.undone.length, 1);
  await assert.rejects(s.run({ participants: failing, now: new Date(NOW.getTime() + 1), rollback: () => { throw new Error('down'); } }), /could not be undone\. Run rollback with/);
});

test('a player who moves in the instant before the write is kept, and the rest is still written', async () => {
  const s = setup();
  const overtaken = {
    listByExternalIds: s.participants.listByExternalIds.bind(s.participants),
    upsertManyByExternalId: async (inputs: ParticipantUpsertInput[]) => {
      await s.participants.updateMetadata(s.mover.id, { team_external_id: 'MIAMI_HEAT_NBA' });
      return s.participants.upsertManyByExternalId(inputs);
    },
  };
  const result = await s.run({ participants: overtaken });
  assert.deepEqual([result.written, result.skipped.map((entry) => entry.externalId)], [1, ['MOVER_1_NBA']]);
  assert.equal((await s.meta('MOVER_1_NBA')).team_external_id, 'MIAMI_HEAT_NBA');
  assert.equal((await s.meta('NEW_1_NBA')).team_external_id, HAWKS);
  assert.equal(s.undone.length, 0);
  // A writer that never stops is given up on, and the import is undone.
  const t = setup();
  const refusing = {
    listByExternalIds: t.participants.listByExternalIds.bind(t.participants),
    upsertManyByExternalId: () => Promise.reject(new Error('Participant X was not written: it changed after this write was planned')),
  };
  await assert.rejects(t.run({ participants: refusing }), /import failed and was undone.*was not written: it changed/);
  assert.equal(t.undone.length, 1);
});

test('a number is not filled in for a player who has left the planned team', async () => {
  const mover = player('NBA', 'MOVER_1_NBA', 'Mover', HAWKS, { jersey_number: null });
  const baseline = baselineOf([team('NBA', HAWKS, 'Hawks'), team('NBA', CELTICS, 'Celtics'), mover]);
  const plan = planReferenceCatalog(baseline, snapshot([['MOVER_1_NBA', 'Mover', HAWKS]]), { rosterRules: ANY_ROSTER });
  assert.deepEqual(plan.changes.map((change) => [change.kind, 'team_external_id' in change.input.metadata]), [['detail-fill', false]]);
  const s = setup();
  const fresh = () => new InMemoryParticipantRepository(structuredClone(baseline.participants) as unknown as ParticipantRow[]);
  const start = (participants: Parameters<typeof importPlan>[0]['participants']) => s.run({ baseline, plan, expectedPlanId: plan.planId, participants });

  const before = fresh();
  await before.updateMetadata(mover.id, { team_external_id: CELTICS });
  assert.deepEqual([(await start(before)).written, (await start(before)).skipped.length], [0, 1]);

  const during = fresh();
  const result = await start({
    listByExternalIds: during.listByExternalIds.bind(during),
    upsertManyByExternalId: async (inputs) => {
      await during.updateMetadata(mover.id, { team_external_id: CELTICS });
      return during.upsertManyByExternalId(inputs);
    },
  });
  assert.deepEqual([result.written, result.skipped.length], [0, 1]);
  const stored = (await during.findByExternalId('MOVER_1_NBA'))?.metadata as Record<string, unknown>;
  assert.deepEqual([stored.team_external_id, stored.jersey_number], [CELTICS, null]);
});

test('a resumed import reports one journal that undoes both runs, or refuses', async () => {
  const s = setup();
  // The first run wrote one row and died before it could undo it.
  const crashing = {
    listByExternalIds: s.participants.listByExternalIds.bind(s.participants),
    upsertManyByExternalId: async (inputs: ParticipantUpsertInput[]) => {
      await s.participants.upsertManyByExternalId(inputs.slice(0, 1));
      throw new Error('process died');
    },
  };
  await assert.rejects(s.run({ participants: crashing, rollback: () => { throw new Error('process died'); } }), /could not be undone/);
  await assert.rejects(s.run({ journalDir: tempDir('import-other') }), /1 rows are already in their planned state, but no journal/);
  const resumed = await s.run({ now: new Date(NOW.getTime() + 1) });
  assert.deepEqual([resumed.written, resumed.alreadyApplied], [1, 1]);
  const journal = JSON.parse(fs.readFileSync(resumed.journal as string, 'utf8')) as Journal;
  assert.deepEqual(journal.rows.map((row) => [row.externalId, row.before?.team_external_id ?? null]), [['MOVER_1_NBA', HAWKS], ['NEW_1_NBA', null]]);
});

test('a resume uses the undo rows of the latest run, not of an earlier import that was rolled back', async () => {
  const stored = player('NBA', 'MOVER_1_NBA', 'Mover', HAWKS);
  const at = (position: string) => {
    const mover = { ...stored, metadata: { ...stored.metadata, position } };
    const baseline = baselineOf([team('NBA', HAWKS, 'Hawks'), team('NBA', CELTICS, 'Celtics'), mover]);
    const plan = planReferenceCatalog(baseline, snapshot([['MOVER_1_NBA', 'Mover', CELTICS], ['NEW_1_NBA', 'New', HAWKS]]), { rosterRules: ANY_ROSTER });
    return { baseline, plan, expectedPlanId: plan.planId, participants: new InMemoryParticipantRepository(structuredClone(baseline.participants) as unknown as ParticipantRow[]) };
  };
  const s = setup();
  const [first, second] = [at('C'), at('F')];
  assert.equal(first.plan.planId, second.plan.planId, 'the plan id does not depend on the replaced position');
  await s.run(first);
  const crashing = {
    listByExternalIds: second.participants.listByExternalIds.bind(second.participants),
    upsertManyByExternalId: async (inputs: ParticipantUpsertInput[]) => {
      await second.participants.upsertManyByExternalId(inputs.slice(0, 1));
      throw new Error('process died');
    },
  };
  await assert.rejects(s.run({ ...second, participants: crashing, now: new Date(NOW.getTime() + 1), rollback: () => { throw new Error('process died'); } }), /could not be undone/);
  const resumed = await s.run({ ...second, now: new Date(NOW.getTime() + 2) });
  const journal = JSON.parse(fs.readFileSync(resumed.journal as string, 'utf8')) as Journal;
  assert.equal(journal.rows[0]?.before?.position, 'F');
});

test('no database other than a loopback one can be opened', async () => {
  const pg = 'postgres://postgres@127.0.0.1:1/postgres';
  for (const env of [
    {},
    { REFERENCE_CATALOG_TEST_PG: pg, SUPABASE_URL: 'https://project.supabase.co' },
    { REFERENCE_CATALOG_TEST_PG: 'postgres://db.example.test/postgres', SUPABASE_URL: 'http://127.0.0.1:1' },
    { REFERENCE_CATALOG_TEST_PG: `${pg}?hostaddr=10.0.0.1`, SUPABASE_URL: 'http://127.0.0.1:1' },
    { REFERENCE_CATALOG_TEST_PG: 'postgres://127.0.0.1@db.example.test/postgres', SUPABASE_URL: 'http://127.0.0.1:1' },
  ]) {
    await assert.rejects(openDisposableDatabase(env as NodeJS.ProcessEnv), /refused: .*loopback/);
  }
});
