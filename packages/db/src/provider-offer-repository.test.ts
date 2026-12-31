import test from 'node:test';
import assert from 'node:assert/strict';

import { createPrivilegedClient } from './privileged-client-boundary.js';

import { chunkForUrl, pickClosingOffer, URL_LIST_BUDGET, urlChunkNote, urlListBytes } from './closing-price.js';
import {
  DatabaseClosingPriceRepository,
  DatabaseProviderOfferRepository,
  InMemoryProviderOfferRepository,
} from './runtime-repositories.js';
import type {
  ProviderCycleStatusUpsertInput,
  ProviderOfferMergeResult,
  ProviderOfferStageInput,
  ProviderOfferStageResult,
  ProviderOfferUpsertInput,
  ProviderOfferUpsertResult,
} from './repositories.js';

type ProviderOfferRepositoryHarness = {
  client: {
    from(table: string): {
      select(): unknown;
      upsert(
        rows: Array<Record<string, unknown>>,
        options: Record<string, unknown>,
      ): Promise<{ error: null; count?: number | null }>;
    };
  };
  upsertBatch(offers: ProviderOfferUpsertInput[]): Promise<ProviderOfferUpsertResult>;
};

type ClosingOffersHarness = {
  client: {
    from(table: string): {
      select(columns: string): {
        eq(column: string, value: boolean): {
          gte(column: string, value: string): {
            lt(column: string, value: string): {
              range(
                from: number,
                to: number,
              ): Promise<{ data: unknown[] | null; error: { message: string } | null }>;
            };
          };
        };
      };
    };
  };
  listClosingOffers(since: string): Promise<unknown[]>;
};

type StageBatchHarness = {
  client: {
    from(table: string): {
      select(columns: string): {
        in(column: string, values: string[]): {
          in(
            secondColumn: string,
            secondValues: string[],
          ): Promise<{
            data: Array<{ run_id: string; idempotency_key: string }>;
            error: null;
          }>;
        };
      };
      upsert(
        rows: Array<Record<string, unknown>>,
        options: Record<string, unknown>,
      ): Promise<{ data: unknown; error: null }>;
    };
  };
  stageBatch(offers: ProviderOfferStageInput[]): Promise<ProviderOfferStageResult>;
};

type MergeHarness = {
  client: {
    rpc(
      fn: string,
      args: Record<string, unknown>,
    ): Promise<{
      data: Array<{
        processed_count: number;
        merged_count: number;
        duplicate_count: number;
      }>;
      error: null;
    }>;
  };
  mergeStagedCycle(input: {
    runId: string;
    maxRows: number;
    identityStrategy: string;
  }): Promise<ProviderOfferMergeResult>;
};

type CycleStatusHarness = {
  client: {
    from(table: string): {
      upsert(row: Record<string, unknown>, options: Record<string, unknown>): {
        select(columns: string): {
          single(): Promise<{
            data: Record<string, unknown>;
            error: null;
          }>;
        };
      };
    };
  };
  upsertCycleStatus(input: ProviderCycleStatusUpsertInput): Promise<Record<string, unknown>>;
};

/** The writer's check for newer current prices, finding none. */
function noNewerCurrentOffers() {
  const query = { eq: () => query, in: () => query, gt: () => query, order: () => query, range: async () => ({ data: [], error: null }) };
  return query;
}

test('DatabaseProviderOfferRepository.upsertBatch uses ignoreDuplicates to preserve first-write flags', async () => {
  const historyUpsertCalls: Array<{
    rows: Array<Record<string, unknown>>;
    options: Record<string, unknown>;
  }> = [];
  const currentUpsertCalls: Array<{
    rows: Array<Record<string, unknown>>;
    options: Record<string, unknown>;
  }> = [];

  const fakeClient = {
    from(table: string) {
      if (table === 'provider_offer_history') {
        return {
          select() {
            throw new Error('provider_offer_history select should not be called in upsertBatch');
          },
          async upsert(rows: Array<Record<string, unknown>>, options: Record<string, unknown>) {
            historyUpsertCalls.push({ rows, options });
            return {
              error: null,
              count: 0,
            };
          },
        };
      }

      assert.equal(table, 'provider_offer_current');
      return {
        select: noNewerCurrentOffers,
        async upsert(rows: Array<Record<string, unknown>>, options: Record<string, unknown>) {
          currentUpsertCalls.push({ rows, options });
          return {
            error: null,
          };
        },
      };
    },
  };

  const repository = Object.create(
    DatabaseProviderOfferRepository.prototype,
  ) as unknown as ProviderOfferRepositoryHarness;
  repository.client = fakeClient;

  const offers: ProviderOfferUpsertInput[] = [
    {
      providerKey: 'sgo',
      providerEventId: 'evt-1',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: null,
      sportKey: 'NBA',
      line: 220.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: true,
      isClosing: false,
      snapshotAt: '2026-04-06T17:15:06.008Z',
      idempotencyKey: 'dup-key',
      bookmakerKey: 'pinnacle',
    },
    {
      providerKey: 'sgo',
      providerEventId: 'evt-1',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: null,
      sportKey: 'NBA',
      line: 220.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: true,
      snapshotAt: '2026-04-06T17:15:06.008Z',
      idempotencyKey: 'dup-key',
      bookmakerKey: 'pinnacle',
    },
  ];

  const result = await repository.upsertBatch(offers);

  assert.equal(historyUpsertCalls.length, 1);
  assert.deepEqual(historyUpsertCalls[0]?.options, {
    onConflict: 'snapshot_at,idempotency_key',
    ignoreDuplicates: true,
    count: 'exact',
  });
  assert.equal(historyUpsertCalls[0]?.rows.length, 1);
  assert.equal(historyUpsertCalls[0]?.rows[0]?.idempotency_key, 'dup-key');
  assert.equal(historyUpsertCalls[0]?.rows[0]?.is_opening, false);
  assert.equal(historyUpsertCalls[0]?.rows[0]?.is_closing, true);
  assert.equal(currentUpsertCalls.length, 1);
  assert.deepEqual(currentUpsertCalls[0]?.options, {
    onConflict: 'identity_key',
    ignoreDuplicates: false,
  });
  assert.equal(currentUpsertCalls[0]?.rows.length, 1);
  assert.equal(currentUpsertCalls[0]?.rows[0]?.idempotency_key, 'dup-key');
  assert.equal(currentUpsertCalls[0]?.rows[0]?.identity_key, 'sgo:evt-1:points-all-game-ou::pinnacle');
  assert.deepEqual(result, {
    insertedCount: 0,
    updatedCount: 1,
    totalProcessed: 1,
    historyCount: 1,
  });
});

