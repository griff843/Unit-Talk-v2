import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { createInMemoryIngestorRepositoryBundle } from '@unit-talk/db';

import { ingestLeague } from './ingest-league.js';
import { archiveRawProviderPayload } from './raw-provider-payload-archive.js';
import { RawPayloadCollector } from './raw-payload-collector.js';
import { fetchAndPairSGOProps, fetchSGOResultsWithTelemetry } from './sgo-fetcher.js';

// WORK-2026121527: pages are measured one at a time instead of being kept. The archive
// must not be able to tell the difference.

const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

const page = (id: string, padding = 0, nextCursor?: string) => ({
  data: [
    {
      eventID: id,
      leagueID: 'NBA',
      sportID: 'BASKETBALL',
      padding: 'é'.repeat(padding),
      status: { startsAt: '2026-12-20T00:00:00.000Z', finalized: true },
      odds: Object.fromEntries(
        (['home', 'away'] as const).map((side) => [
          `points-${side}-game-ml-${side}`,
          { oddID: `points-${side}-game-ml-${side}`, bookOdds: '-110', score: side === 'home' ? 2 : 1 },
        ]),
      ),
    },
  ],
  ...(nextCursor ? { nextCursor } : {}),
});

/** Serves the pages in order, formatted so the raw text differs from its JSON. */
function servePages(pages: unknown[]): typeof fetch {
  let next = 0;
  return (async () =>
    new Response(JSON.stringify(pages[next++], null, 2), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
}

test('the archive record is the same whether pages are kept or measured one by one', async (t) => {
  for (const [name, padding] of [['small', 0], ['over the cap', 600_000]] as const) {
    const pages = [page('A', padding), page('B', padding)];
    const bodies = pages.map((p) => JSON.stringify(p, null, 2));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ut-1527-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const archive = async (how: object) => {
      const repositories = createInMemoryIngestorRepositoryBundle();
      const inserted: unknown[] = [];
      repositories.rawPayloads.insert = async (row) => {
        const { archivedAt, ...payload } = row.payload as Record<string, unknown>;
        void archivedAt;
        inserted.push({ ...row, payload: Array.isArray(row.payload) ? row.payload : payload });
        return {} as never;
      };
      const result = await archiveRawProviderPayload({
        providerKey: 'sgo',
        league: 'NBA',
        runId: 'run',
        snapshotAt: '2026-12-20T00:00:00.000Z',
        kind: 'odds',
        spoolDir: dir,
        rawPayloadsRepository: repositories.rawPayloads,
        eventIds: ['A', 'B'],
        ...how,
      });
      return {
        row: inserted[0],
        result: { ...result, archivedAt: null },
        disk: fs.readFileSync(result.archivePath!, 'utf8'),
      };
    };
    const kept = await archive({ payload: pages, rawBody: bodies.join('\n') });
    const collector = new RawPayloadCollector(
      {
        dir,
        file: path.join(dir, 'sgo', 'NBA', 'run-odds-2026-12-20T00-00-00-000Z.json'),
        label: 'sgo/NBA/odds',
      },
      { measureJson: true },
    );
    for (const [i, p] of pages.entries()) await collector.add(p, bodies[i]!);
    const collected = collector.finish();
    const measured = await archive({ collector });

    assert.deepEqual(measured, kept, name);
    assert.equal(measured.result.oversized, padding > 0, name);
    assert.equal(collected.pages === null, padding > 0, `${name}: pages are released over the cap`);
    assert.equal(collected.jsonHash, sha(JSON.stringify(pages)), name);
    assert.equal(collected.jsonBytes, Buffer.byteLength(JSON.stringify(pages)), name);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'sgo', 'NBA')).length, 1, 'no partial copy left');
  }
});

test('an empty fetch archives as it always did', () => {
  const collected = new RawPayloadCollector(null, { measureJson: true }).finish();
  assert.deepEqual(collected, {
    payloadHash: sha(''),
    payloadBytes: 0,
    jsonHash: sha('[]'),
    jsonBytes: 2,
    pages: [],
  });
});

