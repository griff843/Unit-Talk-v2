import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test, { after } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadEnvironment } from '@unit-talk/config';
import {
  createDatabaseClientFromConnection,
  createInMemoryIngestorRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  isApprovedLiveProofTarget,
} from '@unit-talk/db';
import { CircuitBreaker } from './circuit-breaker.js';
import { runIngestorCycles } from './ingestor-runner.js';
import { resolveSgoUsagePolicy, resolveStorageLimits, type SgoUsagePolicyEnv } from './provider-ingestion-policy.js';
import { createDatabaseSgoBudgetStore, createDatabaseSizeReader, parseState, SGO_BUDGET_ROW_KEY } from './sgo-budget-store.js';
import { fetchAndPairSGOProps, fetchSGOAccountUsage, fetchSGOResults } from './sgo-fetcher.js';
import { resolveActiveSgoApiKey } from './sgo-key-manager.js';
import { buildSgoOddsRequestUrl } from './sgo-request-contract.js';
import {
  evaluateSgoAccountUsage,
  openSgoSession,
  SGO_EVENTS_PAGE_OBJECTS,
  SGO_LEASE_TTL_MS,
  SgoBudgetError,
  SgoUsageBudget,
  type SgoBudgetState,
  type SgoBudgetStop,
  type SgoBudgetStore,
} from './sgo-usage-budget.js';

/** Where the live tests find their settings. */
const startFolder = process.cwd();
// Saved replies go under the working folder. A shared one gets slower with every run.
const ownFolder = mkdtempSync(`${tmpdir()}/ingestor-test-`);
process.chdir(ownFolder);
after(() => {
  process.chdir(tmpdir());
  rmSync(ownFolder, { recursive: true, force: true });
});

const T0 = Date.parse('2026-12-15T18:00:00.000Z');
const HOUR = 3_600_000;
const VALID: Required<Omit<SgoUsagePolicyEnv, 'UNIT_TALK_SGO_STOP_CLEAR_ID'>> = {
  UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '300',
  UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR: '1000',
  UNIT_TALK_SGO_MAX_REQUESTS_PER_DAY: '10000',
  UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '10000',
  UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY: '50000',
  UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH: 'unlimited',
  UNIT_TALK_SGO_BUDGET_HEADROOM: '0.5',
  UNIT_TALK_SGO_STOP_FRACTION: '0.6',
};

function policyOf(overrides: SgoUsagePolicyEnv = {}) {
  const { policy, errors } = resolveSgoUsagePolicy({ ...VALID, ...overrides });
  assert.deepEqual(errors, []);
  assert.ok(policy);
  return policy;
}

class MemoryStore implements SgoBudgetStore {
  row: SgoBudgetState | null = null;
  stops: SgoBudgetStop[] = [];
  failWrites = false;
  failReads = false;
  /** Runs after a CAS reads the row and before it returns, to model a lost reply. */
  loseReply = false;

  async load() {
    if (this.failReads) throw new Error('read down');
    return structuredClone(this.row);
  }
  async create(state: SgoBudgetState) {
    if (this.failWrites) throw new Error('write down');
    if (this.row) return false;
    this.row = structuredClone(state);
    return true;
  }
  async compareAndSwap(expected: number, next: SgoBudgetState) {
    if (this.failWrites) throw new Error('write down');
    if (this.row?.revision !== expected) return false;
    this.row = structuredClone(next);
    if (this.loseReply) {
      this.loseReply = false;
      throw new Error('reply lost');
    }
    return true;
  }
  async recordStop(stop: SgoBudgetStop) {
    this.stops.push(stop);
  }
}

function setup(overrides: SgoUsagePolicyEnv = {}, store = new MemoryStore()) {
  const clock = { now: T0 };
  const alerts: string[] = [];
  const make = (owner: string, extra: SgoUsagePolicyEnv = {}) =>
    new SgoUsageBudget({
      policy: policyOf({ ...overrides, ...extra }),
      store,
      owner,
      now: () => clock.now,
      sleep: async (ms) => { clock.now += ms; },
      alert: async (message) => void alerts.push(message),
    });
  return { clock, alerts, store, make, budget: make('a') };
}

const code = (expected: SgoBudgetError['code']) => (error: unknown) =>
  error instanceof SgoBudgetError && error.code === expected;

type Windows = Record<string, Record<string, unknown>>;
/** The rate-limiting page's shape, with counters where a limit is numeric. */
function usageBody(over: Windows = {}) {
  const open = {
    maxRequestsPerInterval: 'unlimited', maxEntitiesPerInterval: 'unlimited',
    currentIntervalRequests: 'n/a', currentIntervalEntities: 'n/a', currentIntervalEndTime: 'n/a',
  };
  const base: Windows = {
    'per-second': open,
    'per-minute': { ...open, maxRequestsPerInterval: 300, currentIntervalRequests: 1 },
    'per-hour': { maxRequestsPerInterval: 10_000, maxEntitiesPerInterval: 10_000, currentIntervalRequests: 0, currentIntervalEntities: 0 },
    'per-day': { maxRequestsPerInterval: 100_000, maxEntitiesPerInterval: 50_000, currentIntervalRequests: 0, currentIntervalEntities: 0 },
    'per-month': open,
  };
  return {
    data: {
      keyID: 'x', isActive: true,
      rateLimits: Object.fromEntries(
        Object.entries(base).map(([window, values]) => [window, { ...values, ...over[window] }]),
      ),
    },
  };
}

interface FakeReply { status?: number; body: unknown; raw?: string; headers?: Record<string, string> }
function fakeFetch(reply: (url: URL, call: number) => FakeReply) {
  const urls: URL[] = [];
  const impl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    urls.push(url);
    const { status = 200, body, raw, headers = {} } = reply(url, urls.length);
    return new Response(raw ?? JSON.stringify(body), { status, headers });
  }) as typeof fetch;
  return { impl, urls };
}
const events = (count: number, from = 0) =>
  Array.from({ length: count }, (_, index) => ({ eventID: `E${from + index}`, leagueID: 'NBA' }));
const request = { apiKey: 'test-key', league: 'NBA', snapshotAt: new Date(T0).toISOString(), sleep: async () => undefined };

// ── Settings ─────────────────────────────────────────────────────────────────

for (const name of Object.keys(VALID) as Array<keyof typeof VALID>) {
  test(`policy refuses ${name} when missing or invalid`, () => {
    // The two shares have defaults, so leaving them out is allowed; the limits have none.
    const hasDefault = name.endsWith('HEADROOM') || name.endsWith('STOP_FRACTION');
    for (const bad of [...(hasDefault ? [] : [undefined, '']), '0', '-5', 'abc', '1e3x', '1,000']) {
      const { policy, errors } = resolveSgoUsagePolicy({ ...VALID, [name]: bad });
      assert.equal(policy, null, `${name}=${bad}`);
      assert.ok(errors.some((error) => error.includes(name)), `${name}=${bad}: ${errors}`);
    }
  });
}

test('policy refuses shares above 0.8, fractional counts, inverted limits and a budget under one page', () => {
  const refused = (over: SgoUsagePolicyEnv) =>
    assert.equal(resolveSgoUsagePolicy({ ...VALID, ...over }).policy, null, JSON.stringify(over));
  refused({ UNIT_TALK_SGO_BUDGET_HEADROOM: '0.81' });
  refused({ UNIT_TALK_SGO_STOP_FRACTION: '1' });
  refused({ UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY: '50000.5' });
  refused({ UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '50001' });
  refused({ UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '1001' });
  refused({ UNIT_TALK_SGO_MAX_REQUESTS_PER_DAY: '999' });
  refused({ UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '3' }); // 1 after headroom
  refused({ UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '198' });
  assert.equal(policyOf({ UNIT_TALK_SGO_BUDGET_HEADROOM: '0.7', UNIT_TALK_SGO_STOP_FRACTION: '0.8' }).enforced.objectsPerHour, 7000);
  assert.equal(policyOf().enforced.objectsPerMonth, null);
});

test('the reserved page size matches the page size the request asks for', () => {
  assert.equal(
    buildSgoOddsRequestUrl(request).searchParams.get('limit'),
    String(SGO_EVENTS_PAGE_OBJECTS),
  );
});

// ── Limits ───────────────────────────────────────────────────────────────────

for (const [name, over] of [
  ['objects per hour', { UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '600' }],
  ['objects per day', { UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '600', UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY: '600' }],
  ['objects per month', { UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '600', UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY: '600', UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH: '600' }],
] as const) {
  test(`${name}: below and exactly at the limit run, the page that would cross it does not`, async () => {
    const { budget, clock } = setup(over); // enforced 300
    // Spread across time so the window under test is the binding one.
    const step = name === 'objects per hour' ? 0 : name === 'objects per day' ? 2 * HOUR : 2 * 24 * HOUR;
    await budget.reserve(100);
    clock.now += step;
    await budget.reserve(100);
    clock.now += step;
    await budget.reserve(100);
    clock.now += step;
    await assert.rejects(budget.reserve(1), (error: unknown) =>
      code('budget_exhausted')(error) && (error as Error).message.includes(name));
  });
}

test('requests per hour: exactly at the limit runs, one more does not, and it frees when the window rolls', async () => {
  const { budget, clock } = setup({ UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: 'unlimited', UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR: '6' });
  for (let index = 0; index < 3; index += 1) await budget.reserve(0);
  await assert.rejects(budget.reserve(0), code('budget_exhausted'));
  clock.now += HOUR - 1;
  await assert.rejects(budget.reserve(0), code('budget_exhausted'));
  clock.now += 5 * 60_000 + 1;
  await budget.reserve(0);
});

test('a rolling total is never below the true figure at any point in the next hour', async () => {
  const { budget, clock } = setup({ UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '200' });
  clock.now = T0 + 299_999; // last millisecond of a bucket
  await budget.reserve(100);
  for (let minute = 0; minute < 60; minute += 1) {
    clock.now = T0 + 299_999 + minute * 60_000;
    await assert.rejects(budget.reserve(1), code('budget_exhausted'), `minute ${minute}`);
  }
});

test('extra requests have room only while less than the share of every limit is used', async () => {
  for (const limits of [
    { UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '20' }, // enforced 10
    { UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: 'unlimited', UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '2000' }, // enforced 1000
  ]) {
    const { budget, clock } = setup(limits);
    assert.equal(budget.hasSpare(0.5), false, 'not before the lease is held');
    for (let index = 0; index < 4; index += 1) await budget.reserve(100);
    assert.equal(budget.hasSpare(0.5), true);
    await budget.reserve(100);
    assert.equal(budget.hasSpare(0.5), false);
    clock.now += 2 * HOUR;
    assert.equal(budget.hasSpare(0.5), true);
    await budget.backOff(null);
    assert.equal(budget.hasSpare(0.5), false, 'nor while SGO asks us to wait');
  }
});

test('requests per minute: a page waits for the minute to free; a usage read is refused', async () => {
  const { budget, clock } = setup({ UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '10' }); // enforced 5
  const sentAt: number[] = [];
  const impl = (async () => {
    sentAt.push(clock.now);
    return new Response(JSON.stringify({ data: events(1) }));
  }) as unknown as typeof fetch;
  for (let index = 0; index < 5; index += 1) await fetchSGOResults({ ...request, fetchImpl: impl, budget });
  assert.equal(clock.now, T0);
  assert.equal((await budget.gate()).action, 'defer');
  await assert.rejects(fetchSGOAccountUsage('k', impl, budget), code('budget_exhausted'));
  for (let index = 0; index < 12; index += 1) await fetchSGOResults({ ...request, fetchImpl: impl, budget });
  assert.equal(sentAt.length, 17);
  for (const at of sentAt) {
    const inMinute = sentAt.filter((other) => other > at - 60_000 && other <= at).length;
    assert.ok(inMinute <= 5, `${inMinute} requests in one minute`);
  }
});

test('a wait for the minute ends when the fetch is aborted, without sending', async () => {
  const store = new MemoryStore();
  const controller = new AbortController();
  const budget = new SgoUsageBudget({
    policy: policyOf({ UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '4' }), store, now: () => T0,
    sleep: async () => controller.abort(new Error('league timed out')),
  });
  await budget.reserve(0);
  await budget.reserve(0);
  const { impl, urls } = fakeFetch(() => ({ body: { data: [] } }));
  await assert.rejects(fetchSGOResults({ ...request, fetchImpl: impl, budget, signal: controller.signal }), /league timed out/);
  assert.equal(urls.length, 0);
});

test('requests per day are limited on their own', async () => {
  const { budget, clock } = setup({ UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: 'unlimited', UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR: '6', UNIT_TALK_SGO_MAX_REQUESTS_PER_DAY: '6' });
  for (let index = 0; index < 3; index += 1) { await budget.reserve(0); clock.now += 2 * HOUR; }
  await assert.rejects(budget.reserve(0), /requests per day/);
});

