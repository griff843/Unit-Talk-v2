/**
 * The whole refresh against a real disposable database: pull, plan, import, repeat, undo.
 * Skipped unless REFERENCE_CATALOG_TEST_PG and SUPABASE_URL are set. The database must have been
 * marked with `cli.ts mark-disposable`; these tests never mark it themselves.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { DatabaseReferenceDataRepository } from '../../../packages/db/src/runtime-repositories.js';
import { CAST } from './disposable-dataset.js';
import { markDisposableDatabase, openDisposableDatabase, tempDir, type DisposableDatabase } from './disposable-db.js';
import { startRefresh } from './disposable-run.js';
import { importPlan, rollbackImport, type Journal } from './importer.js';
import { createDatabaseClientFromConnection } from '../../../packages/db/src/client.js';
import { exportProductionBaseline, journalFromPlan, rollbackProduction } from './production.js';

const skip = process.env.REFERENCE_CATALOG_TEST_PG && process.env.SUPABASE_URL ? false : 'needs a disposable loopback database';
/** Everything except updated_at, which any write moves. */
const picture = (db: DisposableDatabase) =>
  db.psql("SELECT md5(string_agg(to_jsonb(p)::text, ',' ORDER BY id)) FROM (SELECT id, external_id, participant_type, sport, league, display_name, metadata, created_at FROM public.participants) p;");
const journalOf = (output: string) => (JSON.parse(output) as { journal: string }).journal;

test('refresh, repeat and undo, with the Smart Form reading each result', { skip }, async () => {
  const db = await openDisposableDatabase(process.env);
  const dir = tempDir('import-live');
  const refresh = await startRefresh(db, dir, { pageSize: 20 });
  try {
    const search = new DatabaseReferenceDataRepository(db.connection);
    const teamOf = async (name: string) => {
      const rows = (await search.searchPlayers('NBA', name, 20)).filter((row) => row.displayName === name);
      return Promise.all(rows.map(async (row) => (row.teamId ? (await refresh.participants.findById(row.teamId))?.external_id : null)));
    };
    const original = picture(db);
    const before = db.exportBaseline();

    // The quota ceiling stops the pull part way. Leagues that were not finished wait.
    const stopped = await refresh.pull(700);
    assert.equal(stopped.code, 2, stopped.output);
    const partial = await refresh.plan('partial');
    assert.ok(partial.changes.length > 0 && partial.changes.every((change) => change.sport === 'NBA'));
    assert.ok(partial.held.some((entry) => /^NFL: \d+ of 32 rosters were read/.test(entry.reason)));
    assert.equal(partial.findings.staleLinks.every((entry) => entry.sport === 'NBA'), true);

    // The rest is read without asking for finished pages again.
    const asked = refresh.sgo.requests.length;
    const resumed = await refresh.pull();
    assert.equal(resumed.code, 0, resumed.output);
    const later = refresh.sgo.requests.slice(asked).map((entry) => entry.path);
    assert.equal(later.some((entry) => entry.includes(CAST.injuredTransfer.from)), false);

    const plan = await refresh.plan('full');
    assert.equal(picture(db), original, 'pull and plan write nothing');
    const kinds = (kind: string) => plan.changes.filter((change) => change.kind === kind).length;
    assert.deepEqual([kinds('new-player'), kinds('transfer'), kinds('first-link')], [1_760, 4, 1]);
    assert.match(plan.held[0]?.reason ?? '', /NHL: 12 transfers is over 10/);
    assert.deepEqual(plan.findings.staleLinks.map((entry) => entry.key), [CAST.stale.id, CAST.noTeam.id]);
    assert.deepEqual(plan.findings.possibleDuplicates.map((entry) => entry.key), [CAST.ambiguous.newId]);
    assert.deepEqual(plan.findings.conflicts.map((entry) => entry.key), [CAST.contradictory.id]);
    assert.deepEqual(plan.findings.playerIdChanged.map((entry) => entry.key), [CAST.newProviderId.newId]);

    const unreviewed = await refresh.import('full', partial.planId);
    assert.match(unreviewed.output, /not the reviewed/);
    assert.equal(picture(db), original);

    const imported = await refresh.import('full');
    assert.equal(imported.code, 0, imported.output);
    assert.deepEqual(await teamOf(CAST.injuredTransfer.name), [CAST.injuredTransfer.to], 'one person: the fixture of that name stays hidden');
    assert.deepEqual(await teamOf(CAST.firstLink.name), [CAST.firstLink.to]);
    assert.deepEqual(await teamOf(CAST.noTeam.name), [null]);
    assert.deepEqual(await teamOf(CAST.stale.name), [CAST.stale.team]);
    assert.deepEqual((await teamOf(CAST.sameName.name)).sort(), [...CAST.sameName.teams]);
    assert.deepEqual(await teamOf(CAST.newProviderId.name), [CAST.newProviderId.team]);

    const after = db.exportBaseline();
    const now = new Map(after.participants.map((row) => [row.external_id, row]));
    assert.ok(before.participants.every((row) => now.get(row.external_id)?.id === row.id), 'every id is kept');
    assert.equal(after.participants.length, before.participants.length + 1_760);
    const touched = new Set(plan.changes.map((change) => change.input.externalId));
    assert.deepEqual(after.participants.filter((row) => !touched.has(row.external_id as string)), before.participants.filter((row) => !touched.has(row.external_id as string)), 'fixtures, held and unread rows are untouched');
    const river = now.get(CAST.injuredTransfer.id)?.metadata as Record<string, unknown>;
    assert.equal((river.availability as { status: string }).status, 'out');
    assert.equal(river.headshot_url, 'https://example.test/river.png');
    assert.equal(river.jersey_number, null);
    assert.deepEqual((river.reference_catalog as { previous_teams: Array<{ team_external_id: string }> }).previous_teams.map((entry) => entry.team_external_id), [CAST.injuredTransfer.from]);

    // Same plan again, then a fresh export and plan: neither changes a row.
    const settled = picture(db);
    assert.match((await refresh.import('full')).output, /"written": 0/);
    assert.equal((await refresh.plan('again')).changes.length, 0);
    assert.equal(picture(db), settled);

    // An injury report and a game that arrived after the import survive undoing it.
    const riverId = now.get(CAST.injuredTransfer.id)?.id as string;
    await refresh.participants.updateMetadata(riverId, { availability: { status: 'questionable' } });
    const used = plan.changes.find((change) => change.kind === 'new-player')?.input.externalId as string;
    db.psql(`WITH e AS (INSERT INTO public.events (sport_id, event_name, event_date) VALUES ('NFL', 'A vs B', '2026-12-25') RETURNING id)
      INSERT INTO public.event_participants (event_id, participant_id, role) SELECT e.id, p.id, 'competitor' FROM e, public.participants p WHERE p.external_id = '${used}';`);
    const undone = await refresh.rollback(journalOf(imported.output));
    assert.equal(undone.code, 2, 'a kept row is reported');
    assert.deepEqual((JSON.parse(undone.output) as { removed: number; kept: string[] }), { restored: plan.changes.length - 1_760, removed: 1_759, kept: [used] });
    assert.deepEqual(await teamOf(CAST.injuredTransfer.name), [CAST.injuredTransfer.from]);
    assert.deepEqual(((await refresh.participants.findById(riverId))?.metadata as Record<string, unknown>).availability, { status: 'questionable' });

    // With those two later changes taken away, the undo is exact.
    db.psql(`DELETE FROM public.events WHERE event_name = 'A vs B'; DELETE FROM public.participants WHERE external_id = '${used}';`);
    await refresh.participants.updateMetadata(riverId, { availability: before.participants.find((row) => row.id === riverId)?.metadata?.availability as object });
    assert.equal(picture(db), original);
  } finally {
    await refresh.close();
  }
});