test('pages handed to a sink are not kept, and the odds and results are the same', async () => {
  const pages = [page('A', 0, 'c1'), page('B')];
  const base = { apiKey: 'k', league: 'NBA', snapshotAt: '2026-12-19T00:00:00.000Z' };
  for (const fetchPages of [fetchAndPairSGOProps, fetchSGOResultsWithTelemetry]) {
    const kept = await fetchPages({ ...base, fetchImpl: servePages(pages) });
    const seen: unknown[] = [];
    const released = await fetchPages({
      ...base,
      fetchImpl: servePages(pages),
      onRawPage: async (payload) => {
        seen.push(payload);
      },
    });
    assert.deepEqual(seen, pages);
    assert.equal(kept.rawPayloads.length, 2);
    assert.deepEqual(released.rawPayloads, []);
    assert.deepEqual(released.rawBodies, []);
    assert.deepEqual(
      { ...released, rawPayloads: null, rawBodies: null },
      { ...kept, rawPayloads: null, rawBodies: null },
    );
  }
});

const ingest = (
  repositories: ReturnType<typeof createInMemoryIngestorRepositoryBundle>,
  mode: 'fail_closed' | 'fail_open',
  spoolDir: string,
  fetchImpl = servePages([page('A')]),
) =>
  ingestLeague('NBA', 'test-key', repositories, {
    snapshotAt: '2026-12-19T00:00:00.000Z',
    skipResults: true,
    fetchImpl,
    sleep: async () => {},
    providerPayloadArchivePolicy: { mode, spoolDir },
    logger: { warn: () => {}, info: () => {} },
  });

test('no price is saved when the archive record cannot be stored', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ut-1527-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repositories = createInMemoryIngestorRepositoryBundle();
  let savesBeforeArchive = 0;
  repositories.rawPayloads.insert = async () => {
    savesBeforeArchive = (await repositories.providerOffers.listAll()).length;
    throw new Error('invented outage');
  };
  await assert.rejects(ingest(repositories, 'fail_closed', dir), /archive failure/);
  assert.equal((await repositories.providerOffers.listAll()).length, 0);
  assert.equal(savesBeforeArchive, 0);
  const left = fs.readdirSync(dir, { recursive: true }).map(String).filter((name) => name.includes('.json'));
  assert.deepEqual(left, [], 'the disk copy of an unarchived fetch is removed');

  const open = createInMemoryIngestorRepositoryBundle();
  open.rawPayloads.insert = repositories.rawPayloads.insert;
  await ingest(open, 'fail_open', dir);
  assert.ok((await open.providerOffers.listAll()).length > 0, 'fail-open still saves');
});

test('a fetch that fails part way saves nothing and leaves no disk copy', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ut-1527-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repositories = createInMemoryIngestorRepositoryBundle();
  let requests = 0;
  const failsOnPageTwo = (async (...args: Parameters<typeof fetch>) => {
    requests += 1;
    if (requests > 1) throw new Error('invented outage');
    return servePages([page('A', 0, 'c1')])(...args);
  }) as typeof fetch;
  await assert.rejects(ingest(repositories, 'fail_open', dir, failsOnPageTwo));
  assert.equal((await repositories.providerOffers.listAll()).length, 0);
  assert.deepEqual(
    fs.readdirSync(dir, { recursive: true }).map(String).filter((name) => name.includes('.json')),
    [],
  );
});

// The limit on saved reply files (WORK-2026121518) must hold for pages written one at a time.

const REPLY = 'odds-2026-12-15T00-00-00-000Z.json';