test('WORK-2026121527: the counts come from the history save, 500 rows at a time', async () => {
  const save = async (counts: Array<number | null>) => {
    const sizes: number[] = [];
    const repository = Object.create(
      DatabaseProviderOfferRepository.prototype,
    ) as unknown as ProviderOfferRepositoryHarness;
    repository.client = {
      from(table: string) {
        return {
          select() {
            if (table === 'provider_offer_current') return noNewerCurrentOffers();
            throw new Error('no history row is read before it is saved');
          },
          async upsert(rows: Array<Record<string, unknown>>) {
            if (table !== 'provider_offer_history') return { error: null, count: null };
            sizes.push(rows.length);
            return { error: null, count: counts[sizes.length - 1] ?? null };
          },
        };
      },
    };
    const result = await repository.upsertBatch(
      Array.from({ length: 600 }, (_, i) => ({
        providerKey: 'sgo',
        providerEventId: 'evt-1',
        providerMarketKey: `market-${i}`,
        providerParticipantId: null,
        sportKey: 'NBA',
        line: 220.5,
        overOdds: -110,
        underOdds: -110,
        devigMode: 'PAIRED' as const,
        isOpening: false,
        isClosing: false,
        snapshotAt: '2026-04-06T17:15:06.008Z',
        idempotencyKey: `key-${i}`,
        bookmakerKey: 'pinnacle',
      })),
    );
    return { sizes, result };
  };

  const { sizes, result } = await save([480, 100]);
  assert.deepEqual(sizes, [500, 100]);
  assert.deepEqual(result, { insertedCount: 580, updatedCount: 20, totalProcessed: 600, historyCount: 600 });
  // A count that is missing is an error, never a guess.
  await assert.rejects(save([500, null]), /returned no row count/);
});