for (const [name, headers, waitMs] of [
  ['its Retry-After', { 'retry-after': '900' }, 900_000],
  ['60 seconds when Retry-After is missing', {}, 60_000],
  ['60 seconds when Retry-After is shorter', { 'retry-after': '1' }, 60_000],
] as const) {
  test(`a 429 is sent once and blocks every request for ${name}, across a restart`, async () => {
    const { budget, clock, make, store } = setup();
    const { impl, urls } = fakeFetch((_url, call) =>
      call === 1 ? { status: 429, body: {}, headers: { ...headers } } : { body: { data: [] } });
    await assert.rejects(fetchSGOResults({ ...request, fetchImpl: impl, budget }), /429/);
    await assert.rejects(fetchSGOResults({ ...request, fetchImpl: impl, budget }), code('budget_exhausted'));
    await assert.rejects(fetchSGOAccountUsage('k', impl, budget), code('budget_exhausted'));
    assert.equal((await budget.gate()).action, 'defer');
    assert.equal(urls.length, 1);
    clock.now = T0 + waitMs - 1;
    assert.ok(store.row);
    store.row.leaseExpiresAt = 0;
    const restarted = make('b');
    await assert.rejects(restarted.reserve(0), /429/);
    clock.now += 1;
    await restarted.reserve(0);
  });
}

test('a 429 on the usage read also blocks requests, and an unstored back-off still holds', async () => {
  const { budget, store } = setup();
  await budget.acquire();
  const limited = fakeFetch(() => { store.failWrites = true; return { status: 429, body: {} }; });
  await assert.rejects(fetchSGOAccountUsage('k', limited.impl, budget), /429/);
  store.failWrites = false;
  await assert.rejects(budget.reserve(0), /429/);
  assert.equal(limited.urls.length, 1);
});

// ── What is charged ──────────────────────────────────────────────────────────

test('pagination stops before the page that would cross the limit', async () => {
  const { budget } = setup({ UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '400' }); // enforced 200
  const { impl, urls } = fakeFetch((_url, call) => ({
    body: { data: events(100, call * 100), nextCursor: `c${call}` },
  }));
  await assert.rejects(
    fetchAndPairSGOProps({ ...request, fetchImpl: impl, budget }),
    code('budget_exhausted'),
  );
  assert.equal(urls.length, 2);
});

test('retries, results pages, scoped batches, probes and usage reads are all charged', async () => {
  const { budget, store } = setup();
  const requests = () => store.row?.usage.fiveMinute.reduce((sum, bucket) => sum + bucket[1], 0);
  const retry = fakeFetch((_url, call) => call === 1 ? { status: 503, body: {} } : { body: { data: events(3) } });
  await fetchAndPairSGOProps({ ...request, fetchImpl: retry.impl, budget });
  assert.equal(requests(), 2);
  const ok = fakeFetch(() => ({ body: { data: events(2) } }));
  await fetchSGOResults({ ...request, providerEventIds: ['E1', 'E2'], fetchImpl: ok.impl, budget });
  assert.equal(requests(), 3);
  const usage = fakeFetch((_url, call) => call === 1 ? { status: 401, body: {} } : { body: usageBody() });
  await resolveActiveSgoApiKey(
    [{ apiKey: 'one', source: 's1', tag: 't1' }, { apiKey: 'two', source: 's2', tag: 't2' }],
    { fetchImpl: usage.impl, budget },
  );
  assert.equal(requests(), 5);
  await fetchSGOAccountUsage('one', usage.impl, budget);
  assert.equal(requests(), 6);
});

test('objects settle to the real count; an unknown outcome keeps the full page', async () => {
  const { budget, store } = setup();
  const objects = async () => {
    await budget.renew();
    return store.row?.usage.day.reduce((sum, bucket) => sum + bucket[2], 0);
  };
  await fetchSGOResults({ ...request, fetchImpl: fakeFetch(() => ({ body: { data: events(7) } })).impl, budget });
  assert.equal(await objects(), 7);
  const boom = (async () => { throw new Error('socket hang up'); }) as unknown as typeof fetch;
  await assert.rejects(fetchSGOResults({ ...request, fetchImpl: boom, budget }));
  assert.equal(await objects(), 107);
  await assert.rejects(fetchSGOResults({ ...request, fetchImpl: fakeFetch(() => ({ body: null, raw: '<html>' })).impl, budget }));
  assert.equal(await objects(), 307); // two attempts, neither countable
});

test('a live request without a budget is refused before it is sent', async () => {
  const original = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = (async () => { sent += 1; return new Response('{}'); }) as typeof fetch;
  try {
    await assert.rejects(fetchSGOResults(request), code('budget_missing'));
    await assert.rejects(fetchSGOAccountUsage('k'), code('budget_missing'));
    const { active } = await resolveActiveSgoApiKey([{ apiKey: 'k', source: 's', tag: 't' }]);
    assert.equal(active, null);
    assert.equal(sent, 0);
  } finally {
    globalThis.fetch = original;
  }
});

// ── Durability and single instance ───────────────────────────────────────────

test('the count survives a restart and is charged before the request is sent', async () => {
  const { budget, store, make, clock } = setup({ UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '400' });
  let storedWhenSent: number | undefined;
  const impl = (async () => {
    storedWhenSent = store.row?.usage.day[0]?.[2];
    return new Response(JSON.stringify({ data: events(100) }));
  }) as unknown as typeof fetch;
  await fetchSGOResults({ ...request, fetchImpl: impl, budget });
  assert.equal(storedWhenSent, 100);
  clock.now += SGO_LEASE_TTL_MS; // the old process is gone
  const restarted = make('b');
  await restarted.reserve(100);
  await assert.rejects(restarted.reserve(1), code('budget_exhausted'));
});

test('a failed write or read sends nothing', async () => {
  const { budget, store } = setup();
  const { impl, urls } = fakeFetch(() => ({ body: { data: [] } }));
  await budget.reserve(0);
  store.failWrites = true;
  await assert.rejects(fetchSGOResults({ ...request, fetchImpl: impl, budget }), code('ledger_unavailable'));
  store.failReads = true;
  await assert.rejects(fetchSGOResults({ ...request, fetchImpl: impl, budget }), code('ledger_unavailable'));
  assert.equal(urls.length, 0);
  store.failWrites = false;
  store.failReads = false;
  await fetchSGOResults({ ...request, fetchImpl: impl, budget });
  assert.equal(urls.length, 1);
});

test('a write that landed but lost its reply keeps its charge and recovers', async () => {
  const { budget, store } = setup();
  await budget.reserve(0);
  store.loseReply = true;
  await assert.rejects(budget.reserve(100), code('ledger_unavailable'));
  await budget.reserve(100);
  assert.equal(store.row?.usage.day[0]?.[2], 200);
});

test('a second instance is refused while the lease is live', async () => {
  const { budget, make, clock } = setup();
  await budget.reserve(0);
  const second = make('b');
  await assert.rejects(second.reserve(0), code('single_instance_refused'));
  assert.equal((await second.gate()).action, 'not-held');
  clock.now += SGO_LEASE_TTL_MS - 1;
  await assert.rejects(second.reserve(0), code('single_instance_refused'));
});

test('two contenders for an expired lease: exactly one wins, and the old owner cannot spend', async () => {
  const { budget, make, clock } = setup();
  await budget.reserve(0);
  clock.now += SGO_LEASE_TTL_MS + 1;
  const [b, c] = [make('b'), make('c')];
  const won = await Promise.all([b.acquire(), c.acquire()]);
  assert.deepEqual([...won].sort(), [false, true]);
  await assert.rejects(budget.reserve(0), code('single_instance_refused'));
});

test('a first-ever start by two instances creates one row', async () => {
  const { make } = setup();
  const won = await Promise.all([make('a').acquire(), make('b').acquire()]);
  assert.deepEqual([...won].sort(), [false, true]);
});

test('renewal keeps the lease; a settlement during a write is not lost', async () => {
  const { budget, make, clock, store } = setup();
  const first = await budget.reserve(100);
  const pending = budget.reserve(100);
  budget.settle(first, 10);
  await pending;
  for (let minute = 0; minute < 12; minute += 1) {
    clock.now += 60_000;
    await budget.renew();
  }
  assert.equal(await make('b').acquire(), false);
  assert.equal(store.row?.usage.day.reduce((sum, bucket) => sum + bucket[2], 0), 110);
});

test('a malformed stored row is an error, never an empty budget', () => {
  for (const bad of [null, {}, { version: 2 }, { version: 1, revision: 1, owner: 'a', leaseExpiresAt: 1, unreadableUsageCount: 0, stop: null, blockedUntil: 0, usage: { tenSecond: [], fiveMinute: [[1, 2]], hour: [], day: [] } }]) {
    assert.throws(() => parseState(bad), /malformed/);
  }
});

// ── Account usage and stops ──────────────────────────────────────────────────

test('account usage: missing, empty or malformed figures are unreadable, never zero', () => {
  const unreadable = (raw: unknown) =>
    assert.equal(evaluateSgoAccountUsage(raw, policyOf()).status, 'unreadable', JSON.stringify(raw));
  for (const raw of [undefined, null, '', {}, [], { data: {} }, { rateLimits: null }, { rateLimits: {} }, { objectsUsed: 1, objectsLimit: 2 }]) unreadable(raw);
  for (const bad of [undefined, null, '', '12', 'n/a', Number.NaN, -1]) {
    // A numeric limit needs a numeric count, and a limit must be a number or "unlimited".
    unreadable(usageBody({ 'per-day': { currentIntervalEntities: bad } }));
    unreadable(usageBody({ 'per-hour': { currentIntervalRequests: bad } }));
    unreadable(usageBody({ 'per-minute': { currentIntervalRequests: bad } }));
    unreadable(usageBody({ 'per-month': { maxEntitiesPerInterval: bad } }));
  }
});

test('account usage: both documented spellings are read, wrapped in data or not', () => {
  const status = (raw: unknown) => evaluateSgoAccountUsage(raw, policyOf()).status;
  assert.equal(status(usageBody()), 'ok');
  assert.equal(status(usageBody().data), 'ok');
  // The endpoint page's shape: hyphenated fields, and no counter where unlimited.
  const hyphenated = (dayObjects: number) => ({
    success: true,
    data: {
      tier: 'pro',
      rateLimits: {
        'per-second': { 'max-requests': 'unlimited', 'max-entities': 'unlimited' },
        'per-minute': { 'max-requests': 300, 'current-requests': 5, 'max-entities': 'unlimited' },
        'per-hour': { 'max-requests': 50_000, 'current-requests': 41, 'max-entities': 250_000, 'current-entities': 536 },
        'per-day': { 'max-requests': 500_000, 'current-requests': 41, 'max-entities': 3_000_000, 'current-entities': dayObjects },
        'per-month': { 'max-requests': 'unlimited', 'max-entities': 'unlimited' },
      },
    },
  });
  assert.equal(status(hyphenated(536)), 'ok');
  assert.equal(status(hyphenated(1_800_000)), 'usage_fraction');
});

test('account usage: unlimited is neither empty nor zero, and our own limit still applies', async () => {
  const all = Object.fromEntries(['per-minute', 'per-hour', 'per-day', 'per-month'].map((window) => [window, {
    maxRequestsPerInterval: 'unlimited', maxEntitiesPerInterval: 'unlimited',
    currentIntervalRequests: 'n/a', currentIntervalEntities: 'n/a',
  }]));
  const { budget } = setup({ UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '200' });
  await budget.acquire();
  assert.equal((await budget.recordAccountUsage(usageBody(all))).action, 'run');
  await budget.reserve(100);
  await assert.rejects(budget.reserve(1), code('budget_exhausted'));
});

test('account usage: the stop fraction and a lower account limit are judged per window', () => {
  const status = (over: Windows) => evaluateSgoAccountUsage(usageBody(over), policyOf()).status;
  assert.equal(status({ 'per-day': { currentIntervalEntities: 29_999 } }), 'ok');
  assert.equal(status({ 'per-day': { currentIntervalEntities: 30_000 } }), 'usage_fraction');
  assert.equal(status({ 'per-hour': { currentIntervalRequests: 6_000 } }), 'usage_fraction');
  assert.equal(status({ 'per-hour': { maxEntitiesPerInterval: 9_999 } }), 'limit_mismatch');
  assert.equal(status({ 'per-month': { maxEntitiesPerInterval: 1_000_000, currentIntervalEntities: 0 } }), 'limit_mismatch');
  assert.equal(status({ 'per-minute': { maxRequestsPerInterval: 299 } }), 'limit_mismatch');
  // A busy minute is paced, not a stop that waits for an operator.
  assert.equal(status({ 'per-minute': { currentIntervalRequests: 299 } }), 'ok');
});

