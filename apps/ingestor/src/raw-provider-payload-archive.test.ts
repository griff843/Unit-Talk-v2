import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import type { RawPayloadInsert, RawPayloadRecord, RawPayloadRepository } from '@unit-talk/db';

import {
  archiveRawProviderPayload,
  SPOOL_MAX_BYTES,
  SPOOL_MAX_FILES,
  shouldBlockOnArchiveFailure,
} from './raw-provider-payload-archive.js';
import { ArchiveWriteTimeoutError } from './archive-payload-guard.js';

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

class InMemoryRawPayloadRepository implements RawPayloadRepository {
  readonly inserted: RawPayloadInsert[] = [];

  async insert(input: RawPayloadInsert): Promise<RawPayloadRecord> {
    this.inserted.push(input);
    return {
      id: crypto.randomUUID(),
      provider_key: input.providerKey,
      league: input.league,
      run_id: input.runId,
      kind: input.kind,
      payload_hash: input.payloadHash,
      payload: input.payload,
      snapshot_at: input.snapshotAt,
      created_at: new Date().toISOString(),
    };
  }
}

class ThrowingRawPayloadRepository implements RawPayloadRepository {
  async insert(_input: RawPayloadInsert): Promise<RawPayloadRecord> {
    throw new Error('simulated DB failure');
  }
}

test('archiveRawProviderPayload — computes SHA-256 before transformation and writes to DB', async () => {
  const repo = new InMemoryRawPayloadRepository();
  const payload = [{ id: 'evt-1', bookmakers: [] }];
  const snapshotAt = '2026-05-23T12:00:00.000Z';

  const result = await archiveRawProviderPayload({
    providerKey: 'odds-api',
    league: 'NBA',
    runId: 'run-test-1',
    snapshotAt,
    kind: 'odds',
    payload,
    spoolDir: path.join(os.tmpdir(), 'ut-archive-test'),
    rawPayloadsRepository: repo,
  });

  assert.equal(repo.inserted.length, 1, 'should insert exactly one record');

  const inserted = repo.inserted[0];
  assert.ok(inserted !== undefined);
  assert.equal(inserted.providerKey, 'odds-api');
  assert.equal(inserted.league, 'NBA');
  assert.equal(inserted.kind, 'odds');
  assert.equal(inserted.snapshotAt, snapshotAt);

  const expectedHash = sha256Hex(JSON.stringify(payload));
  assert.equal(inserted.payloadHash, expectedHash, 'hash must match SHA-256 of raw JSON serialization');
  assert.equal(result.payloadHash, expectedHash, 'result must expose the hash');
});

test('archiveRawProviderPayload — throws when DB write fails (fail-closed)', async () => {
  const repo = new ThrowingRawPayloadRepository();

  await assert.rejects(
    () =>
      archiveRawProviderPayload({
        providerKey: 'odds-api',
        league: 'NBA',
        runId: 'run-test-2',
        snapshotAt: '2026-05-23T12:00:00.000Z',
        kind: 'odds',
        payload: [],
        spoolDir: path.join(os.tmpdir(), 'ut-archive-test'),
        rawPayloadsRepository: repo,
      }),
    /simulated DB failure/,
    'archive failure must propagate — no silent swallow',
  );
});

test('shouldBlockOnArchiveFailure — fail_closed returns true, fail_open returns false', () => {
  assert.equal(shouldBlockOnArchiveFailure('fail_closed'), true);
  assert.equal(shouldBlockOnArchiveFailure('fail_open'), false);
});

test('archiveRawProviderPayload — hash is computed from raw payload before any mutation', async () => {
  const repo = new InMemoryRawPayloadRepository();
  const originalPayload = { events: [{ id: 'e1', odds: 110 }] };
  const snapshotAt = '2026-05-23T13:00:00.000Z';

  await archiveRawProviderPayload({
    providerKey: 'sgo',
    league: 'NFL',
    runId: 'run-test-3',
    snapshotAt,
    kind: 'odds',
    payload: originalPayload,
    spoolDir: path.join(os.tmpdir(), 'ut-archive-test'),
    rawPayloadsRepository: repo,
  });

  const expectedHash = sha256Hex(JSON.stringify(originalPayload));
  const record = repo.inserted[0];
  assert.ok(record !== undefined);
  assert.equal(record.payloadHash, expectedHash);
  // Verify the hash would change if the payload were mutated (adversarial)
  const mutatedHash = sha256Hex(JSON.stringify({ events: [{ id: 'e1', odds: 999 }] }));
  assert.notEqual(record.payloadHash, mutatedHash, 'hash must be pre-mutation');
});

class HangingRawPayloadRepository implements RawPayloadRepository {
  insert(_input: RawPayloadInsert): Promise<RawPayloadRecord> {
    // Resolves only AFTER the write timeout (25ms) has fired — models a hung PostgREST
    // insert. It still settles (at 40ms) so the test runner's event loop stays clean.
    return new Promise<RawPayloadRecord>((resolve) => {
      setTimeout(() => resolve({ id: 'raw-hang' } as unknown as RawPayloadRecord), 40);
    });
  }
}