test('DatabaseProviderOfferRepository.listClosingOffers paginates windowed results', async () => {
  const fixedNow = Date.parse('2026-04-27T15:30:00.000Z');
  const originalNow = Date.now;
  Date.now = () => fixedNow;

  const ltFilters: Array<{ column: string; value: string }> = [];
  const rangeCalls: Array<{ from: number; to: number }> = [];
  const firstPage = Array.from({ length: 1000 }, (_unused, index) => ({
    id: `id-${String(1000 - index).padStart(4, '0')}`,
    snapshot_at: '2026-04-27T15:15:00.000Z',
  }));

  const pages = [
    {
      data: firstPage,
      error: null,
    },
    {
      data: [
        {
          id: '90000000-0000-0000-0000-000000000000',
          snapshot_at: '2026-04-27T14:58:00.000Z',
        },
      ],
      error: null,
    },
  ];
  let pageIndex = 0;

  const fakeClient = {
    from(table: string) {
      assert.equal(table, 'provider_offer_history');
      return {
        select(columns: string) {
          assert.equal(columns, '*');
          return {
            eq(column: string, value: boolean) {
              assert.equal(column, 'is_closing');
              assert.equal(value, true);
              return {
                gte(gteColumn: string, gteValue: string) {
                  assert.equal(gteColumn, 'snapshot_at');
                  assert.equal(gteValue, '2026-04-27T15:00:00.000Z');
                  return {
                    lt(ltColumn: string, ltValue: string) {
                      ltFilters.push({ column: ltColumn, value: ltValue });
                      return {
                        async range(from: number, to: number) {
                          rangeCalls.push({ from, to });
                          return pages[pageIndex++] ?? { data: [], error: null };
                        },
                      };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  const repository = Object.create(
    DatabaseProviderOfferRepository.prototype,
  ) as unknown as ClosingOffersHarness;
  repository.client = fakeClient;

  try {
    const rows = await repository.listClosingOffers('2026-04-27T15:00:00.000Z');
    assert.equal(rows.length, 1001);
    assert.deepEqual(rangeCalls, [
      { from: 0, to: 999 },
      { from: 1000, to: 1999 },
    ]);
    assert.deepEqual(ltFilters, [
      { column: 'snapshot_at', value: '2026-04-27T15:30:00.000Z' },
      { column: 'snapshot_at', value: '2026-04-27T15:30:00.000Z' },
    ]);
  } finally {
    Date.now = originalNow;
  }
});

test('DatabaseProviderOfferRepository.listClosingOffers fails loudly on timeout', async () => {
  const fakeClient = {
    from(table: string) {
      assert.equal(table, 'provider_offer_history');
      return {
        select() {
          return {
            eq() {
              return {
                gte() {
                  return {
                    lt() {
                      return {
                        async range(_from: number, _to: number) {
                          return {
                            data: null,
                            error: { message: 'canceling statement due to statement timeout' },
                          };
                        },
                      };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  const repository = Object.create(
    DatabaseProviderOfferRepository.prototype,
  ) as unknown as ClosingOffersHarness;
  repository.client = fakeClient;

  await assert.rejects(
    () => repository.listClosingOffers('2026-04-27T00:00:00.000Z'),
    /must fail loudly when closing data is unavailable/i,
  );
});

test('DatabaseProviderOfferRepository.stageBatch scopes idempotency to run_id plus idempotency_key', async () => {
  const upsertCalls: Array<{
    rows: Array<Record<string, unknown>>;
    options: Record<string, unknown>;
  }> = [];

  const fakeClient = {
    from(table: string) {
      assert.equal(table, 'provider_offer_staging');
      return {
        select(columns: string) {
          assert.equal(columns, 'run_id,idempotency_key');
          return {
            in(column: string, values: string[]) {
              assert.equal(column, 'run_id');
              assert.deepEqual(values, ['run-1']);
              return {
                async in(secondColumn: string, secondValues: string[]) {
                  assert.equal(secondColumn, 'idempotency_key');
                  assert.deepEqual(secondValues, ['dup-key', 'fresh-key']);
                  return {
                    data: [{ run_id: 'run-1', idempotency_key: 'dup-key' }],
                    error: null,
                  };
                },
              };
            },
          };
        },
        async upsert(rows: Array<Record<string, unknown>>, options: Record<string, unknown>) {
          upsertCalls.push({ rows, options });
          return { data: null, error: null };
        },
      };
    },
  };

  const repository = Object.create(
    DatabaseProviderOfferRepository.prototype,
  ) as unknown as StageBatchHarness;
  repository.client = fakeClient;

  const result = await repository.stageBatch([
    {
      runId: 'run-1',
      league: 'NBA',
      identityKey: 'identity-1',
      providerKey: 'sgo',
      providerEventId: 'evt-1',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: 'player-1',
      sportKey: 'NBA',
      line: 22.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: true,
      isClosing: false,
      snapshotAt: '2026-04-28T12:00:00.000Z',
      idempotencyKey: 'dup-key',
      bookmakerKey: 'pinnacle',
    },
    {
      runId: 'run-1',
      league: 'NBA',
      identityKey: 'identity-2',
      providerKey: 'sgo',
      providerEventId: 'evt-1',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: 'player-1',
      sportKey: 'NBA',
      line: 23.5,
      overOdds: -108,
      underOdds: -112,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-04-28T12:01:00.000Z',
      idempotencyKey: 'fresh-key',
      bookmakerKey: 'pinnacle',
    },
  ]);

  assert.equal(upsertCalls.length, 1);
  assert.deepEqual(upsertCalls[0]?.options, {
    onConflict: 'run_id,idempotency_key',
    ignoreDuplicates: true,
  });
  assert.equal(upsertCalls[0]?.rows.length, 2);
  assert.equal(upsertCalls[0]?.rows[0]?.run_id, 'run-1');
  assert.equal(upsertCalls[0]?.rows[0]?.identity_key, 'identity-1');
  assert.deepEqual(result, {
    stagedCount: 1,
    duplicateCount: 1,
    totalProcessed: 2,
  });
});

test('DatabaseProviderOfferRepository.mergeStagedCycle delegates to bounded merge rpc', async () => {
  let rpcCall: { fn: string; args: Record<string, unknown> } | null = null;

  const fakeClient = {
    async rpc(fn: string, args: Record<string, unknown>) {
      rpcCall = { fn, args };
      return {
        data: [{ processed_count: 2, merged_count: 1, duplicate_count: 1 }],
        error: null,
      };
    },
  };

  const repository = Object.create(
    DatabaseProviderOfferRepository.prototype,
  ) as unknown as MergeHarness;
  repository.client = fakeClient;

  const result = await repository.mergeStagedCycle({
    runId: 'run-merge-1',
    maxRows: 50,
    identityStrategy: 'provider_event_market_participant_book',
  });

  assert.deepEqual(rpcCall, {
    fn: 'merge_provider_offer_staging_cycle',
    args: {
      p_run_id: 'run-merge-1',
      p_max_rows: 50,
      p_identity_strategy: 'provider_event_market_participant_book',
    },
  });
  assert.deepEqual(result, {
    processedCount: 2,
    mergedCount: 1,
    duplicateCount: 1,
  });
});

test('DatabaseProviderOfferRepository.upsertCycleStatus persists freshness and proof state', async () => {
  let capturedRow: Record<string, unknown> | null = null;

  const fakeClient = {
    from(table: string) {
      assert.equal(table, 'provider_cycle_status');
      return {
        upsert(row: Record<string, unknown>, options: Record<string, unknown>) {
          capturedRow = row;
          assert.deepEqual(options, { onConflict: 'run_id' });
          return {
            select(columns: string) {
              assert.equal(columns, '*');
              return {
                async single() {
                  return {
                    data: {
                      ...row,
                      created_at: '2026-04-28T12:00:00.000Z',
                      updated_at: '2026-04-28T12:01:00.000Z',
                    },
                    error: null,
                  };
                },
              };
            },
          };
        },
      };
    },
  };

  const repository = Object.create(
    DatabaseProviderOfferRepository.prototype,
  ) as unknown as CycleStatusHarness;
  repository.client = fakeClient;

  const result = await repository.upsertCycleStatus({
    runId: 'run-status-1',
    providerKey: 'sgo',
    league: 'NBA',
    cycleSnapshotAt: '2026-04-28T12:00:00.000Z',
    stageStatus: 'merge_blocked',
    freshnessStatus: 'stale',
    proofStatus: 'required',
    stagedCount: 12,
    duplicateCount: 3,
    lastError: 'Freshness gate blocked merge with status=stale',
    metadata: { gate: 'freshness' },
  });

  assert.deepEqual(capturedRow, {
    run_id: 'run-status-1',
    provider_key: 'sgo',
    league: 'NBA',
    cycle_snapshot_at: '2026-04-28T12:00:00.000Z',
    stage_status: 'merge_blocked',
    freshness_status: 'stale',
    proof_status: 'required',
    staged_count: 12,
    merged_count: 0,
    duplicate_count: 3,
    failure_category: null,
    failure_scope: null,
    affected_provider_key: null,
    affected_sport_key: null,
    affected_market_key: null,
    last_error: 'Freshness gate blocked merge with status=stale',
    metadata: { gate: 'freshness' },
  });
  assert.equal(result.run_id, 'run-status-1');
  assert.equal(result.stage_status, 'merge_blocked');
});

// ── Closing price: never SGO's opening price, and one fixed order for ties ──────────────

const START = '2026-12-15T23:00:00.000Z';
const CLOSE_CRITERIA = { providerEventId: 'evt', providerMarketKey: 'points', providerParticipantId: 'p1', before: START };

interface StoredPrice { key: string; at?: string; over?: number | null; book?: string | null; provider?: string; opening?: boolean }

function priceRow({ key, at = '22:55', over = -110, book = 'pinnacle', provider = 'sgo', opening = false }: StoredPrice) {
  return {
    providerKey: provider, providerEventId: 'evt', providerMarketKey: 'points', providerParticipantId: 'p1', sportKey: 'NBA',
    line: 20.5, overOdds: over, underOdds: -110, devigMode: 'PAIRED' as const, isOpening: opening, isClosing: false,
    snapshotAt: `2026-12-15T${at}:00.000Z`, idempotencyKey: key, bookmakerKey: book,
  };
}

/** Asks both repositories, with the rows stored in both orders, and expects one answer. */
async function closingKey(prices: StoredPrice[], bookmakerKey?: string | null): Promise<string | null> {
  const criteria = { ...CLOSE_CRITERIA, ...(bookmakerKey === undefined ? {} : { bookmakerKey }) };
  const answers = new Set<string | null>();
  for (const order of [prices, [...prices].reverse()]) {
    const memory = new InMemoryProviderOfferRepository();
    for (const price of order) await memory.upsertBatch([priceRow(price)]);
    answers.add((await memory.findClosingLine(criteria))?.idempotency_key ?? null);
    const stored = order.map(priceRow).map((row) => ({
      provider_key: row.providerKey, idempotency_key: row.idempotencyKey, snapshot_at: row.snapshotAt,
      bookmaker_key: row.bookmakerKey, over_odds: row.overOdds, under_odds: row.underOdds,
    }));
    answers.add((await closingFromDatabase(stored, bookmakerKey)).row?.idempotency_key ?? null);
  }
  assert.equal(answers.size, 1, `the answer depended on the repository or the row order: ${[...answers].join(', ')}`);
  return [...answers][0]!;
}

type ClosingRow = { provider_key: string; idempotency_key: string; snapshot_at: string; bookmaker_key: string | null; over_odds: number | null; under_odds: number | null };

/** A stand-in for PostgREST that filters by book, sorts by time only, and serves one range at a time. */
async function closingFromDatabase(rows: ClosingRow[], bookmakerKey?: string | null, error: { message: string } | null = null) {
  const calls: string[] = [];
  const filters: string[] = [];
  let seen = rows;
  const query = {
    select: () => query,
    eq: (column: string, value: string) => {
      filters.push(`${column}=${value}`);
      if (column === 'bookmaker_key') seen = seen.filter((row) => row.bookmaker_key === value);
      return query;
    },
    is: (column: string) => {
      filters.push(`${column} is null`);
      if (column === 'bookmaker_key') seen = seen.filter((row) => row.bookmaker_key === null);
      return query;
    },
    lte: (column: string, value: string) => {
      filters.push(`${column}<=${value}`);
      seen = seen.filter((row) => row.snapshot_at <= value);
      return query;
    },
    order: () => query,
    range: async (from: number, to: number) => {
      calls.push(`${from}-${to}`);
      const sorted = [...seen].sort((a, b) => (a.snapshot_at < b.snapshot_at ? 1 : a.snapshot_at > b.snapshot_at ? -1 : 0));
      return { data: error ? null : sorted.slice(from, to + 1), error };
    },
  };
  const client = { from: (table: string) => { filters.push(table); seen = rows; return query; } };
  const repository = Object.assign(Object.create(DatabaseProviderOfferRepository.prototype), { client }) as DatabaseProviderOfferRepository;
  const row = await repository.findClosingLine({ ...CLOSE_CRITERIA, ...(bookmakerKey === undefined ? {} : { bookmakerKey }) });
  return { row, calls, filters };
}

test('the closing price is the live price, never the opening price sent at the same time', async () => {
  assert.equal(await closingKey([{ key: 'a:open', over: 150, opening: true }, { key: 'z' }], 'pinnacle'), 'z');
  assert.equal(await closingKey([{ key: 'a:open', over: 150, opening: true }, { key: 'z' }]), 'z');
});

test('an opening price that is newer than the last live price is still not the closing price', async () => {
  assert.equal(await closingKey([{ key: 'live', at: '20:00' }, { key: 'x:open', at: '22:55', opening: true }]), 'live');
});

test('there is no closing price when only opening prices exist', async () => {
  assert.equal(await closingKey([{ key: 'x:open', at: '20:00', opening: true }, { key: 'y:open', opening: true }]), null);
});

test('a live price that is also the first one seen can be the closing price', async () => {
  assert.equal(await closingKey([{ key: 'first', opening: true }]), 'first');
});

test('the opening rule is for SGO only: other providers are chosen as before', async () => {
  assert.equal(await closingKey([{ key: 'odds-api:evt:open', provider: 'odds-api', opening: true }]), 'odds-api:evt:open');
});

test('prices at the same time are chosen by the written order', async () => {
  // Each winner's key sorts last, so only the named rule can choose it.
  assert.equal(await closingKey([{ key: 'a', at: '22:50' }, { key: 'z', at: '22:55' }]), 'z', 'the latest time');
  for (const over of [null, 0, 50]) {
    assert.equal(await closingKey([{ key: 'a', over, book: null }, { key: 'z' }]), 'z', 'both sides priced');
  }
  assert.equal(await closingKey([{ key: 'a:close', book: null }, { key: 'z' }]), 'z', 'a live price');
  assert.equal(await closingKey([{ key: 'a' }, { key: 'z', book: null }]), 'z', 'the consensus price');
  assert.equal(await closingKey([{ key: 'b' }, { key: 'a' }, { key: 'c' }]), 'a', 'the key');
  assert.equal(pickClosingOffer([]), null);
});

test('the database lookup reads on until the closing price is certain, and no further', async () => {
  const row = (key: string, minute: number): ClosingRow => ({
    provider_key: 'sgo', idempotency_key: key, snapshot_at: new Date(Date.parse(START) - minute * 60_000).toISOString(),
    bookmaker_key: 'pinnacle', over_odds: -110, under_odds: -110,
  });
  const openings = Array.from({ length: 450 }, (_, index) => row(`${index}:open`, 5 + index));
  const deep = await closingFromDatabase([...openings, row('live', 600), row('older', 700)]);
  assert.equal(deep.row?.idempotency_key, 'live');
  assert.deepEqual(deep.calls, ['0-199', '200-399', '400-599']);

  // 250 prices at one time: the winner by key is on the second page.
  const tie = [...Array.from({ length: 249 }, (_, index) => row(`b${index}`, 5)), row('a', 5), ...Array.from({ length: 300 }, (_, index) => row(`old${index}`, 9))];
  const tied = await closingFromDatabase(tie);
  assert.equal(tied.row?.idempotency_key, 'a');
  assert.deepEqual(tied.calls, ['0-199', '200-399']);

  const quick = await closingFromDatabase([row('now', 5), ...Array.from({ length: 900 }, (_, index) => row(`old${index}`, 9))], 'pinnacle');
  assert.deepEqual(quick.calls, ['0-199']);
  assert.deepEqual(quick.filters, [
    'provider_offer_history', 'provider_event_id=evt', 'provider_market_key=points', `snapshot_at<=${START}`,
    'provider_participant_id=p1', 'bookmaker_key=pinnacle',
  ]);
  assert.ok((await closingFromDatabase([], null)).filters.includes('bookmaker_key is null'));
  await assert.rejects(closingFromDatabase([], undefined, { message: 'timeout' }), /Failed to find closing line: timeout/);
});

test('the closing marker never marks an opening price', async () => {
  const marked = async (prices: StoredPrice[]) => {
    const memory = new InMemoryProviderOfferRepository();
    for (const price of prices) await memory.upsertBatch([priceRow(price)]);
    await memory.markClosingLines([{ providerEventId: 'evt', commenceTime: START }], START, { includeBookmakerKey: true });
    const inMemory = (await memory.listAll()).filter((row) => row.is_closing).map((row) => row.idempotency_key);

    const updates: string[] = [];
    const rows = prices.map(priceRow).map((row) => ({
      snapshot_id: row.idempotencyKey, provider_key: row.providerKey, provider_market_key: 'points', provider_participant_id: 'p1',
      bookmaker_key: row.bookmakerKey, snapshot_at: row.snapshotAt, is_closing: false, identity_key: 'id', idempotency_key: row.idempotencyKey,
    }));
    const client = {
      from: (table: string) => {
        const query: Record<string, unknown> = {};
        const chain = (column?: string, value?: unknown) => {
          if (table === 'provider_offer_history' && updating && /idempotency_key/.test(String(column))) updates.push(...[value].flat().map(String));
          return query;
        };
        let updating = false;
        for (const name of ['select', 'eq', 'in', 'gte', 'lt', 'lte', 'order', 'limit']) query[name] = chain;
        query['update'] = () => { updating = true; return query; };
        query['then'] = (resolve: (value: unknown) => unknown) => resolve({ data: updating ? [] : rows, error: null, count: 1 });
        return query;
      },
    };
    const repository = Object.assign(Object.create(DatabaseProviderOfferRepository.prototype), { client }) as DatabaseProviderOfferRepository;
    await repository.markClosingLines([{ providerEventId: 'evt', commenceTime: START }], START, { includeBookmakerKey: true });
    assert.deepEqual([...new Set(updates)].sort(), [...inMemory].sort(), 'both repositories mark the same rows');
    return inMemory;
  };
  assert.deepEqual(await marked([{ key: 'a:open', opening: true }, { key: 'z' }]), ['z']);
  assert.deepEqual(await marked([{ key: 'z' }, { key: 'a:open', opening: true }]), ['z']);
  assert.deepEqual(await marked([{ key: 'b' }, { key: 'a' }]), ['a']);
  assert.deepEqual(await marked([{ key: 'a:open', opening: true }]), []);
});

// ── WORK-2026121528: history can be thinned without touching the current offers ──

type Call = { table: string; steps: Array<[string, ...unknown[]]> };

/** Records every query. `reply` answers it once it is awaited. */
function recordingRepository(reply: (call: Call) => unknown[] | Record<string, unknown> | null, error: { message: string } | null = null) {
  const calls: Call[] = [];
  // Every row sent to the database counts as new.
  const written = (call: Call) => (call.steps.find(([step]) => step === 'upsert')?.[1] as unknown[] | undefined)?.length ?? null;
  const client = {
    from(table: string) {
      const call: Call = { table, steps: [] };
      calls.push(call);
      const chain: object = new Proxy({}, {
        get(_target, name: string) {
          if (name === 'then') {
            return (resolve: (value: unknown) => void) => resolve(error ? { data: null, error } : { data: reply(call), error: null, count: written(call) });
          }
          return (...args: unknown[]) => { call.steps.push([name, ...args]); return chain; };
        },
      });
      return chain;
    },
  };
  const repository = Object.create(DatabaseProviderOfferRepository.prototype) as DatabaseProviderOfferRepository;
  (repository as unknown as { client: unknown }).client = client;
  const step = (call: Call, name: string) => call.steps.filter(([step]) => step === name).map(([, ...args]) => args);
  return { repository, calls, step };
}

const thinOffer = (market: string, type = ''): ProviderOfferUpsertInput => ({
  providerKey: 'sgo', providerEventId: 'e1', providerMarketKey: market, providerParticipantId: null, sportKey: 'NBA',
  line: 1.5, overOdds: -110, underOdds: -110, devigMode: 'PAIRED', isOpening: false, isClosing: false,
  snapshotAt: '2026-12-15T12:00:00.000Z', idempotencyKey: `sgo:e1:${market}${type}`, bookmakerKey: 'fanduel',
});

test('upsertBatch leaves a row out of history but still updates its current offer', async () => {
  const { repository, calls, step } = recordingRepository(() => []);
  const result = await repository.upsertBatch([thinOffer('a'), thinOffer('b'), thinOffer('c', ':open')], {
    saveToHistory: (offer) => offer.providerMarketKey === 'a',
  });
  assert.deepEqual(result, { insertedCount: 1, updatedCount: 2, totalProcessed: 3, historyCount: 1 });
  const written = (table: string) => calls.filter((call) => call.table === table)
    .flatMap((call) => step(call, 'upsert')).flatMap(([rows]) => rows as Array<Record<string, unknown>>)
    .map((row) => row['provider_market_key']);
  assert.deepEqual(written('provider_offer_history'), ['a']);
  assert.deepEqual(written('provider_offer_current'), ['a', 'b']);
  // The count covers only the rows it sent to history, and no history row is read first. One
  // request looks for current prices newer than this batch.
  assert.deepEqual(calls.map((call) => [call.table, call.steps[0]?.[0]]), [
    ['provider_offer_history', 'upsert'], ['provider_offer_current', 'select'], ['provider_offer_current', 'upsert'],
  ]);
});

test('WORK-2026122845: a row older than the current price is saved to history only', async () => {
  const stored = (market: string, snapshotAt: string) => ({ identity_key: `sgo:e1:${market}::fanduel`, snapshot_at: snapshotAt });
  const { repository, calls, step } = recordingRepository((call) => (step(call, 'select').length === 0 ? [] : [
    // Postgres writes the same moment differently, so times are compared, not text.
    stored('newer', '2026-12-15T12:05:00+00:00'), stored('same', '2026-12-15T12:00:00+00:00'),
  ]));
  const result = await repository.upsertBatch([thinOffer('newer'), thinOffer('same'), thinOffer('first-seen')]);
  assert.equal(result.historyCount, 3);
  const [check, write] = calls.filter((call) => call.table === 'provider_offer_current');
  assert.deepEqual([step(check!, 'eq'), step(check!, 'in'), step(check!, 'gt')], [
    [['provider_key', 'sgo']], [['provider_event_id', ['e1']]], [['snapshot_at', '2026-12-15T12:00:00.000Z']],
  ]);
  assert.deepEqual((step(write!, 'upsert')[0]![0] as Array<Record<string, unknown>>).map((row) => row['provider_market_key']), ['same', 'first-seen']);
});

test('WORK-2026122845: a failed check stops the current prices from being written', async () => {
  const { repository, calls } = recordingRepository(() => null, { message: 'timeout' });
  await assert.rejects(repository.upsertBatch([thinOffer('a')], { saveToHistory: () => false }), /Failed to check for newer current offers: timeout/);
  assert.deepEqual(calls.map((call) => call.steps[0]?.[0]), ['select']);
});

test('upsertBatch reads and writes no history when every row is left out', async () => {
  const { repository, calls } = recordingRepository(() => []);
  assert.equal((await repository.upsertBatch([thinOffer('a')], { saveToHistory: () => false })).historyCount, 0);
  assert.deepEqual(calls.map((call) => call.table), ['provider_offer_current', 'provider_offer_current']);
});

test('listSavedOffers reads past the 1000-row limit, within the window and the events asked for', async () => {
  const row = { provider_event_id: 'e1', provider_market_key: 'm', provider_participant_id: null, bookmaker_key: 'b', line: 1, over_odds: 2, under_odds: 3, idempotency_key: 'k' };
  const { repository, calls, step } = recordingRepository((call) => Array.from({ length: step(call, 'range')[0]![0] === 0 ? 1000 : 3 }, () => row));
  const lines = await repository.listSavedOffers({ providerKey: 'sgo', providerEventIds: ['e1'], snapshotAtOrAfter: '2026-12-15T12:00:00.000Z' });
  assert.equal(lines.length, 1003);
  assert.deepEqual(lines[0], { providerEventId: 'e1', providerMarketKey: 'm', providerParticipantId: null, bookmakerKey: 'b', line: 1, overOdds: 2, underOdds: 3, idempotencyKey: 'k' });
  assert.deepEqual(calls.map((call) => step(call, 'range')[0]), [[0, 999], [1000, 1999]]);
  for (const call of calls) {
    assert.equal(call.table, 'provider_offer_history');
    assert.deepEqual(step(call, 'gte'), [['snapshot_at', '2026-12-15T12:00:00.000Z']]);
    assert.deepEqual(step(call, 'in'), [['provider_event_id', ['e1']]]);
    assert.equal(step(call, 'order').length, 2, 'pages need a fixed order');
  }
});

test('saveSkippedOffers copies every page of current offers in the window, with their own time', async () => {
  const row = (index: number) => ({ identity_key: `i${index}`, updated_at: 'now', id: `id${index}`, snapshot_at: '2026-12-15T12:05:00.000Z', idempotency_key: `k${index}`, over_odds: -105 });
  const { repository, calls, step } = recordingRepository((call) => {
    if (call.table !== 'provider_offer_current') return [];
    return step(call, 'range')[0]![0] === 0 ? Array.from({ length: 500 }, (_, index) => row(index)) : [row(500)];
  });
  const saved = await repository.saveSkippedOffers({ providerKey: 'sgo', providerEventId: 'e1', snapshotAtOrAfter: 'A', snapshotAtOrBefore: 'B' });
  assert.deepEqual(saved, { saved: 501, tooOld: 0 });
  const reads = calls.filter((call) => call.table === 'provider_offer_current');
  assert.equal(reads.length, 2);
  for (const call of reads) {
    assert.deepEqual(step(call, 'eq'), [['provider_key', 'sgo'], ['provider_event_id', 'e1']]);
    assert.deepEqual([step(call, 'gte'), step(call, 'lte')], [[['snapshot_at', 'A']], [['snapshot_at', 'B']]]);
  }
  const writes = calls.filter((call) => call.table === 'provider_offer_history').flatMap((call) => step(call, 'upsert'));
  assert.equal(writes.length, 2);
  assert.deepEqual((writes[1]![0] as unknown[])[0], { id: 'id500', snapshot_at: '2026-12-15T12:05:00.000Z', idempotency_key: 'k500', over_odds: -105 });
  assert.deepEqual(writes[1]![1], { onConflict: 'snapshot_at,idempotency_key', ignoreDuplicates: true });
});

test('saveSkippedOffers leaves out only the days history no longer keeps, and still raises other errors', async () => {
  const row = (key: string, day: string) => ({ identity_key: key, updated_at: 'now', snapshot_at: `2026-12-${day}T23:30:00+00:00`, idempotency_key: key });
  const rows = [row('a', '01'), row('b', '09'), row('c', '01'), row('d', '10')];
  for (const [kept, broken] of [['2026-12-05', false], ['2026-12-05', true], ['2026-12-31', false]] as const) {
    const written: string[] = [];
    const { repository } = recordingRepository((call) => call.table === 'provider_offer_current' ? rows : []);
    const client = (repository as unknown as { client: { from(table: string): unknown } }).client;
    const from = client.from.bind(client);
    client.from = (table) => table !== 'provider_offer_history' ? from(table) : {
      upsert: async (batch: Array<{ snapshot_at: string; idempotency_key: string }>) => {
        if (batch.some((item) => item.snapshot_at < kept)) return { error: { message: 'no partition of relation "provider_offer_history" found for row' } };
        if (broken) return { error: { message: 'down' } };
        written.push(...batch.map((item) => item.idempotency_key));
        return { error: null };
      },
    };
    const copy = repository.saveSkippedOffers({ providerKey: 'sgo', providerEventId: 'e1', snapshotAtOrAfter: 'A', snapshotAtOrBefore: 'B' });
    if (broken) { await assert.rejects(copy, /down/); continue; }
    const all = kept === '2026-12-31';
    assert.deepEqual(await copy, all ? { saved: 0, tooOld: 4 } : { saved: 2, tooOld: 2 });
    assert.deepEqual(written, all ? [] : ['b', 'd']);
  }
});

test('getLatestMergedCycleStatus asks for the newest stored cycle of one league', async () => {
  const { repository, calls, step } = recordingRepository(() => ({ run_id: 'r' }));
  assert.equal((await repository.getLatestMergedCycleStatus('sgo', 'NBA'))?.run_id, 'r');
  assert.deepEqual(step(calls[0]!, 'eq'), [['provider_key', 'sgo'], ['league', 'NBA'], ['stage_status', 'merged']]);
  assert.deepEqual(step(calls[0]!, 'order'), [['cycle_snapshot_at', { ascending: false }]]);
});

test('a database error in any of the history calls is raised, never read as no rows', async () => {
  const { repository } = recordingRepository(() => [], { message: 'down' });
  const window = { providerKey: 'sgo', providerEventId: 'e1', snapshotAtOrAfter: 'A', snapshotAtOrBefore: 'B' };
  await assert.rejects(repository.saveSkippedOffers(window), /down/);
  await assert.rejects(repository.listSavedOffers({ providerKey: 'sgo', providerEventIds: ['e1'], snapshotAtOrAfter: 'A' }), /down/);
  await assert.rejects(repository.getLatestMergedCycleStatus('sgo', 'NBA'), /down/);
});

// WORK-2026121554: recovery's key lists travel in the request URL, which gateways cap at about 8 KB.
function urlRecordingClosingRepository() {
  const urls: string[] = [];
  const recordingFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    // Like the gateway: a URL past 8 KB is refused.
    return url.length > 8192
      ? new Response('URI too long', { status: 414 })
      : new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const client = createPrivilegedClient('http://127.0.0.1:9', 'unit-test-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: recordingFetch },
  });
  // Built without its constructor, so no real connection is ever opened.
  const repo = Object.create(DatabaseClosingPriceRepository.prototype) as DatabaseClosingPriceRepository;
  Object.assign(repo, { client });
  return { repo, urls };
}

/** A realistic 130-character SGO key, unique by its number. */
const longKey = (i: number) =>
  `sgo:${String(i).padStart(4, '0')}Kx9fQ2mZpL7vRt3W:points-LEBRON_JAMES_1_NBA-game-ou-over:LEBRON_JAMES_1_NBA:225.5:2026-12-18T22:51:22.428Z:draftkings`
    .padEnd(130, 'x')
    .slice(0, 130);

/** The values of an `in` filter in a URL. */
function listed(url: string, column: string): string[] {
  const value = new URL(url).searchParams.get(column) ?? '';
  assert.match(value, /^in\.\(.*\)$/);
  return value.slice(4, -1).split(',').map((entry) => entry.replace(/^"|"$/g, ''));
}

test('WORK-2026121554: 1,000 keys of 130 characters go in requests under the URL limit, each key exactly once', async () => {
  const keys = Array.from({ length: 1000 }, (_, i) => longKey(i));
  assert.ok(keys.every((key) => key.length === 130));
  const snapshotAt = '2026-12-18T22:51:22.428Z';
  const { repo, urls } = urlRecordingClosingRepository();

  await repo.readCurrentRows(keys);
  await repo.setHistoryMarks(keys.map((idempotencyKey) => ({ idempotencyKey, snapshotAt, isClosing: true })));
  await repo.setCurrentMarks(keys.map((key) => ({ identityKey: key, idempotencyKey: `${key}:row`, snapshotAt, isClosing: true })));
  const ids = Array.from({ length: 1000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  await repo.findGames(ids);

  const byTable = (table: string) => urls.filter((url) => new URL(url).pathname.endsWith(`/${table}`));
  const checks: Array<[string, string, string[]]> = [
    ['provider_offer_current', 'identity_key', keys],
    ['provider_offer_history', 'idempotency_key', keys],
    ['events', 'id', ids],
  ];
  for (const [table, column, expected] of checks) {
    const requests = byTable(table).filter((url) => new URL(url).searchParams.has(column));
    assert.ok(requests.length > 1, `${table} is split into several requests`);
    const seen: string[] = [];
    for (const url of requests) {
      const values = listed(url, column);
      assert.ok(values.length <= 100, `${table}: at most 100 keys a request`);
      assert.ok(values.reduce((sum, value) => sum + urlListBytes(value), 0) <= URL_LIST_BUDGET, `${table}: the key list keeps to its budget`);
      assert.ok(url.length < 8192, `${table}: a URL of ${url.length} bytes is under the gateway limit`);
      seen.push(...values);
    }
    if (table !== 'provider_offer_current') assert.deepEqual([...seen].sort(), [...expected].sort(), `${table}: every key once`);
  }
  // The current table gets both the read and the marks; each lists every key exactly once.
  const current = byTable('provider_offer_current');
  const reads = current.filter((url) => !new URL(url).searchParams.has('idempotency_key'));
  const marks = current.filter((url) => new URL(url).searchParams.has('idempotency_key'));
  assert.deepEqual(reads.flatMap((url) => listed(url, 'identity_key')).sort(), [...keys].sort(), 'the read covers every key once');
  assert.deepEqual(marks.flatMap((url) => listed(url, 'identity_key')).sort(), [...keys].sort(), 'the marks cover every key once');
  for (const url of marks) {
    const pairs = listed(url, 'identity_key').length;
    assert.equal(listed(url, 'idempotency_key').length, pairs, 'each mark sends its two keys together');
    assert.ok(url.length < 8192);
  }
  assert.ok(urls.every((url) => url.length < 8192), 'no request reaches the gateway limit');
});

test('WORK-2026121554: a single key over the budget goes alone, and its error says so', async () => {
  const huge = 'k'.repeat(9000);
  const chunks = chunkForUrl(['a', huge, 'b'], urlListBytes, 100);
  assert.deepEqual(chunks.map((chunk) => chunk.length), [1, 1, 1]);
  assert.deepEqual(chunks[1], [huge]);
  assert.match(urlChunkNote([huge], urlListBytes), /a single key of \d+ encoded bytes, over the 4000-byte limit/);

  const { repo, urls } = urlRecordingClosingRepository();
  await assert.rejects(repo.readCurrentRows([longKey(1), huge, longKey(2)]), /Failed to read current prices for closing recovery: .*a single key of \d+ encoded bytes/);
  assert.equal(urls.length, 2, 'the request before the long key went through, and the long key went alone');
});