test('one unreadable check pauses, a good one resets it, two in a row are a recorded stop', async () => {
  const { budget, store, alerts } = setup();
  await budget.acquire();
  assert.equal((await budget.recordAccountUsage(null)).action, 'pause');
  assert.equal((await budget.recordAccountUsage(usageBody())).action, 'run');
  assert.equal((await budget.recordAccountUsage({})).action, 'pause');
  assert.equal((await budget.recordAccountUsage({})).action, 'stopped');
  assert.equal(store.row?.stop?.reason, 'usage_unreadable');
  assert.equal(store.stops.length, 1);
  assert.equal(alerts.length, 1);
  await budget.gate();
  assert.equal(alerts.length, 1);
});

test('an unreadable check before a restart still counts after it', async () => {
  const { budget, make, clock } = setup();
  await budget.acquire();
  await budget.recordAccountUsage(null);
  clock.now += SGO_LEASE_TTL_MS + 1;
  const restarted = make('b');
  await restarted.acquire();
  assert.equal((await restarted.recordAccountUsage(null)).action, 'stopped');
});

test('a stop survives a restart with no probe, and only its own id clears it', async () => {
  const { budget, store, make, clock } = setup();
  await budget.acquire();
  await budget.recordAccountUsage(usageBody({ 'per-day': { currentIntervalEntities: 40_000 } }));
  const id = store.row?.stop?.id;
  assert.ok(id);
  await assert.rejects(budget.reserve(0), code('budget_stopped'));
  for (const [owner, clear] of [['b', undefined], ['c', 'some-other-id']] as const) {
    clock.now += SGO_LEASE_TTL_MS + 1;
    let probes = 0;
    const session = await openSgoSession({
      budget: make(owner, { UNIT_TALK_SGO_STOP_CLEAR_ID: clear }),
      resolveKey: async () => { probes += 1; return { active: 'key' }; },
      waitMs: 1,
      resident: true,
    });
    assert.equal(session.status, 'stopped');
    assert.equal(probes, 0);
  }
  clock.now += SGO_LEASE_TTL_MS + 1;
  const cleared = make('d', { UNIT_TALK_SGO_STOP_CLEAR_ID: id });
  assert.equal((await cleared.gate()).action, 'run');
  await cleared.recordAccountUsage(usageBody({ 'per-day': { currentIntervalEntities: 40_000 } }));
  assert.notEqual(store.row?.stop?.id, id);
  clock.now += SGO_LEASE_TTL_MS + 1;
  assert.equal((await make('e', { UNIT_TALK_SGO_STOP_CLEAR_ID: id }).gate()).action, 'stopped');
});

test('a stop that cannot be stored still halts this process and is stored later', async () => {
  const { budget, store } = setup();
  await budget.acquire();
  store.failWrites = true;
  assert.equal((await budget.recordAccountUsage(usageBody({ 'per-hour': { currentIntervalEntities: 9_000 } }))).action, 'stopped');
  await assert.rejects(budget.reserve(0), code('budget_stopped'));
  store.failWrites = false;
  assert.equal((await budget.gate()).action, 'stopped');
  assert.equal(store.row?.stop?.reason, 'usage_fraction');
});

// ── Sessions and cycles ──────────────────────────────────────────────────────

test('a finite run refuses when another instance holds the lease; a resident one waits for it', async () => {
  const { budget, make, clock } = setup();
  await budget.acquire();
  let probes = 0;
  const open = (owner: string, resident: boolean) => openSgoSession({
    budget: make(owner),
    resolveKey: async () => { probes += 1; return { active: 'key' }; },
    waitMs: 60_000,
    resident,
    sleep: async (ms) => { assert.equal(probes, 0); clock.now += ms; },
  });
  assert.equal((await open('b', false)).status, 'refused');
  assert.equal(probes, 0);
  assert.equal((await open('c', true)).status, 'ready');
  assert.equal(probes, 1);
});

test('startup with no working key is an unreadable account, and stops after two tries', async () => {
  const { budget } = setup();
  let probes = 0;
  const session = await openSgoSession({
    budget,
    resolveKey: async () => { probes += 1; return { active: null }; },
    waitMs: 1,
    resident: true,
    sleep: async () => undefined,
  });
  assert.equal(session.status, 'stopped');
  assert.equal(probes, 2);
});

async function runCycles(input: {
  budget: SgoUsageBudget; impl: typeof fetch; cycles: number; leagues?: string[];
  onSleep?: () => void; beats?: string[];
}) {
  return runIngestorCycles({
    repositories: createInMemoryIngestorRepositoryBundle(),
    leagues: input.leagues ?? ['NBA'],
    apiKey: 'test-key',
    maxCycles: input.cycles,
    fetchImpl: input.impl,
    sgoBudget: input.budget,
    sleep: async () => input.onSleep?.(),
    recordHeartbeat: ({ phase }) => void input.beats?.push(phase),
    logger: { warn: () => undefined, info: () => undefined },
  });
}
const isUsage = (url: URL) => url.pathname.endsWith('/account/usage');

test('each cycle reads account usage before any events request; unreadable means none is sent', async () => {
  const { budget } = setup();
  const good = fakeFetch((url) => ({ body: isUsage(url) ? usageBody() : { data: [] } }));
  await runCycles({ budget, impl: good.impl, cycles: 1 });
  assert.ok(good.urls.length > 1);
  assert.ok(isUsage(good.urls[0]!));
  const bad = fakeFetch(() => ({ body: {} }));
  const beats: string[] = [];
  const summaries = await runCycles({ budget, impl: bad.impl, cycles: 5, beats });
  assert.equal(summaries.length, 0);
  assert.equal(bad.urls.length, 2); // two reads, then stopped: no request of any kind
  assert.ok(bad.urls.every(isUsage));
  assert.equal(beats.filter((phase) => phase === 'cycle-start').length, 5);
});

test('cycles defer at the hourly share and resume when the window rolls', async () => {
  const { budget, clock } = setup({ UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '2000' }); // enforced 1000
  for (let index = 0; index < 8; index += 1) await budget.reserve(100);
  const { impl, urls } = fakeFetch((url) => ({ body: isUsage(url) ? usageBody() : { data: [] } }));
  const beats: string[] = [];
  let sleeps = 0;
  await runCycles({
    budget, impl, cycles: 2, beats,
    onSleep: () => { sleeps += 1; assert.equal(urls.length, 0); clock.now += HOUR + 5 * 60_000; },
  });
  assert.equal(sleeps, 1);
  assert.ok(beats.includes('sgo-budget-defer'));
  assert.ok(urls.length > 1);
});

test('budget refusals and 429s never quarantine SGO: ingestion resumes by itself', async () => {
  for (const throttled of [false, true]) {
    const { budget, clock } = setup(throttled ? {} : { UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR: '1000', UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '200' });
    let recovered = false;
    const good = fakeFetch((url) => ({ body: isUsage(url) ? usageBody() : { data: [] } }));
    const impl = (async (input: string) => {
      const url = new URL(input);
      if (!recovered && !isUsage(url)) {
        return throttled
          ? new Response('{}', { status: 429 })
          // A full page every time, so each cycle runs into our own object limit.
          : new Response(JSON.stringify({ data: events(100), nextCursor: 'more' }));
      }
      return good.impl(url);
    }) as unknown as typeof fetch;
    // One run, so the breakers and the quarantine live across every cycle.
    let sleeps = 0;
    await runCycles({
      budget, impl, cycles: 8,
      onSleep: () => {
        clock.now += 70 * 60_000;
        sleeps += 1;
        recovered = sleeps >= 6;
      },
    });
    assert.ok(good.urls.some((url) => !isUsage(url)));
  }
});

test('a 429 on the usage read waits and never becomes a stop, in a cycle or at startup', async () => {
  const limited = () => ({ status: 429, body: {} });
  const { budget, store, clock } = setup();
  const cycles = fakeFetch(limited);
  await runCycles({ budget, impl: cycles.impl, cycles: 5, onSleep: () => { clock.now += 300_000; } });
  assert.equal(cycles.urls.length, 5); // one read a cycle, no events request
  assert.ok(cycles.urls.every(isUsage));
  assert.equal(store.row?.stop, null);
  assert.equal(store.row?.unreadableUsageCount, 0);

  const startup = setup();
  const probe = fakeFetch((_url, call) => call <= 4 ? limited() : { body: usageBody() });
  const session = await openSgoSession({
    budget: startup.budget,
    resolveKey: () => resolveActiveSgoApiKey([{ apiKey: 'k', source: 's', tag: 't' }], { fetchImpl: probe.impl, budget: startup.budget }),
    waitMs: 60_000,
    resident: true,
    sleep: async (ms) => { startup.clock.now += ms; },
  });
  assert.equal(session.status, 'ready');
  assert.equal(startup.store.row?.stop, null);
});

test('budget refusals and 429s leave a shared breaker closed', async () => {
  const breaker = new CircuitBreaker(async () => undefined, undefined, { failClosed: true });
  for (const reason of ['budget_exhausted', 'provider_throttled', 'ledger_unavailable'] as const) {
    for (let index = 0; index < 5; index += 1) {
      await assert.rejects(breaker.call(async () => { throw new SgoBudgetError(reason, 'x'); }), code(reason));
    }
  }
  assert.equal(breaker.snapshot().consecutiveFailures, 0);
  assert.equal(breaker.state, 'closed');
});

test('a refusal ends the cycle for every league, and nothing is sent while waiting', async () => {
  for (const status of [401, 403]) {
    for (const leagues of [['NBA'], ['NBA', 'NFL', 'MLB', 'NHL']]) {
      const { budget, store } = setup();
      const { impl, urls } = fakeFetch((url) => isUsage(url) ? { body: usageBody() } : { status, body: {} });
      await runCycles({ budget, impl, cycles: 50, leagues }); // the clock never moves
      assert.equal(urls.filter((url) => !isUsage(url)).length, 1);
      assert.equal(urls.length, 2); // one usage read, one events request
      assert.equal(store.row?.usage.day.reduce((sum, bucket) => sum + bucket[1], 0), 2);
      assert.equal(store.row?.stop, null);
    }
  }
});

test('leagues are processed one at a time', async () => {
  const { budget } = setup();
  const order: string[] = [];
  let open = 0;
  const impl = (async (input: string) => {
    const url = new URL(input);
    open += 1;
    assert.equal(open, 1, 'two SGO requests were in flight at once');
    await new Promise((done) => setTimeout(done, 1));
    open -= 1;
    if (!isUsage(url)) order.push(url.searchParams.get('leagueID') ?? '');
    return new Response(JSON.stringify(isUsage(url) ? usageBody() : { data: [] }));
  }) as unknown as typeof fetch;
  await runCycles({ budget, impl, cycles: 1, leagues: ['NBA', 'NFL'] });
  assert.deepEqual([...new Set(order)], ['NBA', 'NFL']);
  assert.deepEqual(order, [...order].sort());
});

test('our own budget faults never count as an unreadable SGO answer, in a cycle or at startup', async () => {
  for (const fault of ['write fails', 'write hangs'] as const) {
    const { budget, store, clock } = setup();
    assert.equal(await budget.acquire(), true);
    const original = store.compareAndSwap.bind(store);
    const { impl, urls } = fakeFetch(() => ({ body: usageBody() }));
    // Two faults in a row, each on the write that charges the usage read.
    let faults = 2;
    store.compareAndSwap = async (expected, next) => {
      const charging = total(next) > total(store.row);
      if (charging && faults > 0) {
        faults -= 1;
        if (fault === 'write fails') throw new Error('write down');
        await new Promise((done) => setTimeout(done, 60));
      }
      return original(expected, next);
    };
    const phases: string[] = [];
    await runIngestorCycles({
      repositories: createInMemoryIngestorRepositoryBundle(),
      leagues: [],
      apiKey: 'k',
      maxCycles: 3,
      sgoBudget: budget,
      sgoUsageTimeoutMs: 20,
      fetchImpl: impl,
      sleep: async (ms) => { clock.now += ms; },
      recordHeartbeat: ({ phase }) => { if (phase.startsWith('sgo-budget')) phases.push(phase); },
    });
    assert.deepEqual(phases, ['sgo-budget-pause', 'sgo-budget-pause'], fault);
    assert.equal(budget.stopped, null, fault);
    assert.equal(store.stops.length, 0, fault);
    assert.ok(urls.length >= 1, 'the third cycle asked SGO');
  }

  const { budget, store, clock } = setup();
  assert.equal(await budget.acquire(), true);
  const { impl, urls } = fakeFetch(() => ({ body: usageBody() }));
  const original = store.compareAndSwap.bind(store);
  let faults = 3;
  store.compareAndSwap = async (expected, next) => {
    if (total(next) > total(store.row) && faults > 0) {
      faults -= 1;
      throw new Error('write down');
    }
    return original(expected, next);
  };
  const waits: string[] = [];
  const session = await openSgoSession({
    budget,
    resident: true,
    waitMs: 60_000,
    sleep: async (ms) => { clock.now += ms; },
    onWait: (reason) => waits.push(reason),
    resolveKey: () =>
      resolveActiveSgoApiKey([{ apiKey: 'k', source: 's', tag: 't' }], { fetchImpl: impl, budget }),
  });
  assert.equal(session.status, 'ready');
  assert.equal(waits.length, 3);
  assert.ok(waits.every((reason) => /not sent.*ledger_unavailable/.test(reason)), waits.join('\n'));
  assert.equal(urls.length, 1);
  assert.equal(store.stops.length, 0);

  function total(state: SgoBudgetState | null) {
    return (state?.usage.day ?? []).reduce((sum, bucket) => sum + bucket[1], 0);
  }
});