test('UTV2-1294: a normal small payload is still written verbatim (regression)', async () => {
  const repo = new InMemoryRawPayloadRepository();
  const payload = { league: 'NFL', odds: [{ a: 1 }] };

  const result = await archiveRawProviderPayload({
    providerKey: 'sgo',
    league: 'NFL',
    runId: 'run-small',
    snapshotAt: '2026-06-23T18:00:00.000Z',
    kind: 'odds',
    payload,
    spoolDir: path.join(os.tmpdir(), 'ut-archive-test'),
    rawPayloadsRepository: repo,
    maxPayloadBytes: 1_000_000,
  });

  assert.equal(result.oversized, false);
  assert.equal(repo.inserted.length, 1);
  assert.deepEqual(repo.inserted[0]!.payload, payload, 'small payload persisted untouched');
});

test('UTV2-1294: an oversized payload is capped — compact metadata is written, never the giant blob, and it does not throw', async () => {
  const repo = new InMemoryRawPayloadRepository();
  const payload = { league: 'MLB', odds: 'x'.repeat(5_000) };

  const result = await archiveRawProviderPayload({
    providerKey: 'sgo',
    league: 'MLB',
    runId: 'run-big',
    snapshotAt: '2026-06-23T18:00:00.000Z',
    kind: 'odds',
    payload,
    spoolDir: path.join(os.tmpdir(), 'ut-archive-test'),
    rawPayloadsRepository: repo,
    eventIds: ['evt-1', 'evt-2'],
    maxPayloadBytes: 100, // force the guard without allocating megabytes
  });

  assert.equal(result.oversized, true);
  assert.equal(repo.inserted.length, 1);
  const written = repo.inserted[0]!.payload as Record<string, unknown>;
  assert.equal(written.reason, 'payload_too_large');
  assert.equal(written.league, 'MLB');
  assert.equal(written.kind, 'odds');
  assert.equal(written.payloadHash, result.payloadHash);
  assert.deepEqual(written.eventIds, ['evt-1', 'evt-2']);
  assert.equal('odds' in written, false, 'the original giant field must be absent from the DB row');
  assert.ok(result.payloadBytes > 100);
  // provenance hash is still over the real payload
  assert.equal(result.payloadHash, sha256Hex(JSON.stringify(payload)));
});

test('UTV2-1294: a hung archive insert is bounded by the write timeout (cannot consume the 120s statement window)', async () => {
  const repo = new HangingRawPayloadRepository();
  const start = Date.now();
  await assert.rejects(
    () =>
      archiveRawProviderPayload({
        providerKey: 'sgo',
        league: 'MLB',
        runId: 'run-hang',
        snapshotAt: '2026-06-23T18:00:00.000Z',
        kind: 'odds',
        payload: { a: 1 },
        spoolDir: path.join(os.tmpdir(), 'ut-archive-test'),
        rawPayloadsRepository: repo,
        maxPayloadBytes: 1_000_000,
        writeTimeoutMs: 25,
      }),
    (error: unknown) => error instanceof ArchiveWriteTimeoutError,
  );
  assert.ok(Date.now() - start < 5_000, 'caller freed in ~25ms, not 120s');
  await new Promise((resolve) => setTimeout(resolve, 60));
});


// ── WORK-2026121520: the saved reply files can never fill the host's disk ────

function spoolFixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ut-spool-limit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const warnings: string[] = [];
  const repo = new InMemoryRawPayloadRepository();
  return {
    dir,
    repo,
    warnings,
    /** An existing file of this size, saved this many minutes ago. Sparse, so it takes no real space. */
    old(relative: string, bytes: number, minutesAgo: number) {
      const file = path.join(dir, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '');
      fs.truncateSync(file, bytes);
      const at = new Date(Date.now() - minutesAgo * 60_000);
      fs.utimesSync(file, at, at);
      return file;
    },
    save(bytes: number, spoolLimits?: { maxBytes: number; maxFiles: number }) {
      return archiveRawProviderPayload({
        providerKey: 'sgo',
        league: 'NBA',
        runId: 'run-new',
        snapshotAt: '2026-12-16T03:00:00.000Z',
        kind: 'odds',
        payload: [],
        rawBody: 'x'.repeat(bytes - 1),
        spoolDir: dir,
        rawPayloadsRepository: repo,
        logger: { warn: (message) => warnings.push(message) },
        ...(spoolLimits ? { spoolLimits } : {}),
      });
    },
  };
}

const spoolName = (run: string, kind = 'odds') => `${run}-${kind}-2026-12-15T00-00-00-000Z.json`;

