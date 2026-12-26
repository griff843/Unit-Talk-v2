import assert from 'node:assert/strict';
import test from 'node:test';

import type { GradeResultInsertInput } from './repositories.js';
import {
  DatabaseEventParticipantRepository,
  DatabaseGradeResultRepository,
  DatabaseParticipantRepository,
} from './runtime-repositories.js';

// WORK-2026121527: the database calls that save a whole game at once. The requests are
// answered by a stand-in for PostgREST; the live suite proves them against Postgres.

const connection = { url: 'http://127.0.0.1:1', key: 'not-a-key', role: 'service_role' } as never;

function withPostgrest(
  answer: (request: { method: string; url: URL; body: unknown }) => { status?: number; body: unknown },
) {
  const requests: Array<{ method: string; url: URL; body: unknown }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = {
      method: init?.method ?? 'GET',
      url: new URL(String(input)),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null,
    };
    requests.push(request);
    const { status = 200, body } = answer(request);
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { requests, restore: () => { globalThis.fetch = original; } };
}

const result = (n: number): GradeResultInsertInput => ({
  eventId: 'event',
  participantId: null,
  marketKey: `market-${n}`,
  actualValue: n,
  source: 'sgo',
  sourcedAt: '2026-12-20T00:00:00.000Z',
});

test('a game with more than 1000 results is read in full', async () => {
  const rows = Array.from({ length: 2000 }, (_, i) => ({ id: String(i) }));
  const server = withPostgrest(({ url }) => {
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const limit = Math.min(1000, Number(url.searchParams.get('limit') ?? 1000));
    return { body: rows.slice(offset, offset + limit) };
  });
  try {
    const read = await new DatabaseGradeResultRepository(connection).listByEvent('event');
    assert.equal(read.length, 2000);
    assert.equal(new Set(read.map((row) => row.id)).size, 2000);
    assert.ok(
      server.requests.every(({ url }) => url.searchParams.get('order')?.endsWith('id.asc')),
      'pages need a fixed order, or a row can be missed between them',
    );
  } finally {
    server.restore();
  }
});

test('new results are sent 500 at a time', async () => {
  const server = withPostgrest(() => ({ status: 201, body: null }));
  try {
    const already = await new DatabaseGradeResultRepository(connection).insertMany(
      Array.from({ length: 1001 }, (_, i) => result(i)),
    );
    assert.deepEqual(already, []);
    assert.deepEqual(server.requests.map(({ body }) => (body as unknown[]).length), [500, 500, 1]);
  } finally {
    server.restore();
  }
});

test('one duplicate does not cost the other results, and the stored row is returned', async () => {
  const stored = { market_key: 'market-1', actual_value: 99, sourced_at: '2026-12-19T00:00:00+00:00' };
  const saved: number[] = [];
  const server = withPostgrest(({ method, body }) => {
    if (method === 'GET') return { body: [stored] };
    const duplicate = { status: 409, body: { code: '23505', message: 'duplicate key' } };
    if (Array.isArray(body)) return duplicate;
    const row = body as { actual_value: number; sourced_at: string };
    if (row.actual_value === 1) return duplicate;
    saved.push(row.actual_value);
    return { status: 201, body: row };
  });
  try {
    const already = await new DatabaseGradeResultRepository(connection).insertMany([0, 1, 2].map(result));
    assert.deepEqual(saved, [0, 2]);
    assert.equal(already.length, 1);
    assert.equal(Number(already[0]!.actual_value), 99);
  } finally {
    server.restore();
  }
});

test('WORK-2026121527: a refused result does not cost the results after it, in its chunk or a later one', async () => {
  let saved: number[] = [];
  const server = withPostgrest(({ body }) => {
    const rows = (Array.isArray(body) ? body : [body]) as Array<{ actual_value: number }>;
    if (rows.some((row) => row.actual_value === 1)) {
      return { status: 400, body: { code: '23514', message: 'violates check constraint' } };
    }
    saved.push(...rows.map((row) => row.actual_value));
    return { status: 201, body: Array.isArray(body) ? null : body };
  });
  const inputs = Array.from({ length: 501 }, (_, i) => result(i));
  const expected = inputs.map((input) => input.actualValue).filter((value) => value !== 1);
  try {
    const repository = new DatabaseGradeResultRepository(connection);
    const refused: string[] = [];
    const already = await repository.insertMany(inputs, (input, reason) => {
      refused.push(`${input.marketKey}: ${reason}`);
    });
    assert.deepEqual(saved, expected);
    assert.deepEqual(already, []);
    assert.deepEqual(refused, ['market-1: Failed to insert game result: violates check constraint']);

    // With nobody to tell, it is an error, but only after the rest is saved.
    saved = [];
    await assert.rejects(repository.insertMany(inputs), /violates check constraint/);
    assert.deepEqual(saved, expected);
  } finally {
    server.restore();
  }
});