test('an alert that never returns does not hold the budget lock', { timeout: 5_000 }, async () => {
  const store = new MemoryStore();
  let alerts = 0;
  const budget = new SgoUsageBudget({
    policy: policyOf(),
    store,
    now: () => T0,
    alert: () => { alerts += 1; return new Promise<void>(() => {}); },
  });
  await budget.acquire();
  await budget.recordAccountUsage(null);
  assert.equal((await budget.recordAccountUsage(null)).action, 'stopped');
  assert.equal((await budget.gate()).action, 'stopped');
  assert.equal(alerts, 1);
});

test('a store fault while retaking a lost lease is our refusal and never opens the SGO breaker', async () => {
  for (const method of ['load', 'create', 'compareAndSwap'] as const) {
    const { make, store, clock } = setup();
    if (method === 'compareAndSwap') {
      await make('old').acquire();
      clock.now += SGO_LEASE_TTL_MS + 1;
    }
    store[method] = async () => { throw new Error('db down'); };
    const budget = make('new');
    await assert.rejects(budget.reserve(1), code('ledger_unavailable'), method);
    const breaker = new CircuitBreaker(() => budget.reserve(1), { at: 0, objects: 0 }, { failClosed: true });
    for (let call = 0; call < 4; call += 1) await breaker.call().catch(() => undefined);
    assert.equal(breaker.state, 'closed', method);
  }
});

test('a usage read that times out was sent: it is an outage that waits, never a strike', async () => {
  const { budget, store } = setup();
  const { impl, urls } = fakeFetch(() => ({ body: usageBody() }));
  const beats: string[] = [];
  await runIngestorCycles({
    repositories: createInMemoryIngestorRepositoryBundle(),
    leagues: [],
    apiKey: 'k',
    maxCycles: 2,
    sgoBudget: budget,
    sgoUsageTimeoutMs: 20,
    fetchImpl: (async (input) => {
      await impl(input);
      return new Promise<Response>(() => {});
    }) as typeof fetch,
    sleep: async () => undefined,
    recordHeartbeat: ({ phase }) => { if (phase.startsWith('sgo-budget')) beats.push(phase); },
  });
  assert.equal(urls.length, 1);
  assert.deepEqual(beats, ['sgo-budget-defer', 'sgo-budget-defer']);
  assert.equal(budget.stopped, null);
  assert.equal(store.row?.outageCount, 1);
  assert.equal(store.row?.unreadableUsageCount, 0);
});

test('startup with as many bad keys as the minute allows reaches a recorded stop, at any poll interval', async () => {
  // 4 a minute at headroom 0.5 enforces 2. One request was spent half a minute ago, so
  // the two places free up 30 s apart and the first key could take each of them.
  const { budget, clock, store } = setup({ UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '4' });
  await budget.reserve(0);
  clock.now += 30_000;
  const { impl, urls } = fakeFetch(() => ({ status: 401, body: {} }));
  let waits = 0;
  const session = await openSgoSession({
    budget,
    resident: true,
    waitMs: 5_000,
    sleep: async (ms) => {
      clock.now += ms;
      waits += 1;
      assert.ok(waits < 1_300, 'startup waits forever'); // 105 minutes in 5 s steps is 1,260
    },
    resolveKey: () =>
      resolveActiveSgoApiKey(
        ['one', 'two'].map((apiKey) => ({ apiKey, source: apiKey, tag: apiKey })),
        { fetchImpl: impl, budget },
      ),
  });
  assert.equal(session.status, 'stopped');
  assert.equal(store.row?.stop?.reason, 'provider_refused');
  assert.equal(urls.length, 7); // one key fits the first time, then both keys three times
});

test('headroom must be below the stop fraction; the defaults are 0.7 and 0.8', () => {
  const shares = (headroom?: string, stop?: string) =>
    resolveSgoUsagePolicy({
      ...VALID,
      UNIT_TALK_SGO_BUDGET_HEADROOM: headroom,
      UNIT_TALK_SGO_STOP_FRACTION: stop,
    });
  for (const [headroom, stop, shown] of [
    ['0.6', '0.6', ['0.6', '0.6']],
    ['0.8', '0.8', ['0.8', '0.8']],
    ['0.7', '0.5', ['0.7', '0.5']],
    // One value set, compared with the other's default.
    ['0.8', undefined, ['0.8', '0.8']],
    [undefined, '0.6', ['0.7', '0.6']],
  ] as const) {
    const { policy, errors } = shares(headroom, stop);
    assert.equal(policy, null);
    assert.deepEqual(errors, [
      `UNIT_TALK_SGO_BUDGET_HEADROOM (${shown[0]}) must be below UNIT_TALK_SGO_STOP_FRACTION (${shown[1]})`,
    ]);
  }
  for (const blank of [undefined, '', ' ']) {
    const { policy } = shares(blank, blank);
    assert.equal(policy?.enforced.objectsPerHour, Math.floor(policy!.account.objectsPerHour * 0.7));
    assert.equal(policy?.stopFraction, 0.8);
  }
  assert.equal(shares('0.5', '0.6').policy?.stopFraction, 0.6);
  // A value that is present but invalid never falls back to the default.
  for (const bad of ['0', '-1', '0.81', 'abc', '70%']) {
    assert.equal(shares(bad, undefined).policy, null, bad);
    assert.equal(shares('0.1', bad).policy, null, bad);
  }
});

// ── Access refusals (WORK-2026121518) ────────────────────────────────────────

const MINUTE = 60_000;
/** Runs one cycle a minute and records when each request was sent. */
async function runMinutes(input: {
  env?: ReturnType<typeof setup>; minutes: number; reply: (url: URL, minute: number) => FakeReply;
  leagues?: string[];
}) {
  const env = input.env ?? setup();
  const start = env.clock.now;
  const sent: Array<{ minute: number; usage: boolean }> = [];
  const { impl } = fakeFetch((url) => {
    const minute = (env.clock.now - start) / MINUTE;
    sent.push({ minute, usage: isUsage(url) });
    return input.reply(url, minute);
  });
  const warnings: string[] = [];
  await runIngestorCycles({
    repositories: createInMemoryIngestorRepositoryBundle(),
    leagues: input.leagues ?? ['NBA', 'NFL', 'MLB', 'NHL'],
    apiKey: 'test-key', maxCycles: input.minutes, fetchImpl: impl, sgoBudget: env.budget,
    now: () => env.clock.now, circuitBreaker: { now: () => env.clock.now },
    sleep: async (ms) => { if (ms === 300_000) env.clock.now += MINUTE; },
    logger: { warn: (line: string) => void warnings.push(line), info: () => undefined },
  });
  return { ...env, sent, warnings };
}
const refuseEvents = (url: URL): FakeReply =>
  isUsage(url) ? { body: usageBody() } : { status: 403, body: {} };
const healthy = (url: URL): FakeReply => ({ body: isUsage(url) ? usageBody() : { data: [] } });

test('refused events: retries after 15, 30 and 60 minutes, two requests each, then a recorded stop', async () => {
  const { sent, store, alerts, warnings } = await runMinutes({ minutes: 200, reply: refuseEvents });
  assert.deepEqual(sent.map(({ minute }) => minute), [0, 0, 15, 15, 45, 45, 105, 105]);
  assert.deepEqual(sent.map(({ usage }) => usage), [true, false, true, false, true, false, true, false]);
  assert.equal(store.row?.usage.day.reduce((sum, bucket) => sum + bucket[1], 0), 8);
  assert.equal(store.row?.stop?.reason, 'provider_refused');
  assert.equal(store.stops.length, 1);
  assert.equal(alerts.length, 1);
  assert.ok(warnings.some((line) => /SKIPPED sgo-budget=defer: SGO refused access \(401 or 403\): no request before/.test(line)));
  assert.ok(!warnings.some((line) => /SGO returned 429/.test(line)));
});

test('a refused usage read follows the same waits, one request each, and never counts as unreadable', async () => {
  const { sent, store } = await runMinutes({ minutes: 200, reply: () => ({ status: 401, body: {} }) });
  assert.deepEqual(sent.map(({ minute }) => minute), [0, 15, 45, 105]);
  assert.equal(store.row?.stop?.reason, 'provider_refused');
  assert.equal(store.row?.unreadableUsageCount, 0);
  assert.equal(store.stops.length, 1);
});

test('a refused usage read that ends the waits is one stop, even after an unreadable one', async () => {
  const { budget, store, clock } = setup();
  await budget.acquire();
  for (let index = 0; index < 3; index += 1) {
    await budget.refused('403');
    clock.now += 60 * MINUTE;
  }
  assert.equal((await budget.recordAccountUsage({})).action, 'pause');
  await budget.refused('403');
  assert.equal((await budget.recordAccountUsage(null)).action, 'stopped');
  assert.equal(store.stops.length, 1);
  assert.equal(store.row?.stop?.reason, 'provider_refused');
});

test('a cycle with a working page and no refusal resets the waits', async () => {
  // Refused at 0 and 15, works at 45, refused again from 46.
  const { sent, store } = await runMinutes({
    minutes: 62, leagues: ['NBA'],
    reply: (url, minute) => minute === 45 ? healthy(url) : refuseEvents(url),
  });
  assert.deepEqual([...new Set(sent.map(({ minute }) => minute))], [0, 15, 45, 46, 61]);
  assert.equal(store.row?.refusalCount, 2);
  assert.equal(store.row?.stop, null);
});

const isResults = (url: URL) => url.searchParams.has('finalized');
const isProps = (url: URL) => url.searchParams.get('oddID')?.includes('PLAYER_ID') ?? false;
/** Game lines work and list one game that starts soon, so player props are requested too. */
const slate = (url: URL, start: string): FakeReply => ({ body: isUsage(url) ? usageBody() : { data: isResults(url) ? [] : [{
  eventID: 'e1', leagueID: url.searchParams.get('leagueID'), sportID: 'BASKETBALL', players: {}, odds: {},
  teams: { home: { teamID: 'H', names: { long: 'Home' } }, away: { teamID: 'A', names: { long: 'Away' } } },
  status: { startsAt: start, started: false, completed: false, cancelled: false, ended: false, live: false, delayed: false },
}] } });
const soon = () => new Date(Date.now() + 3 * HOUR).toISOString();

for (const [name, refuse, label] of [
  ['player props', isProps, /player props for NBA refused: 403/],
  ['results', isResults, /results for NBA refused: 403/],
] as const) {
  test(`only ${name} refused: working game lines do not reset the waits; one stop, one alert that says what and what stopped`, async () => {
    const { sent, store, alerts } = await runMinutes({
      minutes: 200, leagues: ['NBA'],
      reply: (url) => refuse(url) ? { status: 403, body: {} } : slate(url, soon()),
    });
    assert.deepEqual([...new Set(sent.map(({ minute }) => minute))], [0, 15, 45, 105]);
    assert.ok(sent.length >= 12, 'game lines worked in every attempt');
    assert.equal(store.row?.stop?.reason, 'provider_refused');
    assert.equal(store.stops.length, 1);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0] ?? '', label);
    assert.match(alerts[0] ?? '', /All SGO odds and results collection has stopped/);
    assert.doesNotMatch(alerts[0] ?? '', /test-key|apiKey/);
  });
}

test('a league that works does not wipe the refusal of another in the same cycle, in either order', async () => {
  for (const leagues of [['NBA', 'NFL'], ['NFL', 'NBA']]) {
    const { store, alerts } = await runMinutes({
      minutes: 110, leagues,
      reply: (url) => url.searchParams.get('leagueID') === 'NFL' ? { status: 403, body: {} } : slate(url, soon()),
    });
    assert.equal(store.row?.stop?.reason, 'provider_refused');
    assert.match(alerts[0] ?? '', /game lines for NFL refused: 403/);
  }
});