test('a write that fails part way leaves the catalog as it was', { skip }, async () => {
  const db = await openDisposableDatabase(process.env);
  const dir = tempDir('import-fail');
  const refresh = await startRefresh(db, dir);
  try {
    assert.equal((await refresh.pull()).code, 0);
    const plan = await refresh.plan('plan');
    const original = picture(db);
    // The database refuses one row in the last batch, after thousands were written.
    const last = plan.changes.at(-1)?.input.externalId as string;
    db.psql(`CREATE FUNCTION public.refuse_one() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.external_id = '${last}' THEN RAISE EXCEPTION 'disk full'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER refuse_one BEFORE INSERT OR UPDATE ON public.participants FOR EACH ROW EXECUTE FUNCTION public.refuse_one();`);
    try {
      const failed = await refresh.import('plan');
      assert.equal(failed.code, 1);
      assert.match(failed.output, /import failed and was undone.*disk full/);
      assert.equal(picture(db), original);
    } finally {
      db.psql('DROP TRIGGER refuse_one ON public.participants; DROP FUNCTION public.refuse_one();');
    }
    // A crash after the first batch: its journal is on disk and nothing was undone.
    let batches = 0;
    const crashing = {
      listByExternalIds: refresh.participants.listByExternalIds.bind(refresh.participants),
      upsertManyByExternalId: async (inputs: Parameters<typeof refresh.participants.upsertManyByExternalId>[0]) => {
        if (batches++ > 0) throw new Error('process died');
        return refresh.participants.upsertManyByExternalId(inputs);
      },
    };
    await assert.rejects(
      importPlan({
        baseline: JSON.parse(fs.readFileSync(path.join(dir, 'plan.baseline.json'), 'utf8')) as Parameters<typeof importPlan>[0]['baseline'],
        plan, expectedPlanId: plan.planId, participants: crashing, journalDir: path.join(dir, 'journal'),
        rollback: () => { throw new Error('process died'); },
      }),
      /could not be undone/,
    );
    // The same command finishes the rest, and the journal it reports undoes both runs.
    const resumed = await refresh.import('plan');
    assert.match(resumed.output, new RegExp(`"written": ${plan.changes.length - 200},\\s+"alreadyApplied": 200`));
    const undone = await refresh.rollback(journalOf(resumed.output));
    assert.equal(undone.code, 0, undone.output);
    assert.equal(picture(db), original);
    // Undoing with a journal whose rows were never written changes nothing.
    const settled = picture(db);
    const journal: Journal = { planId: 'x', startedAt: '', rows: [{ externalId: CAST.stale.id, id: db.psql(`SELECT id FROM public.participants WHERE external_id = '${CAST.stale.id}'`), before: { team_external_id: CAST.stale.team }, after: { team_external_id: 'MIAMI_HEAT_NBA' } }] };
    assert.deepEqual(rollbackImport(db, journal), { restored: 0, removed: 0, kept: [] });
    assert.equal(picture(db), settled);
  } finally {
    await refresh.close();
  }
});