test('WORK-2026121527: any other error on one row still stops the save', async () => {
  const server = withPostgrest(({ body }) =>
    Array.isArray(body)
      ? { status: 409, body: { code: '23505', message: 'duplicate key' } }
      : { status: 500, body: { code: '57014', message: 'canceling statement due to statement timeout' } },
  );
  try {
    const refused: unknown[] = [];
    await assert.rejects(
      new DatabaseGradeResultRepository(connection).insertMany([result(1), result(2)], (input) => {
        refused.push(input);
      }),
      /statement timeout/,
    );
    assert.equal(server.requests.length, 2);
    assert.deepEqual(refused, []);
  } finally {
    server.restore();
  }
});

test('any other refusal is an error, not a retry one row at a time', async () => {
  const server = withPostgrest(() => ({
    status: 500,
    body: { code: '57014', message: 'canceling statement due to statement timeout' },
  }));
  try {
    await assert.rejects(
      new DatabaseGradeResultRepository(connection).insertMany([result(1), result(2)]),
      /statement timeout/,
    );
    assert.equal(server.requests.length, 1);
  } finally {
    server.restore();
  }
});

test('players are looked up 100 at a time, each once', async () => {
  const server = withPostgrest(() => ({ body: [{ id: 'x' }] }));
  try {
    const ids = Array.from({ length: 150 }, (_, i) => `P${i}`);
    const rows = await new DatabaseParticipantRepository(connection).listByExternalIds([...ids, ...ids]);
    assert.equal(server.requests.length, 2);
    assert.equal(rows.length, 2);
  } finally {
    server.restore();
  }
});

test('new players are saved in one request, and a stored player only at the version that was read', async () => {
  const server = withPostgrest(({ method, body }) =>
    method === 'GET'
      ? { body: [{ id: 'id-1', external_id: 'P1', xmin: '7', metadata: { headshot_url: 'photo', position: 'C' } }] }
      : { status: 201, body: method === 'PATCH' ? [body] : body },
  );
  try {
    const player = (externalId: string) => ({
      externalId,
      displayName: externalId,
      participantType: 'player' as const,
      sport: 'NBA',
      league: 'NBA',
      metadata: { headshot_url: null, position: null },
    });
    const rows = await new DatabaseParticipantRepository(connection).upsertManyByExternalId([
      player('P1'),
      player('P2'),
    ]);
    assert.deepEqual(server.requests.map(({ method }) => method), ['GET', 'POST', 'PATCH']);
    assert.deepEqual(
      (server.requests[1]!.body as Array<{ external_id: string }>).map((row) => row.external_id),
      ['P2'],
    );
    assert.match(String(server.requests[2]!.url), /id=eq\.id-1&xmin=eq\.7/);
    assert.deepEqual(
      rows.map((row) => [row.external_id, row.metadata]),
      [
        ['P1', { headshot_url: 'photo', position: null }],
        ['P2', { headshot_url: null, position: null }],
      ],
    );
  } finally {
    server.restore();
  }
});

test('a batch of players or links that comes back short is an error', async () => {
  const server = withPostgrest(({ method }) => ({ status: method === 'GET' ? 200 : 201, body: [] }));
  try {
    await assert.rejects(
      new DatabaseParticipantRepository(connection).upsertManyByExternalId([
        { externalId: 'P1', displayName: 'P1', participantType: 'player', metadata: {} },
      ]),
      /0 of 1 rows returned/,
    );
    await assert.rejects(
      new DatabaseEventParticipantRepository(connection).upsertMany([
        { eventId: 'event', participantId: 'p', role: 'competitor' },
      ]),
      /0 of 1 rows returned/,
    );
  } finally {
    server.restore();
  }
});