test('a cycle that sends SGO nothing neither resets nor raises the count', async () => {
  const { budget, store, clock } = setup({ UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR: '6', UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: '6' });
  const { impl, urls } = fakeFetch(refuseEvents);
  await runCycles({ budget, impl, cycles: 1 });
  assert.equal(store.row?.refusalCount, 1);
  const sent = urls.length;
  await runCycles({ budget, impl, cycles: 3 }); // waiting
  clock.now += 16 * MINUTE;
  while ((await budget.gate()).action === 'run') await budget.reserve(0);
  await runCycles({ budget, impl, cycles: 3 }); // the wait is over, but the hour is used up
  assert.equal(urls.length, sent);
  assert.equal(store.row?.refusalCount, 1);
});

test('the count survives a restart during a cycle whose page worked', async () => {
  const { budget, make, store, clock } = setup();
  await budget.acquire();
  await budget.refused('403');
  clock.now += 15 * MINUTE;
  budget.startCycle();
  budget.accessConfirmed(); // killed here, before the cycle ended
  const restarted = make('b');
  await restarted.acquire();
  await restarted.endCycle();
  assert.equal(store.row?.refusalCount, 1);
  await restarted.refused('403');
  assert.equal(store.row?.refusalCount, 2);
});

test('a league still running past its deadline leaves the count alone', async () => {
  const { budget, store, clock } = setup();
  await budget.acquire();
  await budget.refused('403');
  clock.now += 15 * MINUTE;
  const release: Array<() => void> = [];
  const impl = (async (input: string) => {
    const url = new URL(input);
    if (url.searchParams.get('leagueID') === 'NFL') await new Promise<void>((done) => void release.push(done));
    return new Response(JSON.stringify(slate(url, soon()).body));
  }) as unknown as typeof fetch;
  await runIngestorCycles({
    repositories: createInMemoryIngestorRepositoryBundle(), leagues: ['NBA', 'NFL'], apiKey: 'k', maxCycles: 1,
    sgoBudget: budget, leagueTimeoutMs: 300, fetchImpl: impl, sleep: async () => undefined,
    logger: { warn: () => undefined, info: () => undefined },
  });
  assert.equal(store.row?.refusalCount, 1);
  release.forEach((done) => done());
});

test('a good usage read alone does not reset the waits', async () => {
  const { budget, store } = setup();
  await budget.acquire();
  await budget.refused('403');
  await budget.recordAccountUsage(usageBody());
  assert.equal(store.row?.refusalCount, 1);
});

test('a wait and its count survive a restart', async () => {
  const { budget, make, clock, store } = setup();
  await budget.acquire();
  await budget.refused('403');
  clock.now = T0 + 15 * MINUTE - 1;
  const restarted = make('b');
  await assert.rejects(restarted.reserve(0), /SGO refused access/);
  assert.equal((await restarted.gate()).action, 'defer');
  clock.now += 1;
  await restarted.reserve(0);
  await restarted.refused('403');
  assert.equal(store.row?.refusalCount, 2);
  assert.equal(store.row?.blockedUntil, T0 + 45 * MINUTE);
});

test('a refusal that could not be stored still holds, and the next write stores it', async () => {
  const { budget, store } = setup();
  await budget.acquire();
  store.failWrites = true;
  await budget.refused('403');
  store.failWrites = false;
  await assert.rejects(budget.reserve(0), /SGO refused access/);
  assert.equal(store.row?.refusalCount, undefined);
  await budget.renew();
  assert.equal(store.row?.refusalCount, 1);
  assert.equal(store.row?.blockedUntil, T0 + 15 * MINUTE);
});

test('a shorter 429 wait never shortens a refusal wait, even when neither could be stored', async () => {
  const { budget, store, clock } = setup();
  await budget.acquire();
  store.failWrites = true;
  await budget.refused('403');
  await budget.backOff(null);
  store.failWrites = false;
  clock.now += 2 * MINUTE;
  await assert.rejects(budget.reserve(0), /SGO refused access/);
});

test('refusals from requests already in flight count once', async () => {
  const { budget, store } = setup();
  await budget.acquire();
  await Promise.all([budget.refused('403'), budget.refused('403'), budget.refused('403')]);
  budget.accessConfirmed(); // a page sent before the refusal, arriving late
  await budget.endCycle();
  assert.equal(store.row?.refusalCount, 1);
  budget.startCycle(); // the next cycle only waits, and a late page arrives then
  budget.accessConfirmed();
  await budget.endCycle();
  assert.equal(store.row?.refusalCount, 1);
});

test('when our own budget refuses the retry, nothing is sent and the count does not change', async () => {
  const { budget, clock, store } = setup({ UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: 'unlimited', UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR: '6' });
  const { impl, urls } = fakeFetch(refuseEvents);
  for (let index = 0; index < 2; index += 1) await budget.reserve(0);
  await assert.rejects(fetchSGOResults({ ...request, fetchImpl: impl, budget }), code('provider_refused'));
  clock.now += 15 * MINUTE;
  await assert.rejects(fetchSGOResults({ ...request, fetchImpl: impl, budget }), code('budget_exhausted'));
  assert.equal(urls.length, 1);
  assert.equal(store.row?.refusalCount, 1);
});

test('neither a 429 wait nor a refusal wait shortens the other', async () => {
  for (const [retryAfter, expected, message] of [
    [HOUR, HOUR, /SGO returned 429/],
    [MINUTE, 15 * MINUTE, /SGO refused access/],
  ] as const) {
    for (const refusalFirst of [true, false]) {
      const { budget, store } = setup();
      await budget.acquire();
      if (refusalFirst) await budget.refused('403');
      await budget.backOff(retryAfter);
      if (!refusalFirst) await budget.refused('403');
      assert.equal(store.row?.blockedUntil, T0 + expected);
      await assert.rejects(budget.reserve(0), message);
    }
  }
});

test('no recovery runs while any stop is recorded, and only its id clears it, count and wait included', async () => {
  const { budget, store, clock, make } = setup();
  await budget.acquire();
  for (let index = 0; index < 4; index += 1) {
    await budget.refused('403');
    clock.now += 60 * MINUTE;
  }
  const stop = store.row?.stop;
  assert.equal(stop?.reason, 'provider_refused');
  clock.now += 24 * HOUR;
  assert.equal((await make('b', { UNIT_TALK_SGO_STOP_CLEAR_ID: 'other' }).gate()).action, 'stopped');
  clock.now += SGO_LEASE_TTL_MS + 1;
  store.row!.blockedUntil = clock.now + HOUR;
  const cleared = make('c', { UNIT_TALK_SGO_STOP_CLEAR_ID: stop?.id });
  assert.equal((await cleared.gate()).action, 'run');
  assert.equal(store.row?.refusalCount, 0);
  await cleared.refused('403');
  assert.equal(store.row?.stop, null, 'the first refusal after a clear waits again');

  // A stop of another kind: the wait is over, and still nothing is sent.
  const other = setup();
  await other.budget.acquire();
  await other.budget.refused('403');
  await other.budget.checkStorage();
  other.store.row!.stop = { id: 'x', reason: 'usage_fraction', at: '', detail: '' };
  other.clock.now += HOUR;
  const { impl, urls } = fakeFetch(healthy);
  await runCycles({ budget: other.make('b'), impl, cycles: 5 });
  assert.equal(urls.length, 0);
  assert.equal(other.store.row?.stop?.id, 'x');
});

test('a refused key at startup follows the waits; a working second key is used at once', async () => {
  const open = (env: ReturnType<typeof setup>, keys: string[], impl: typeof fetch, waits: number[]) => openSgoSession({
    budget: env.budget, resident: true, waitMs: MINUTE,
    sleep: async (ms) => {
      env.clock.now += ms;
      assert.ok(waits.push(ms) < 1_000, 'startup waits forever');
    },
    resolveKey: () => resolveActiveSgoApiKey(
      keys.map((apiKey) => ({ apiKey, source: apiKey, tag: apiKey })), { fetchImpl: impl, budget: env.budget }),
  });
  const single = setup();
  const sentAt: number[] = [];
  const refused = fakeFetch(() => { sentAt.push((single.clock.now - T0) / MINUTE); return { status: 403, body: {} }; });
  assert.equal((await open(single, ['one'], refused.impl, [])).status, 'stopped');
  assert.deepEqual(sentAt, [0, 15, 45, 105]);
  assert.equal(single.store.row?.stop?.reason, 'provider_refused');

  const pair = setup();
  const second = fakeFetch((_url, call) => call === 1 ? { status: 403, body: {} } : { body: usageBody() });
  const waits: number[] = [];
  assert.equal((await open(pair, ['one', 'two'], second.impl, waits)).status, 'ready');
  assert.deepEqual(waits, []);
  assert.equal(pair.store.row?.refusalCount, undefined);
});

// ── Outage of the usage read (WORK-2026121518) ───────────────────────────────

const broken = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
const cutOff = (async () => new Response(new ReadableStream({
  start(controller) { controller.enqueue(new TextEncoder().encode('{"da')); },
  pull(controller) { controller.error(new TypeError('terminated')); },
}))) as unknown as typeof fetch;

test('usage outage: one read after 15, 30, 60 and every 60 minutes, no odds request, no stop, one alert, one all-clear', async () => {
  const { sent, store, alerts, warnings } = await runMinutes({
    minutes: 290,
    reply: (url, minute) => minute < 285 ? { status: 503, body: {} } : healthy(url),
  });
  const down = sent.filter(({ minute }) => minute < 285);
  assert.deepEqual(down.map(({ minute }) => minute), [0, 15, 45, 105, 165, 225]);
  assert.ok(down.every(({ usage }) => usage));
  assert.equal(store.row?.usage.day.reduce((sum, bucket) => sum + bucket[1], 0), sent.length); // all charged
  assert.ok(sent.some(({ minute, usage }) => minute === 285 && !usage), 'resumes by itself');
  assert.equal(store.row?.stop, null);
  assert.equal(store.row?.outageCount, 0);
  assert.equal(alerts.length, 2);
  assert.match(alerts[0] ?? '', /sgo_outage: .*503.*failure 4 in a row/);
  assert.match(alerts[1] ?? '', /sgo_outage_over: .*after 6 failed reads/);
  assert.ok(warnings.some((line) => /SKIPPED sgo-budget=defer: SGO account usage failed/.test(line)));
  assert.ok(!warnings.some((line) => /SGO returned 429|SGO refused access/.test(line)));
});

test('the outage alert is sent when the first 60-minute wait ends, not before, and a short outage sends none', async () => {
  const until = (minutes: number) => runMinutes({ minutes, reply: () => ({ status: 500, body: {} }) });
  assert.equal((await until(105)).alerts.length, 0);
  assert.equal((await until(106)).alerts.length, 1);
  const short = await runMinutes({ minutes: 60, reply: (url, minute) => minute < 45 ? { status: 500, body: {} } : healthy(url) });
  assert.equal(short.store.row?.outageCount, 0);
  assert.deepEqual(short.alerts, []);
});

test('5xx, network faults and a cut-off answer are outages; other bad answers keep the two-strike stop', async () => {
  const answer = (status: number, raw: string) => (async () => new Response(raw, { status })) as unknown as typeof fetch;
  for (const [impl, outage] of [
    [answer(500, ''), true], [answer(502, '<html>'), true], [answer(504, ''), true], [broken, true], [cutOff, true],
    [answer(200, ''), false], [answer(200, '<html>'), false], [answer(200, '{}'), false], [answer(400, '{}'), false], [answer(404, '{}'), false],
  ] as const) {
    const { budget, store } = setup();
    let sent = 0;
    const counted = (async (input: string) => { sent += 1; return impl(input); }) as unknown as typeof fetch;
    await runCycles({ budget, impl: counted, cycles: 4 });
    assert.equal(store.row?.stop?.reason ?? null, outage ? null : 'usage_unreadable');
    assert.equal(sent, outage ? 1 : 2);
    assert.equal(store.row?.outageCount ?? 0, outage ? 1 : 0);
  }
});

test('usage outage at startup: every key waits 15, 30, 60, 60 minutes, then starts; a finite run refuses', async () => {
  const env = setup();
  const sentAt: number[] = [];
  const { impl } = fakeFetch(() => {
    const minute = (env.clock.now - T0) / MINUTE;
    sentAt.push(minute);
    return minute < 165 ? { status: 503, body: {} } : { body: usageBody() };
  });
  const open = (resident: boolean) => openSgoSession({
    budget: env.budget, resident, waitMs: MINUTE,
    sleep: async (ms) => { env.clock.now += ms; assert.ok(env.clock.now < T0 + 6 * HOUR, 'startup waits forever'); },
    resolveKey: () => resolveActiveSgoApiKey([{ apiKey: 'k', source: 's', tag: 't' }], { fetchImpl: impl, budget: env.budget }),
  });
  assert.equal((await open(false)).status, 'refused');
  assert.equal((await open(true)).status, 'ready');
  assert.deepEqual(sentAt, [0, 15, 45, 105, 165]);
  assert.equal(env.store.row?.stop, null);
  assert.equal(env.alerts.length, 1);
  // The all-clear comes with the first judged reading, in the first cycle.
  await env.budget.recordAccountUsage(usageBody());
  assert.equal(env.alerts.length, 2);
});