function limitedSpool(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ut-1527-limit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const warnings: string[] = [];
  return {
    dir,
    warnings,
    old(name: string, bytes: number, minutesAgo: number) {
      const file = path.join(dir, 'sgo', 'NFL', name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x'.repeat(bytes));
      const at = new Date(Date.now() - minutesAgo * 60_000);
      fs.utimesSync(file, at, at);
      return file;
    },
    open: (run: string, limits = { maxBytes: 1_000, maxFiles: 100 }) =>
      new RawPayloadCollector(
        {
          dir,
          file: path.join(dir, 'sgo', 'NBA', `${run}-${REPLY}`),
          label: 'sgo/NBA/odds',
          logger: { warn: (message) => warnings.push(message) },
          limits,
        },
        { measureJson: false },
      ),
    bytes: () =>
      fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .reduce((sum, entry) => sum + fs.statSync(path.join(entry.parentPath, entry.name)).size, 0),
  };
}

test('the saved replies never pass the limit while a reply is still arriving', async (t) => {
  const spool = limitedSpool(t);
  const oldest = spool.old(`a-${REPLY}`, 400, 30);
  const newer = spool.old(`b-${REPLY}`, 400, 20);
  const reply = spool.open('new');
  for (let page = 0; page < 5; page += 1) {
    await reply.add({}, 'p'.repeat(100));
    assert.ok(spool.bytes() <= 1_000, `after page ${page + 1}`);
  }
  const saved = await reply.keepSpool();
  assert.equal(fs.statSync(saved!).size, 505);
  assert.deepEqual([fs.existsSync(oldest), fs.existsSync(newer)], [false, true], 'oldest first, only as many as needed');
  assert.deepEqual(spool.warnings, []);
});

test('the number of saved replies is limited for pages written one at a time', async (t) => {
  const spool = limitedSpool(t);
  const files = [5, 4, 3].map((age) => spool.old(`r${age}-${REPLY}`, 1, age));
  const reply = spool.open('new', { maxBytes: 1_000, maxFiles: 3 });
  await reply.add({}, 'page');
  assert.ok(await reply.keepSpool());
  assert.deepEqual(files.map((file) => fs.existsSync(file)), [false, true, true]);
});

test('an unfinished copy left by a crash is counted and deleted like any other', async (t) => {
  const spool = limitedSpool(t);
  const crashed = spool.old(`crashed-${REPLY}.partial`, 900, 30);
  const reply = spool.open('new');
  await reply.add({}, 'p'.repeat(200));
  assert.ok(await reply.keepSpool());
  assert.equal(fs.existsSync(crashed), false);
});

test('a reply still being written is counted, and never deleted for another one', async (t) => {
  const spool = limitedSpool(t);
  const first = spool.open('first');
  await first.add({}, 'p'.repeat(700));
  const second = spool.open('second');
  await second.add({}, 'p'.repeat(700));
  assert.equal(await second.keepSpool(), null);
  assert.match(spool.warnings.join(), /reply file not saved for sgo\/NBA\/odds/);
  const saved = await first.keepSpool();
  assert.equal(fs.statSync(saved!).size, 701);

  const third = spool.open('third');
  await third.add({}, 'p'.repeat(700));
  assert.ok(await third.keepSpool(), 'a finished reply no longer reserves space');
});

test('a reply that cannot be saved is dropped with one warning, and its record is complete', async (t) => {
  const spool = limitedSpool(t);
  const stuck = spool.old(`stuck-${REPLY}`, 900, 5);
  t.mock.method(fs.promises, 'unlink', async () => {
    throw new Error('EACCES: simulated');
  });
  const reply = spool.open('new');
  await reply.add({ page: 1 }, 'a'.repeat(200));
  await reply.add({ page: 2 }, 'b'.repeat(200));
  assert.equal(await reply.keepSpool(), null);
  assert.equal(spool.warnings.length, 1);
  assert.match(spool.warnings[0]!, /EACCES/);
  assert.ok(fs.existsSync(stuck));
  assert.equal(spool.bytes(), 900, 'nothing new is left on disk');
  const record = reply.finish();
  assert.equal(record.payloadHash, sha(`${'a'.repeat(200)}\n${'b'.repeat(200)}`));
  assert.deepEqual(record.pages, [{ page: 1 }, { page: 2 }]);
});

test('a write that fails part-way leaves no file behind', async (t) => {
  const spool = limitedSpool(t);
  t.mock.method(fs.promises, 'appendFile', async (file: string) => {
    fs.writeFileSync(file, 'partial');
    throw new Error('ENOSPC: simulated');
  });
  const reply = spool.open('new');
  await reply.add({}, 'page');
  assert.equal(await reply.keepSpool(), null);
  assert.equal(spool.bytes(), 0);
  assert.match(spool.warnings.join(), /ENOSPC/);
});

test('with no limits given, pages written one at a time get the 5 GB limit', async (t) => {
  const spool = limitedSpool(t);
  const kept = spool.old(`kept-${REPLY}`, 0, 1);
  const dropped = spool.old(`dropped-${REPLY}`, 0, 2);
  fs.truncateSync(kept, 4_900_000_000);
  fs.truncateSync(dropped, 99_999_900);
  fs.utimesSync(dropped, new Date(0), new Date(0));
  const reply = new RawPayloadCollector(
    { dir: spool.dir, file: path.join(spool.dir, 'sgo', 'NBA', `new-${REPLY}`), label: 'sgo/NBA/odds' },
    { measureJson: false },
  );
  await reply.add({}, 'p'.repeat(200));
  assert.ok(await reply.keepSpool());
  assert.deepEqual([fs.existsSync(kept), fs.existsSync(dropped)], [true, false]);
});