test('the production read matches the SQL export, and its undo restores changes and keeps new players', { skip }, async () => {
  const db = await openDisposableDatabase(process.env);
  const dir = tempDir('import-production');
  const refresh = await startRefresh(db, dir);
  try {
    const client = createDatabaseClientFromConnection(db.connection);
    const before = db.exportBaseline();
    const viaApi = await exportProductionBaseline(client);
    assert.deepEqual({ ...viaApi, exportedAt: '' }, { ...before, exportedAt: '' });
    assert.equal((await refresh.pull()).code, 0);
    const plan = await refresh.plan('plan');
    const imported = await refresh.import('plan');
    assert.equal(imported.code, 0, imported.output);
    const created = plan.changes.filter((change) => change.kind === 'new-player').length;
    const written = JSON.parse(fs.readFileSync(journalOf(imported.output), 'utf8')) as Journal;
    const journal = journalFromPlan(viaApi, plan, plan.planId);
    assert.deepEqual(journal.rows, written.rows, 'the plan run alone rebuilds what the import recorded');
    const undone = await rollbackProduction(client, journal);
    assert.deepEqual(undone, { restored: plan.changes.length - created, removed: 0, kept: [], createdLeft: created });
    const known = new Set(before.participants.map((row) => row.id));
    const after = (await exportProductionBaseline(client)).participants;
    assert.deepEqual(after.filter((row) => known.has(row.id)), before.participants);
    assert.equal(after.length, before.participants.length + created);
  } finally {
    await refresh.close();
  }
});

test('an unmarked database is refused and stays unmarked', { skip }, async () => {
  const db = await openDisposableDatabase(process.env);
  db.psql('ALTER TABLE public.unit_talk_disposable_catalog RENAME TO marker_aside;');
  try {
    await assert.rejects(openDisposableDatabase(process.env), /not marked disposable/);
    assert.equal(db.psql("SELECT to_regclass('public.unit_talk_disposable_catalog') IS NULL;"), 't', 'opening never adds the marker');
    db.psql("INSERT INTO public.participants (external_id, display_name, participant_type, sport) VALUES ('T_real_1_NBA', 'Real', 'player', 'NBA') ON CONFLICT DO NOTHING;");
    assert.throws(() => markDisposableDatabase(process.env), /already holds players or picks/);
  } finally {
    db.psql("DELETE FROM public.participants WHERE external_id = 'T_real_1_NBA'; ALTER TABLE public.marker_aside RENAME TO unit_talk_disposable_catalog; NOTIFY pgrst, 'reload schema';");
  }
});

test('a write address that leads to another database is refused', { skip }, async () => {
  // Another local API: one without the marker, then one marked disposable in its own right.
  for (const reply of [{ status: 404, body: '{}' }, { status: 200, body: '[{"token":"11111111-1111-4111-8111-111111111111"}]' }]) {
    const other = http.createServer((_request, response) => { response.writeHead(reply.status, { 'content-type': 'application/json' }); response.end(reply.body); });
    await new Promise<void>((done) => { other.listen(0, '127.0.0.1', done); });
    const { port } = other.address() as { port: number };
    try {
      await assert.rejects(openDisposableDatabase({ ...process.env, SUPABASE_URL: `http://127.0.0.1:${port}` }), /does not lead to the disposable database/);
    } finally {
      other.close();
    }
  }
});