test('startup with one key refused and one unanswered is an outage, not a refusal', async () => {
  for (const order of [[403, 503], [503, 403]]) {
    const { budget, store } = setup();
    const { impl } = fakeFetch((_url, call) => ({ status: order[call - 1] ?? 200, body: {} }));
    await budget.acquire();
    await resolveActiveSgoApiKey(['one', 'two'].map((apiKey) => ({ apiKey, source: apiKey, tag: apiKey })), { fetchImpl: impl, budget });
    assert.equal(store.row?.outageCount, 1);
    assert.equal(store.row?.refusalCount, undefined);
  }
});

test('a mix of refusals and outages: neither count resets or escalates the other', async () => {
  // One retry per wait: refused, outage, refused, outage, refused, outage, refused.
  const replies = [403, 503, 403, 503, 403, 503, 403];
  let next = 0;
  const env = setup();
  const history: Array<[number, number, number]> = [];
  const { sent, store, alerts } = await runMinutes({
    env, minutes: 240, leagues: ['NBA'],
    reply: () => {
      history.push([(env.clock.now - T0) / MINUTE, env.store.row?.refusalCount ?? 0, env.store.row?.outageCount ?? 0]);
      return { status: replies[next++] ?? 200, body: {} };
    },
  });
  // Waits: refusal 15, outage 15, refusal 30, outage 30, refusal 60, outage 60.
  assert.deepEqual(history, [[0, 0, 0], [15, 1, 0], [30, 1, 1], [60, 2, 1], [90, 2, 2], [150, 3, 2], [210, 3, 3]]);
  assert.equal(sent.length, 7);
  assert.equal(store.row?.stop?.reason, 'provider_refused'); // the fourth refusal
  assert.equal(store.row?.outageCount, 3);
  assert.equal(alerts.length, 1);
});

test('a good usage read ends the outage but not the refusals; a clean cycle ends the refusals', async () => {
  const { budget, store, clock } = setup();
  await budget.acquire();
  await budget.refused('403');
  clock.now += 15 * MINUTE;
  await budget.usageOutage('503');
  clock.now += 15 * MINUTE;
  await budget.recordAccountUsage(usageBody());
  assert.deepEqual([store.row?.refusalCount, store.row?.outageCount], [1, 0]);
  await budget.usageOutage('503');
  clock.now += 15 * MINUTE;
  budget.startCycle();
  budget.accessConfirmed();
  assert.equal(store.row?.refusalCount, 1);
  await budget.endCycle();
  assert.deepEqual([store.row?.refusalCount, store.row?.outageCount], [0, 1]);
});

test('an outage between two malformed readings does not count as one, and does not forgive one', async () => {
  const { budget, store, clock } = setup();
  await budget.acquire();
  assert.equal((await budget.recordAccountUsage({})).action, 'pause');
  await budget.usageOutage('503');
  assert.equal((await budget.recordAccountUsage(undefined)).action, 'defer');
  assert.equal(store.row?.unreadableUsageCount, 1);
  clock.now += 15 * MINUTE;
  assert.equal((await budget.recordAccountUsage({})).action, 'stopped');
});

test('an outage wait survives a restart in the middle of it, and the alert is not repeated', async () => {
  const { make, clock, store, alerts } = setup();
  const waits = [15, 30, 60, 60, 60];
  let budget = make('p0');
  await budget.acquire();
  for (const [index, wait] of waits.entries()) {
    await budget.usageOutage('timed out');
    const end = clock.now + wait * MINUTE;
    assert.equal(store.row?.blockedUntil, end);
    clock.now += (wait * MINUTE) / 2;
    budget = make(`p${index + 1}`);
    await assert.rejects(budget.reserve(0), /SGO account usage failed/);
    clock.now = end - 1;
    await assert.rejects(budget.reserve(0), /SGO account usage failed/);
    clock.now = end;
    await budget.reserve(0);
  }
  assert.equal(store.row?.outageCount, 5);
  assert.equal(alerts.length, 1);
  await budget.recordAccountUsage(usageBody());
  assert.equal(alerts.length, 2);
});

test('an outage that could not be stored still holds, and the next write stores it', async () => {
  const { budget, store } = setup();
  await budget.acquire();
  store.failWrites = true;
  await budget.usageOutage('503');
  store.failWrites = false;
  await assert.rejects(budget.reserve(0), /SGO account usage failed/);
  await budget.renew();
  assert.equal(store.row?.outageCount, 1);
  assert.equal(store.row?.blockedUntil, T0 + 15 * MINUTE);
});

test('a refusal or 429 whose own write was slow is not also an outage', async () => {
  for (const status of [403, 429]) {
    const { budget, store } = setup();
    await budget.acquire();
    const original = store.compareAndSwap.bind(store);
    const { impl, urls } = fakeFetch(() => {
      // From here on, storing the block takes longer than the read's time limit.
      store.compareAndSwap = async (expected, next) => {
        await new Promise((done) => setTimeout(done, 60));
        return original(expected, next);
      };
      return { status, body: {} };
    });
    await runIngestorCycles({
      repositories: createInMemoryIngestorRepositoryBundle(), leagues: [], apiKey: 'k', maxCycles: 1,
      sgoBudget: budget, sgoUsageTimeoutMs: 20, fetchImpl: impl, sleep: async () => undefined,
    });
    assert.equal(urls.length, 1);
    assert.equal(store.row?.outageCount, undefined, String(status));
    assert.equal(store.row?.refusalCount ?? 0, status === 403 ? 1 : 0);
  }
});

test('an outage never replaces or outlives a recorded stop', async () => {
  const { budget, store, clock, alerts } = setup();
  await budget.acquire();
  await budget.recordAccountUsage(usageBody({ 'per-day': { currentIntervalEntities: 40_000 } }));
  const id = store.row?.stop?.id;
  for (let index = 0; index < 5; index += 1) {
    await budget.usageOutage('503');
    clock.now += HOUR;
  }
  assert.equal(store.row?.stop?.id, id);
  assert.equal(store.row?.outageCount, undefined);
  assert.equal(alerts.length, 1);
  assert.equal((await budget.gate()).action, 'stopped');
});

// ── Other provider failures (WORK-2026121518) ────────────────────────────────

test('failing events requests: blocked after three, then one attempt after 15, 30, 60 and 60 minutes, never a stop', async () => {
  const { sent, store } = await runMinutes({
    minutes: 190, reply: (url) => isUsage(url) ? { body: usageBody() } : { status: 400, body: {} },
  });
  assert.deepEqual(sent.filter(({ usage }) => !usage).map(({ minute }) => minute), [0, 0, 0, 15, 45, 105, 165]);
  assert.equal(store.row?.stop, null);
});

test('a provider that works again is released, and a later block starts at the first wait', async () => {
  const { sent } = await runMinutes({
    minutes: 70, leagues: ['NBA', 'NFL', 'MLB'],
    reply: (url, minute) => isUsage(url) || (minute >= 45 && minute < 50) ? healthy(url) : { status: 400, body: {} },
  });
  const attempts = sent.filter(({ usage }) => !usage).map(({ minute }) => minute);
  assert.deepEqual(attempts.filter((minute) => minute < 45), [0, 0, 0, 15]);
  for (let minute = 45; minute < 50; minute += 1) assert.ok(attempts.includes(minute), `minute ${minute}`);
  assert.deepEqual(attempts.filter((minute) => minute >= 50), [50, 50, 50, 65]);
});

test('while recovering, a failed results request is enough to wait again', async () => {
  const { sent } = await runMinutes({
    minutes: 110,
    reply: (url, minute) => isUsage(url) || (minute >= 15 && !url.searchParams.has('finalized'))
      ? healthy(url) : { status: 400, body: {} },
  });
  // Odds work again at minute 15, results do not: one odds and one results request per attempt.
  assert.deepEqual(sent.filter(({ usage }) => !usage).map(({ minute }) => minute), [0, 0, 0, 15, 15, 45, 45, 105, 105]);
});

// ── Storage stop (WORK-2026121518) ───────────────────────────────────────────

const GB = 1_000_000_000;
function storageSetup(store = new MemoryStore()) {
  const clock = { now: T0 };
  const size = { read: async (): Promise<unknown> => 10 * GB };
  const alerts: string[] = [];
  const make = (owner: string, over: { clear?: string | undefined; growth?: number } = {}) => new SgoUsageBudget({
    policy: policyOf({ UNIT_TALK_SGO_STOP_CLEAR_ID: over.clear }), store, owner, now: () => clock.now,
    alert: async (message) => void alerts.push(message),
    storage: {
      limits: { totalBytes: 45 * GB, dailyGrowthBytes: over.growth ?? 4 * GB },
      readBytes: () => size.read(), timeoutMs: 20,
    },
  });
  const check = async (budget: SgoUsageBudget, bytes: number) => {
    size.read = async () => bytes;
    return (await budget.checkStorage()).action;
  };
  return { clock, size, store, alerts, make, check, budget: make('a') };
}

test('storage total: just under and at the limit run, one byte over is a recorded stop', async () => {
  const { budget, check, store, alerts } = storageSetup();
  await budget.acquire();
  assert.equal(await check(budget, 45 * GB - 1), 'run');
  assert.equal(await check(budget, 45 * GB), 'run');
  assert.equal(await check(budget, 45 * GB + 1), 'stopped');
  assert.equal(store.row?.stop?.reason, 'storage_total');
  assert.equal(alerts.length, 1);
  await assert.rejects(budget.reserve(0), code('budget_stopped'));
});

test('storage growth: at the limit runs, one byte over is a recorded stop, from the first reading on', async () => {
  const { budget, check, store } = storageSetup();
  await budget.acquire();
  assert.equal(await check(budget, 10 * GB), 'run');
  assert.equal(await check(budget, 14 * GB - 1), 'run');
  assert.equal(await check(budget, 14 * GB), 'run');
  assert.equal(await check(budget, 14 * GB + 1), 'stopped');
  assert.equal(store.row?.stop?.reason, 'storage_growth');
});

test('storage growth counts from the lowest reading of 24 hours, across a shrink and a restart', async () => {
  const { budget, check, clock, make } = storageSetup();
  await budget.acquire();
  await check(budget, 10 * GB);
  clock.now += HOUR;
  assert.equal(await check(budget, 8 * GB), 'run'); // shrank
  assert.equal(await check(budget, 9 * GB), 'run'); // the hour keeps its lowest
  clock.now += 22 * HOUR;
  const restarted = make('b');
  await restarted.acquire();
  assert.equal(await check(restarted, 12 * GB), 'run');
  assert.equal(await check(restarted, 12 * GB + 1), 'stopped');
});

test('storage readings: one an hour, kept for the full 24 hours and no more than 25', async () => {
  const { budget, check, clock, store } = storageSetup();
  clock.now = T0 + HOUR - 1; // last millisecond of an hour
  await budget.acquire();
  await check(budget, 10 * GB);
  clock.now += 24 * HOUR - 1;
  assert.equal(await check(budget, 14 * GB + 1), 'stopped');
  const slow = storageSetup();
  await slow.budget.acquire();
  for (let step = 0; step < 120; step += 1) {
    assert.equal(await slow.check(slow.budget, 10 * GB + step * 40_000_000), 'run', `step ${step}`);
    slow.clock.now += HOUR / 4;
  }
  assert.equal(slow.store.row?.storage?.readings.length, 25);
  for (let hour = 0; hour < 60; hour += 1) {
    // 3.9 GB a day for days never trips a 4 GB a day limit.
    assert.equal(await slow.check(slow.budget, 14.8 * GB + hour * 150_000_000), 'run', `hour ${hour}`);
    slow.clock.now += HOUR;
  }
  assert.equal(slow.store.row?.storage?.readings.length, 25);
  assert.ok(store.row);
});