test('WORK-2026121520: the oldest saved replies go first, whatever their league or provider, and only as many as needed', async (t) => {
  const spool = spoolFixture(t);
  const newest = spool.old(`sgo/NBA/${spoolName('a')}`, 400, 1);
  const oldest = spool.old(`sgo/NBA/${spoolName('z')}`, 400, 30);
  const second = spool.old(`odds-api/MLB/${spoolName('b', 'results')}`, 400, 20);
  const third = spool.old(`sgo/NFL/${spoolName('c')}`, 400, 10);

  const result = await spool.save(200, { maxBytes: 1_000, maxFiles: 100 });

  assert.deepEqual([oldest, second, third, newest].map((file) => fs.existsSync(file)), [false, false, true, true]);
  assert.ok(result.archivePath && fs.statSync(result.archivePath).size === 200);
  assert.deepEqual(spool.warnings, []);
});

test('WORK-2026121520: the number of saved replies is limited too', async (t) => {
  const spool = spoolFixture(t);
  const files = [5, 4, 3].map((age) => spool.old(`sgo/NBA/${spoolName(`r${age}`)}`, 1, age));
  const result = await spool.save(10, { maxBytes: 1_000, maxFiles: 3 });
  assert.deepEqual(files.map((file) => fs.existsSync(file)), [false, true, true]);
  assert.ok(result.archivePath && fs.existsSync(result.archivePath));
});

test('WORK-2026121520: with no setting at all, the limits are 5 GB and 10,000 files', async (t) => {
  assert.equal(SPOOL_MAX_BYTES, 5_000_000_000);
  assert.equal(SPOOL_MAX_FILES, 10_000);
  const spool = spoolFixture(t);
  const kept = spool.old(`sgo/NBA/${spoolName('kept')}`, SPOOL_MAX_BYTES - 1_000, 1);
  const dropped = spool.old(`sgo/NBA/${spoolName('dropped')}`, 901, 2);
  assert.ok((await spool.save(100)).archivePath);
  assert.deepEqual([fs.existsSync(kept), fs.existsSync(dropped)], [true, false]);
});

test('WORK-2026121520: when an old reply cannot be deleted, nothing more is saved and ingestion carries on', async (t) => {
  const spool = spoolFixture(t);
  const stuck = spool.old(`sgo/NFL/${spoolName('stuck')}`, 900, 5);
  t.mock.method(fs.promises, 'unlink', async () => {
    throw new Error('EACCES: simulated');
  });

  const result = await spool.save(200, { maxBytes: 1_000, maxFiles: 100 });

  assert.equal(result.archivePath, null);
  assert.equal(spool.repo.inserted.length, 1, 'the database copy is still written');
  assert.ok(fs.existsSync(stuck));
  assert.deepEqual(fs.readdirSync(path.join(spool.dir, 'sgo/NBA')), [], 'no new file');
  assert.equal(spool.warnings.length, 1);
  assert.match(spool.warnings[0]!, /reply file not saved for sgo\/NBA\/odds: EACCES/);
});

test('WORK-2026121520: a write that fails part-way leaves no file behind and ingestion carries on', async (t) => {
  const spool = spoolFixture(t);
  t.mock.method(fs.promises, 'writeFile', async (file: string) => {
    fs.writeFileSync(file, 'partial');
    throw new Error('ENOSPC: simulated');
  });

  const result = await spool.save(200);

  assert.equal(result.archivePath, null);
  assert.equal(spool.repo.inserted.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(spool.dir, 'sgo/NBA')), []);
  assert.match(spool.warnings.join(), /ENOSPC/);
});

test('WORK-2026121520: a reply larger than the whole limit is not saved and deletes nothing', async (t) => {
  const spool = spoolFixture(t);
  const existing = spool.old(`sgo/NBA/${spoolName('a')}`, 400, 5);
  const result = await spool.save(1_001, { maxBytes: 1_000, maxFiles: 100 });
  assert.equal(result.archivePath, null);
  assert.ok(fs.existsSync(existing));
});

test('WORK-2026121520: only files this module named are ever deleted', async (t) => {
  const spool = spoolFixture(t);
  const other = [
    spool.old('sgo/NBA/notes.json', 5_000, 60),
    spool.old('package.json', 5_000, 60),
    spool.old(`sgo/NBA/${spoolName('a')}.bak`, 5_000, 60),
  ];
  assert.ok((await spool.save(200, { maxBytes: 1_000, maxFiles: 1 })).archivePath);
  assert.ok(other.every((file) => fs.existsSync(file)));
});

test('WORK-2026121520: a failed save is logged even when the caller passes no logger', async (t) => {
  const spool = spoolFixture(t);
  const warn = t.mock.method(console, 'warn', () => undefined);
  t.mock.method(fs.promises, 'writeFile', async () => {
    throw new Error('ENOSPC: simulated');
  });
  await archiveRawProviderPayload({
    providerKey: 'sgo',
    league: 'NBA',
    runId: 'run-new',
    snapshotAt: '2026-12-16T03:00:00.000Z',
    kind: 'results',
    payload: [],
    spoolDir: spool.dir,
    rawPayloadsRepository: spool.repo,
  });
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /reply file not saved for sgo\/NBA\/results: ENOSPC/);
});