test('an unreadable size skips one cycle, a good one resets it, two in a row are a recorded stop', { timeout: 10_000 }, async () => {
  const bad: Array<() => Promise<unknown>> = [
    async () => { throw new Error('Could not find the function public.ingest_database_bytes'); },
    async () => null, async () => '10000000000', async () => 0, async () => -1, async () => 1.5, async () => [],
    async () => Number.MAX_SAFE_INTEGER + 1,
    () => new Promise(() => {}), // never answers
  ];
  for (const read of bad) {
    const { budget, size, check, store, make, clock } = storageSetup();
    await budget.acquire();
    assert.equal(await check(budget, 10 * GB), 'run');
    size.read = read;
    assert.equal((await budget.checkStorage()).action, 'pause');
    assert.equal(await check(budget, 10 * GB), 'run');
    size.read = read;
    assert.equal((await budget.checkStorage()).action, 'pause');
    clock.now += SGO_LEASE_TTL_MS + 1;
    const restarted = make('b');
    await restarted.acquire();
    assert.equal((await restarted.checkStorage()).action, 'stopped');
    assert.equal(store.row?.stop?.reason, 'storage_unreadable');
  }
});

test('an unreadable size does not raise the lowest reading of its hour', async () => {
  const { budget, size, check, store } = storageSetup();
  await budget.acquire();
  await check(budget, 10 * GB);
  size.read = async () => null;
  await budget.checkStorage();
  assert.equal(await check(budget, 13 * GB), 'run');
  assert.deepEqual(store.row?.storage?.readings.map((reading) => reading[1]), [10 * GB]);
  assert.equal(await check(budget, 14 * GB + 1), 'stopped');
});

test('a cycle with an unreadable size sends SGO nothing, and the next good one runs', async () => {
  const { budget, size } = storageSetup();
  const { impl, urls } = fakeFetch(healthy);
  let reads = 0;
  size.read = async () => {
    reads += 1;
    if (reads === 2) assert.equal(urls.length, 0);
    return reads === 1 ? null : 10 * GB;
  };
  await runCycles({ budget, impl, cycles: 1 });
  assert.deepEqual([reads, urls.length], [1, 0]);
  await runCycles({ budget, impl, cycles: 1 });
  assert.ok(urls.length > 1);
});

test('a cleared storage stop trips again while the size is still over, and a raised daily limit lets it run', async () => {
  const { budget, check, store, clock, make } = storageSetup();
  await budget.acquire();
  await check(budget, 10 * GB);
  await check(budget, 15 * GB);
  const first = store.row?.stop?.id;
  clock.now += SGO_LEASE_TTL_MS + 1;
  const again = make('b', { clear: first });
  assert.equal((await again.gate()).action, 'run');
  assert.equal(await check(again, 15 * GB), 'stopped');
  const second = store.row?.stop?.id;
  assert.notEqual(second, first);
  clock.now += SGO_LEASE_TTL_MS + 1;
  const raised = make('c', { clear: second, growth: 6 * GB });
  assert.equal((await raised.gate()).action, 'run');
  assert.equal(await check(raised, 15 * GB), 'run');
});

test('the size is checked before every cycle, before any SGO request', async () => {
  const { budget, size, store, clock } = storageSetup();
  const { impl, urls } = fakeFetch(healthy);
  let reads = 0;
  size.read = async () => { reads += 1; assert.equal(urls.length > 0, reads > 1); return reads < 3 ? 10 * GB : 46 * GB; };
  await runCycles({ budget, impl, cycles: 3, onSleep: () => { clock.now += MINUTE; } });
  const afterThree = urls.length;
  assert.equal(reads, 3);
  assert.equal(store.row?.stop?.reason, 'storage_total');
  const usageReads = urls.filter(isUsage).length;
  assert.equal(usageReads, 2, 'the third cycle asked SGO nothing');
  await runCycles({ budget, impl, cycles: 5 });
  assert.equal(urls.length, afterThree);
  assert.equal(reads, 3, 'a stopped ingestor does not keep reading');
});

test('storage limits: defaults, lowering, the daily ceiling, and refusals', () => {
  const resolve = (total?: string, daily?: string) => resolveStorageLimits({
    UNIT_TALK_INGESTOR_MAX_DATABASE_BYTES: total, UNIT_TALK_INGESTOR_MAX_DAILY_GROWTH_BYTES: daily,
  });
  for (const blank of [undefined, '', ' ']) {
    assert.deepEqual(resolve(blank, blank).limits, { totalBytes: 45 * GB, dailyGrowthBytes: 4 * GB });
  }
  assert.deepEqual(resolve('30000000000', '6000000000').limits, { totalBytes: 30 * GB, dailyGrowthBytes: 6 * GB });
  for (const bad of ['45000000001', '0', '-1', '1e9', 'unlimited', '4.5']) {
    assert.equal(resolve(bad).limits, null, bad);
    assert.match(resolve(bad).errors[0] ?? '', /UNIT_TALK_INGESTOR_MAX_DATABASE_BYTES/);
  }
  for (const bad of ['6000000001', '0', 'unlimited']) {
    assert.equal(resolve(undefined, bad).limits, null, bad);
    assert.match(resolve(undefined, bad).errors[0] ?? '', /UNIT_TALK_INGESTOR_MAX_DAILY_GROWTH_BYTES/);
  }
});

test('a stored row from before these fields loads; a malformed new field is an error', () => {
  const old = {
    version: 1, revision: 1, owner: 'a', leaseExpiresAt: 1, unreadableUsageCount: 0, stop: null, blockedUntil: 0,
    usage: { tenSecond: [], fiveMinute: [], hour: [], day: [] },
  };
  assert.equal(parseState(old).refusalCount, undefined);
  const full = { ...old, blockedBy: 'outage', refusalCount: 2, outageCount: 3, storage: { readings: [[T0, 10 * GB]], unreadableCount: 1 } };
  assert.deepEqual(parseState(full), full);
  for (const bad of [
    { outageCount: -1 }, { outageCount: null }, { refusalCount: -1 }, { refusalCount: '1' }, { refusalCount: null }, { blockedBy: 'x' }, { blockedBy: null },
    { storage: null }, { storage: {} }, { storage: { readings: [[1]], unreadableCount: 0 } },
    { storage: { readings: [[1, 'x']], unreadableCount: 0 } }, { storage: { readings: [], unreadableCount: -1 } },
  ]) {
    assert.throws(() => parseState({ ...old, ...bad }), /malformed/, JSON.stringify(bad));
  }
});

test('the size reader calls the function by name and passes its answer or its error on', async () => {
  const calls: string[] = [];
  let reply: [number, unknown] = [200, 12 * GB];
  const server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    res.writeHead(reply[0], { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply[1]));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const read = createDatabaseSizeReader({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, key: 'fake', role: 'service_role',
    });
    assert.equal(await read(), 12 * GB);
    reply = [404, { code: 'PGRST202', message: 'Could not find the function public.ingest_database_bytes' }];
    await assert.rejects(read(), /Could not find the function/);
    assert.deepEqual(calls, Array(2).fill('POST /rest/v1/rpc/ingest_database_bytes'));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('the size reader cancels a read that passes its deadline', { timeout: 20_000 }, async () => {
  let cancelled!: () => void;
  const closed = new Promise<void>((resolve) => { cancelled = resolve; });
  // Takes the request and never answers it.
  const server = createServer((_req, res) => { res.on('close', cancelled); });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  let giveUp: NodeJS.Timeout | undefined;
  try {
    const read = createDatabaseSizeReader({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, key: 'fake', role: 'service_role',
    }, 150);
    const late = new Promise<never>((_resolve, reject) => {
      giveUp = setTimeout(() => reject(new Error('the request was never cancelled')), 3_000);
    });
    await assert.rejects(Promise.race([read(), late]), /abort|timeout/i);
    await Promise.race([closed, late]);
  } finally {
    clearTimeout(giveUp);
    server.closeAllConnections();
    server.close();
  }
});

test('a stuck league is still reported while the budget check skips every cycle (WORK-2026121527)', async () => {
  const { clock, store, budget } = setup();
  const alerts: string[] = [];
  const phases: string[] = [];
  let oddsRequests = 0;
  await runIngestorCycles({
    repositories: createInMemoryIngestorRepositoryBundle(), leagues: ['MLB'], apiKey: 'k',
    fetchImpl: (async (url: string | URL | Request) => {
      if (String(url).includes('leagueID=MLB')) {
        oddsRequests += 1;
        return new Promise<Response>(() => {});
      }
      return new Response(JSON.stringify(usageBody()), { status: 200 });
    }) as typeof fetch,
    sgoBudget: budget, maxCycles: 6, skipResults: true, leagueTimeoutMs: 50, leagueStuckAlertMs: HOUR,
    now: () => clock.now,
    sleep: async () => {
      // The database stops answering once the league is stuck, so every later check refuses.
      store.failReads = true;
      store.failWrites = true;
      clock.now += HOUR / 2;
    },
    onStalenessAlert: async (message) => void alerts.push(message),
    recordHeartbeat: ({ phase }) => { if (phase.startsWith('sgo-budget')) phases.push(phase); },
  });
  assert.equal(oddsRequests, 1);
  assert.deepEqual(phases, Array(5).fill('sgo-budget-not-held'), 'every later cycle was skipped');
  // Held 30, 60, 90, 120 and 150 minutes: alerts at 60 and 120.
  assert.equal(alerts.filter((alert) => alert.includes('league=MLB STUCK')).length, 2, alerts.join(' | '));
});

/**
 * The budget's row behind HTTP, as the real store reaches it. `stall(call)` decides what a
 * call that never answers did first: nothing, or the write.
 */
async function stallingDatabase() {
  type Call = 'load' | 'create' | 'swap' | 'stop';
  const db = {
    row: null as SgoBudgetState | null,
    stops: 0,
    cancelled: [] as Call[],
    stall: (_call: Call): 'unwritten' | 'written' | null => null,
  };
  const server = createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => {
      const body = text ? (JSON.parse(text) as { details: SgoBudgetState; idempotency_key?: string }) : null;
      const call: Call = req.method === 'GET' ? 'load'
        : req.method === 'PATCH' ? 'swap'
        : body?.idempotency_key === SGO_BUDGET_ROW_KEY ? 'create' : 'stop';
      const stalled = db.stall(call);
      if (stalled) {
        res.on('close', () => db.cancelled.push(call));
        if (stalled === 'unwritten') return;
      }
      let answer: unknown = [];
      if (call === 'load') answer = db.row ? [{ details: db.row }] : [];
      if (call === 'create' && body) db.row = body.details;
      if (call === 'stop') db.stops += 1;
      if (call === 'swap' && body) {
        const wanted = new URL(req.url ?? '', 'http://x').searchParams.get('details->>revision');
        if (wanted === `eq.${db.row?.revision}`) {
          db.row = body.details;
          answer = [{ id: 'row' }];
        }
      }
      if (stalled) return;
      res.writeHead(req.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' });
      res.end(req.method === 'POST' ? '' : JSON.stringify(answer));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const connection = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, key: 'fake', role: 'service_role' as const,
  };
  const clock = { now: T0 };
  const start = (owner: string) => new SgoUsageBudget({
    policy: policyOf(), store: createDatabaseSgoBudgetStore(connection, 150), owner, now: () => clock.now,
  });
  const requests = () => (db.row?.usage.hour ?? []).reduce((sum, bucket) => sum + bucket[1], 0);
  const close = () => { server.closeAllConnections(); server.close(); };
  /** The server hears of a cancelled request a moment after the caller does. */
  const cancelled = async () => {
    for (let i = 0; i < 100 && db.cancelled.length === 0; i += 1) await new Promise((done) => setTimeout(done, 10));
    return db.cancelled;
  };
  return { db, clock, start, requests, cancelled, close };
}

const runTwoCycles = async (budget: SgoUsageBudget, clock: { now: number }) => {
  const phases: string[] = [];
  const { impl, urls } = fakeFetch(() => ({ body: usageBody() }));
  await runIngestorCycles({
    repositories: createInMemoryIngestorRepositoryBundle(), leagues: [], apiKey: 'k', fetchImpl: impl,
    sgoBudget: budget, maxCycles: 2, skipResults: true, sleep: async (ms: number) => { clock.now += ms; },
    recordHeartbeat: ({ phase }) => { if (phase.startsWith('sgo-budget')) phases.push(phase); },
  });
  return { phases, urls };
};

test('gate(): a stalled database is cancelled and the cycle is skipped', { timeout: 20_000 }, async () => {
  for (const call of ['load', 'create', 'swap'] as const) {
    for (const outcome of ['unwritten', 'written'] as const) {
      const { db, clock, start, requests, cancelled, close } = await stallingDatabase();
      try {
        if (call === 'swap') {
          const before = start('before');
          await before.acquire();
          await before.reserve(100);
          clock.now += SGO_LEASE_TTL_MS + 1;
        }
        const budget = start('a');
        db.stall = (name) => (name === call ? outcome : null);
        const { phases, urls } = await runTwoCycles(budget, clock);
        const at = `${call} ${outcome}`;
        // A create that landed is found by the next cycle, which then runs on it.
        const runs = call === 'create' && outcome === 'written' ? 1 : 0;
        assert.deepEqual(phases, Array(2 - runs).fill('sgo-budget-not-held'), at);
        assert.equal(urls.length, runs, at);
        assert.ok((await cancelled()).includes(call), `${at}: the request itself was cancelled`);
        assert.equal(budget.stopped, null, at);
        assert.ok(requests() >= (call === 'swap' ? 1 : 0), `${at}: usage never falls`);
        if (db.row?.owner === 'a') {
          db.stall = () => null;
          assert.equal(await start('second').acquire(), false, `${at}: a second copy stays out`);
        }
      } finally {
        close();
      }
    }
  }
});

test('recordAccountUsage(): a stalled write is cancelled, skips the cycle and is not an unreadable answer', { timeout: 20_000 }, async () => {
  for (const outcome of ['unwritten', 'written'] as const) {
    const { db, start, requests, cancelled, close } = await stallingDatabase();
    try {
      const budget = start('a');
      assert.equal(await budget.acquire(), true);
      await budget.reserve(100);
      assert.equal((await budget.recordAccountUsage({})).action, 'pause');
      const before = db.row?.revision;

      // A good reading clears the count, which is the write that stalls.
      db.stall = (name) => (name === 'swap' ? outcome : null);
      await assert.rejects(budget.recordAccountUsage(usageBody()), code('ledger_unavailable'), outcome);
      assert.deepEqual(await cancelled(), ['swap'], outcome);
      assert.equal(budget.stopped, null, outcome);
      assert.equal(requests(), 1, outcome);
      assert.equal(db.row?.unreadableUsageCount, outcome === 'written' ? 0 : 1, outcome);
      assert.equal(db.row?.revision, (before ?? 0) + (outcome === 'written' ? 1 : 0), outcome);

      db.stall = () => null;
      assert.equal(await start('second').acquire(), false, `${outcome}: a second copy stays out`);
      await budget.reserve(100);
      assert.equal(requests(), 2, `${outcome}: counting goes on from the stored row`);
      assert.equal((await budget.recordAccountUsage(usageBody())).action, 'run', outcome);
      assert.equal(db.stops, 0, outcome);
    } finally {
      close();
    }
  }
});

test('recordAccountUsage(): a stop whose audit row stalls still stops, and ends', { timeout: 20_000 }, async () => {
  const { db, start, cancelled, close } = await stallingDatabase();
  try {
    const budget = start('a');
    assert.equal(await budget.acquire(), true);
    db.stall = (name) => (name === 'stop' ? 'unwritten' : null);
    const over = usageBody({ 'per-day': { currentIntervalEntities: 40_000 } });
    assert.equal((await budget.recordAccountUsage(over)).action, 'stopped');
    assert.deepEqual(await cancelled(), ['stop']);
    assert.equal(db.row?.stop?.reason, 'usage_fraction');
  } finally {
    close();
  }
});

// ── Real database ────────────────────────────────────────────────────────────
//
// Runs only in the live suite list, on CI's temporary database and on hosted
// staging after a merge. It drives the real store and budget over real
// connections, against a row of its own:
//   - every request is rewritten from the ingestor's fixed row key to a key unique
//     to this run, and refused if the fixed key is still in it;
//   - every row it inserts is deleted afterwards, also when the test fails.

/** Says why not to run, or throws when asked to run against a database we may not write to. */
function liveBudgetProofSkip(env: Readonly<Record<string, string | undefined>>, readUrl: () => string | undefined) {
  if (!env['CI_FIXTURE_RUN_ID']) {
    return 'runs only in the live suite list, which sets CI_FIXTURE_RUN_ID';
  }
  if (!isApprovedLiveProofTarget(readUrl(), env)) {
    throw new Error('refusing to run: the target is neither approved staging nor an opted-in disposable database');
  }
  return false;
}

test('the real-database proof skips without reading any credential, and refuses production', () => {
  const production = 'https://zfzdnfwdarxucxtaojxm.supabase.co';
  let reads = 0;
  const read = (url: string | undefined) => () => { reads += 1; return url; };
  // The static suite, also when production credentials are present (deploy.yml).
  assert.match(String(liveBudgetProofSkip({ SUPABASE_URL: production }, read(production))), /live suite list/);
  assert.equal(reads, 0);
  for (const env of [
    { CI_FIXTURE_RUN_ID: 'x' },
    { CI_FIXTURE_RUN_ID: 'x', UNIT_TALK_DB_PROOF_TARGET: 'ephemeral-loopback' },
  ]) {
    for (const url of [production, 'https://db.example.com', undefined]) {
      assert.throws(() => liveBudgetProofSkip(env, read(url)), /refusing to run/);
    }
  }
  // Loopback needs its own opt-in, and staging is allowed.
  assert.throws(() => liveBudgetProofSkip({ CI_FIXTURE_RUN_ID: 'x' }, read('http://127.0.0.1:54321')), /refusing to run/);
  assert.equal(liveBudgetProofSkip({ CI_FIXTURE_RUN_ID: 'x' }, read('https://xskgrzbteyqdufktjrjx.supabase.co')), false);
});

/** Sends the store's requests to this run's own row, and can hold a set number of them to release together. */
function isolateBudgetRow(proofKey: string) {
  const realFetch = globalThis.fetch;
  const inserted = new Set<string>([proofKey]);
  let held: { method: string; count: number; waiting: Array<() => void> } | null = null;
  let dropRevisionFilter = false;

  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    assert.ok(url.pathname.endsWith('/rest/v1/system_runs'), `unexpected request to ${url.pathname}`);
    if (url.searchParams.get('idempotency_key') === `eq.${SGO_BUDGET_ROW_KEY}`) {
      url.searchParams.set('idempotency_key', `eq.${proofKey}`);
    }
    let body = init?.body as string | undefined;
    if (method === 'POST') {
      const row = JSON.parse(String(body)) as { idempotency_key: string };
      if (row.idempotency_key === SGO_BUDGET_ROW_KEY) row.idempotency_key = proofKey;
      inserted.add(row.idempotency_key);
      body = JSON.stringify(row);
    } else {
      assert.equal(url.searchParams.get('idempotency_key'), `eq.${proofKey}`, 'every read and update names this run\'s row');
    }
    assert.ok(!`${decodeURIComponent(url.href)}${body ?? ''}`.includes(SGO_BUDGET_ROW_KEY), 'the real budget row must never be named');
    if (dropRevisionFilter) url.searchParams.delete('details->>revision');
    if (held?.method === method) {
      const gate = held;
      await new Promise<void>((release, reject) => {
        gate.waiting.push(release);
        if (gate.waiting.length === gate.count) gate.waiting.forEach((go) => go());
        else setTimeout(() => reject(new Error(`only ${gate.waiting.length} of ${gate.count} ${method} requests arrived`)), 20_000).unref();
      });
    }
    return realFetch(url, { ...init, ...(body === undefined ? {} : { body }) });
  };

  return {
    inserted,
    restore: () => { globalThis.fetch = realFetch; },
    /** Holds two writes until both are in flight, so both instances decided on the same stored row. */
    async race<T>(method: 'POST' | 'PATCH', run: () => Promise<T>, options: { withoutRevisionFilter?: boolean } = {}) {
      held = { method, count: 2, waiting: [] };
      dropRevisionFilter = options.withoutRevisionFilter ?? false;
      try {
        const result = await run();
        assert.equal(held.waiting.length, 2, 'both writes must have been in flight together');
        return result;
      } finally {
        held = null;
        dropRevisionFilter = false;
      }
    },
  };
}

const liveSkip = liveBudgetProofSkip(process.env, () => loadEnvironment(startFolder).SUPABASE_URL);

test('real database: one lock holder, a count and a stop that survive a restart', { skip: liveSkip, timeout: 120_000 }, async (t) => {
  const connection = createServiceRoleDatabaseConnectionConfig(loadEnvironment(startFolder));
  const admin = createDatabaseClientFromConnection(connection);
  const proofKey = `proof.sgo_budget:${process.env['CI_FIXTURE_RUN_ID']}:${randomUUID()}`;
  const row = isolateBudgetRow(proofKey);
  t.after(async () => {
    row.restore();
    const keys = [...row.inserted];
    assert.ok(!keys.includes(SGO_BUDGET_ROW_KEY));
    const removed = await admin.from('system_runs').delete().in('idempotency_key', keys);
    assert.equal(removed.error, null);
    const left = await admin.from('system_runs').select('id').in('idempotency_key', keys);
    assert.equal(left.error, null);
    assert.deepEqual(left.data, [], 'nothing may be left behind');
  });

  const clock = { now: Date.now() };
  const alerts: string[] = [];
  // Each instance has its own store, so its own database client, as two processes would.
  const start = (owner: string) => new SgoUsageBudget({
    policy: policyOf({ UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: '600' }), // 300 enforced
    store: createDatabaseSgoBudgetStore(connection),
    owner,
    now: () => clock.now,
    alert: async (message) => void alerts.push(message),
  });
  const stored = async () => {
    const state = await createDatabaseSgoBudgetStore(connection).load();
    assert.ok(state);
    return state;
  };
  const leaseExpires = () => { clock.now += SGO_LEASE_TTL_MS + 1; };
  const contend = (left: SgoUsageBudget, right: SgoUsageBudget) => () => Promise.all([left.acquire(), right.acquire()]);

  // 1. Two first starts: the unique index lets one create the row.
  const [a, b] = [start('a'), start('b')];
  const first = await row.race('POST', contend(a, b));
  assert.deepEqual([...first].sort(), [false, true]);
  const holder = first[0] ? a : b;
  assert.equal((await stored()).owner, first[0] ? 'a' : 'b');

  // 2. The count is stored before each request, and a restart continues from it.
  await holder.reserve(100);
  await holder.reserve(100);
  assert.equal(await start('early').acquire(), false, 'a live lease is not taken over');
  leaseExpires();
  const restarted = start('restarted');
  assert.equal(await restarted.acquire(), true);
  await restarted.reserve(100);
  await assert.rejects(restarted.reserve(1), code('budget_exhausted'));
  const usage = (await stored()).usage.hour;
  assert.deepEqual([usage.reduce((sum, bucket) => sum + bucket[1], 0), usage.reduce((sum, bucket) => sum + bucket[2], 0)], [3, 300]);

  // 3. Two takeovers of one expired lease: the revision filter lets one win.
  leaseExpires();
  const taken = await row.race('PATCH', contend(start('c'), start('d')));
  assert.deepEqual([...taken].sort(), [false, true]);
  assert.equal((await stored()).owner, taken[0] ? 'c' : 'd');

  // 4. Negative control: the same race without that filter gives two holders, so
  //    step 3 fails if the store ever loses it.
  leaseExpires();
  const unguarded = await row.race('PATCH', contend(start('e'), start('f')), { withoutRevisionFilter: true });
  assert.deepEqual(unguarded, [true, true]);

  // 5. A stop is stored, alerts once, and still blocks after a restart.
  leaseExpires();
  const stopping = start('stopping');
  assert.equal(await stopping.acquire(), true);
  const over = usageBody({ 'per-day': { currentIntervalEntities: 49_999 } });
  assert.equal((await stopping.recordAccountUsage(over)).action, 'stopped');
  const stopId = stopping.stopped?.id;
  assert.ok(stopId);
  leaseExpires();
  const afterStop = start('after-stop');
  assert.equal((await afterStop.gate()).action, 'stopped');
  await assert.rejects(afterStop.reserve(1), code('budget_stopped'));
  assert.equal(afterStop.stopped?.id, stopId);
  assert.equal(alerts.length, 1);
  row.restore();
  const audit = await admin.from('system_runs').select('status').in('idempotency_key', [...row.inserted].filter((key) => key !== proofKey));
  assert.equal(audit.error, null);
  assert.deepEqual(audit.data, [{ status: 'failed' }], 'one audit row for the stop');
});

test('real database: the ingestor reads the database size through the API', { skip: liveSkip, timeout: 30_000 }, async () => {
  const realFetch = globalThis.fetch;
  const answers: Array<[string, number, string]> = [];
  globalThis.fetch = async (input, init) => {
    const response = await realFetch(input, init);
    answers.push([new URL(String(input)).pathname, response.status, await response.clone().text()]);
    return response;
  };
  try {
    const bytes = await createDatabaseSizeReader(createServiceRoleDatabaseConnectionConfig(loadEnvironment(startFolder)))();
    // An empty database already takes several million bytes.
    assert.ok(Number.isSafeInteger(bytes) && (bytes as number) > 1_000_000, `not a size in bytes: ${String(bytes)}`);
    assert.deepEqual(answers, [['/rest/v1/rpc/ingest_database_bytes', 200, String(bytes)]], 'the size is the answer of the database');
  } finally {
    globalThis.fetch = realFetch;
  }
});
