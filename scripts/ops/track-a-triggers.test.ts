import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateTriggers,
  recommend,
  DEVELOPING_THRESHOLD,
  HEARTBEAT_HOURS,
  PROVIDER_FRESHNESS_THRESHOLD_MINUTES,
  STALE_PRICE_SHARE_THRESHOLD,
  type TrackASnapshot,
} from './track-a-triggers.js';
import { readFileSync } from 'node:fs';
import {
  CLV_COUNT_QUERIES,
  EVENT_ID_CHUNK,
  LATEST_INGESTOR_CYCLE_QUERY,
  LATEST_SCAN_QUERY,
  MAX_PAGES,
  PAGE_SIZE,
  collectTrackASnapshot,
  latestValidScan,
  propOffersQuery,
  scanCandidatesQuery,
  scanStaleQuery,
  upcomingEventsQuery,
  type TrackAReader,
} from './track-a-reads.js';

function snap(over: Partial<TrackASnapshot> = {}): TrackASnapshot {
  return {
    capturedAt: '2026-06-13T00:00:00.000Z',
    settledClvPathNative: 0,
    closingForClvTotal: 177,
    closingForClvBackfilled: 172,
    closingForClvNative: 5,
    wellFormedPendingPlayerProps: 1848,
    wellFormedSettledPlayerProps: 219,
    clvComputed: 386,
    clvMissingEventContext: 1960,
    clvMissingClosingLine: 212,
    suppressPicks: 9829,
    publicDiscordRecentPosts: null,
    errors: [],
    // Front-of-funnel defaults: healthy state (no rejections, fresh data, full coverage)
    stalePriceRejections: 0,
    candidatesScanned: 100,
    providerOfferMaxAgeMinutes: 10,
    providerOfferMedianAgeMinutes: 5,
    upcomingEventsWithPropCoverage: 5,
    upcomingEventsTotal: 5,
    ingestorPropsFetched: 200,
    ...over,
  };
}

test('first run establishes a baseline report', () => {
  const r = evaluateTriggers({ current: snap(), previous: null, hoursSinceLastReport: null });
  assert.equal(r.shouldReport, true);
  assert.equal(r.isBaseline, true);
  assert.match(r.reasons.join(' '), /baseline/);
});

test('steady state within 24h does not report', () => {
  const prev = snap();
  const r = evaluateTriggers({ current: snap(), previous: prev, hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, false);
  assert.equal(r.isHeartbeat, false);
  assert.deepEqual(r.reasons, []);
});

test('24h of silence emits a heartbeat', () => {
  const prev = snap();
  const r = evaluateTriggers({
    current: snap(),
    previous: prev,
    hoursSinceLastReport: HEARTBEAT_HOURS + 1,
  });
  assert.equal(r.shouldReport, true);
  assert.equal(r.isHeartbeat, true);
});

test('no heartbeat when hoursSinceLastReport is unknown', () => {
  const r = evaluateTriggers({ current: snap(), previous: snap(), hoursSinceLastReport: null });
  assert.equal(r.shouldReport, false);
});

test('settled CLV-path increase triggers a report', () => {
  const prev = snap({ settledClvPathNative: 0 });
  const cur = snap({ settledClvPathNative: 1 });
  const r = evaluateTriggers({ current: cur, previous: prev, hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, true);
  assert.match(r.reasons.join(' '), /settled CLV-path increased 0 → 1/);
});

test('crossing the DEVELOPING threshold recommends re-trigger', () => {
  const prev = snap({ settledClvPathNative: 49 });
  const cur = snap({ settledClvPathNative: DEVELOPING_THRESHOLD });
  const r = evaluateTriggers({ current: cur, previous: prev, hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, true);
  assert.match(r.recommendation, /re-trigger/i);
  assert.match(r.reasons.join(' '), /DEVELOPING threshold met/);
});

test('new native closing_for_clv row triggers a report', () => {
  const prev = snap({ closingForClvNative: 5 });
  const cur = snap({ closingForClvNative: 6 });
  const r = evaluateTriggers({ current: cur, previous: prev, hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, true);
  assert.match(r.reasons.join(' '), /new native closing_for_clv/);
});

test('new well-formed player-prop settlement triggers a report', () => {
  const prev = snap({ wellFormedSettledPlayerProps: 219 });
  const cur = snap({ wellFormedSettledPlayerProps: 220 });
  const r = evaluateTriggers({ current: cur, previous: prev, hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, true);
  assert.match(r.reasons.join(' '), /player-prop settlement/);
});

test('read errors surface as a blocker and escalation recommendation', () => {
  const cur = snap({ errors: ['picks -> HTTP 500'] });
  const r = evaluateTriggers({ current: cur, previous: snap(), hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, true);
  assert.match(r.reasons.join(' '), /blocker/);
  assert.match(r.recommendation, /escalate/i);
});

test('recommend never certifies and stays in continue-monitoring below threshold', () => {
  assert.match(recommend(snap()), /continue monitoring/);
  assert.doesNotMatch(recommend(snap()), /certif/i);
});

test('backfilled-only closing rows do NOT count toward the threshold metric', () => {
  // 172 backfilled + 5 native; native settled CLV-path is 0 → below threshold, no spurious trigger.
  const s = snap({ settledClvPathNative: 0, closingForClvBackfilled: 172, closingForClvNative: 5 });
  const r = evaluateTriggers({ current: s, previous: snap(), hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, false);
});

// --- Front-of-funnel trigger tests (UTV2-1278) ---

test('FRONT_OF_FUNNEL_BLOCKER fires when stale price share exceeds 50%', () => {
  // 51/100 = 51% > STALE_PRICE_SHARE_THRESHOLD (50%)
  const cur = snap({ stalePriceRejections: 51, candidatesScanned: 100 });
  const r = evaluateTriggers({ current: cur, previous: snap(), hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, true);
  assert.match(r.reasons.join(' '), /FRONT_OF_FUNNEL_BLOCKER/);
  assert.match(r.reasons.join(' '), /stale_price_data/);
});

test('FRONT_OF_FUNNEL_BLOCKER does NOT fire at exactly 50% (boundary is exclusive)', () => {
  // 50/100 = exactly 50% — threshold is >, not >=
  const cur = snap({ stalePriceRejections: 50, candidatesScanned: 100 });
  const r = evaluateTriggers({ current: cur, previous: snap(), hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, false);
  assert.ok(!r.reasons.join(' ').includes('FRONT_OF_FUNNEL_BLOCKER'));
});

test('FRONT_OF_FUNNEL_BLOCKER does NOT fire when candidatesScanned is zero (no telemetry)', () => {
  // No scan cycle data — avoid division by zero / spurious trigger
  const cur = snap({ stalePriceRejections: 0, candidatesScanned: 0 });
  const r = evaluateTriggers({ current: cur, previous: snap(), hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, false);
});

test('PROVIDER_FRESHNESS_STALE fires when max offer age exceeds threshold', () => {
  const staleMinutes = PROVIDER_FRESHNESS_THRESHOLD_MINUTES + 1;
  const cur = snap({ providerOfferMaxAgeMinutes: staleMinutes, providerOfferMedianAgeMinutes: 20 });
  const r = evaluateTriggers({ current: cur, previous: snap(), hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, true);
  assert.match(r.reasons.join(' '), /PROVIDER_FRESHNESS_STALE/);
  assert.match(r.reasons.join(' '), /ingestor may be stalled/);
});

test('PROVIDER_FRESHNESS_STALE does NOT fire when max age is within threshold', () => {
  const cur = snap({ providerOfferMaxAgeMinutes: PROVIDER_FRESHNESS_THRESHOLD_MINUTES - 1 });
  const r = evaluateTriggers({ current: cur, previous: snap(), hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, false);
  assert.ok(!r.reasons.join(' ').includes('PROVIDER_FRESHNESS_STALE'));
});

test('PROVIDER_FRESHNESS_STALE does NOT fire when providerOfferMaxAgeMinutes is null', () => {
  // null means no upcoming events or query failed — do not spuriously trigger
  const cur = snap({ providerOfferMaxAgeMinutes: null, upcomingEventsTotal: 0, upcomingEventsWithPropCoverage: 0 });
  const r = evaluateTriggers({ current: cur, previous: snap(), hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, false);
});

test('NO_PROP_COVERAGE fires when upcoming events exist but zero have fresh props', () => {
  const cur = snap({ upcomingEventsTotal: 3, upcomingEventsWithPropCoverage: 0 });
  const r = evaluateTriggers({ current: cur, previous: snap(), hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, true);
  assert.match(r.reasons.join(' '), /NO_PROP_COVERAGE/);
  assert.match(r.reasons.join(' '), /SGO player prop ingestion may be failing/);
});

test('NO_PROP_COVERAGE does NOT fire when upcomingEventsTotal is zero (no games today)', () => {
  const cur = snap({ upcomingEventsTotal: 0, upcomingEventsWithPropCoverage: 0 });
  const r = evaluateTriggers({ current: cur, previous: snap(), hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, false);
  assert.ok(!r.reasons.join(' ').includes('NO_PROP_COVERAGE'));
});

test('NO_PROP_COVERAGE does NOT fire when at least one event has coverage', () => {
  const cur = snap({ upcomingEventsTotal: 5, upcomingEventsWithPropCoverage: 1 });
  const r = evaluateTriggers({ current: cur, previous: snap(), hoursSinceLastReport: 6 });
  assert.equal(r.shouldReport, false);
  assert.ok(!r.reasons.join(' ').includes('NO_PROP_COVERAGE'));
});

test('recommend surfaces NO_PROP_COVERAGE investigation when no prop coverage on game day', () => {
  const s = snap({ upcomingEventsTotal: 5, upcomingEventsWithPropCoverage: 0 });
  assert.match(recommend(s), /SGO player prop ingestion/);
});

test('recommend surfaces PROVIDER_FRESHNESS investigation when offers are stale', () => {
  const s = snap({
    upcomingEventsWithPropCoverage: 5, // no NO_PROP_COVERAGE trigger
    providerOfferMaxAgeMinutes: PROVIDER_FRESHNESS_THRESHOLD_MINUTES + 10,
  });
  assert.match(recommend(s), /provider offer freshness/);
});

test('recommend surfaces stale price rejection investigation when majority are rejected', () => {
  const s = snap({
    upcomingEventsWithPropCoverage: 5, // no NO_PROP_COVERAGE trigger
    providerOfferMaxAgeMinutes: 10, // no PROVIDER_FRESHNESS_STALE
    stalePriceRejections: 60,
    candidatesScanned: 100,
  });
  assert.match(recommend(s), /stale price rejections/);
});

test('stale price threshold constant is exported with expected value', () => {
  assert.equal(STALE_PRICE_SHARE_THRESHOLD, 0.5);
});

test('provider freshness threshold constant is exported with expected value', () => {
  assert.equal(PROVIDER_FRESHNESS_THRESHOLD_MINUTES, 30);
});

// ---------------------------------------------------------------------------
// WORK-2026120901: the monitor's reads, checked offline against the generated schema
// and exercised against fixtures. No database is touched.
// ---------------------------------------------------------------------------


/** table -> Row column names, from packages/db/src/database.types.ts (Tables and Views). */
function schemaColumns(): Map<string, Set<string>> {
  const src = readFileSync(new URL('../../packages/db/src/database.types.ts', import.meta.url), 'utf8');
  const out = new Map<string, Set<string>>();
  const re = /\n {6}(\w+): \{\n {8}Row: \{([\s\S]*?)\n {8}\}/gu;
  for (const m of src.matchAll(re)) {
    out.set(m[1]!, new Set([...m[2]!.matchAll(/\n {10}(\w+)\??:/gu)].map((c) => c[1]!)));
  }
  return out;
}

const baseColumn = (expr: string) => expr.split(/->>?/u)[0]!.trim();

/** Problems for one PostgREST query: unknown table, select field, embed, filter or order column. */
function schemaProblems(query: string, schema: Map<string, Set<string>>): string[] {
  const [table, qs = ''] = query.split('?');
  const problems: string[] = [];
  const cols = schema.get(table!);
  if (!cols) return [`unknown table ${table}`];
  const has = (t: string, c: string) => schema.get(t)?.has(c) ?? false;
  for (const raw of qs.split('&')) {
    if (!raw) continue;
    const eq = raw.indexOf('=');
    const key = raw.slice(0, eq);
    const value = decodeURIComponent(raw.slice(eq + 1));
    if (key === 'limit' || key === 'offset') continue;
    if (key === 'select') {
      for (const field of value.split(/,(?![^(]*\))/u)) {
        const embed = /^(\w+)(?:!\w+)?\(([^)]*)\)$/u.exec(field);
        if (embed) {
          if (!schema.has(embed[1]!)) problems.push(`unknown embedded table ${embed[1]}`);
          for (const c of embed[2]!.split(',')) if (!has(embed[1]!, baseColumn(c))) problems.push(`unknown column ${embed[1]}.${c}`);
          continue;
        }
        const expr = field.includes(':') ? field.split(':')[1]! : field;
        if (!cols.has(baseColumn(expr))) problems.push(`unknown column ${table}.${expr}`);
      }
      continue;
    }
    if (key === 'order') {
      for (const term of value.split(',')) {
        const c = baseColumn(term.split('.')[0]!);
        if (!cols.has(c)) problems.push(`unknown order column ${table}.${c}`);
      }
      continue;
    }
    const dotted = /^(\w+)\.(.+)$/u.exec(key);
    if (dotted && schema.has(dotted[1]!) && dotted[1] !== table) {
      if (!has(dotted[1]!, baseColumn(dotted[2]!))) problems.push(`unknown column ${dotted[1]}.${dotted[2]}`);
    } else if (!cols.has(baseColumn(key))) {
      problems.push(`unknown filter column ${table}.${key}`);
    }
  }
  return problems;
}

const NOW = Date.parse('2026-12-09T12:00:00.000Z');
const ALL_QUERIES = [
  ...Object.values(CLV_COUNT_QUERIES),
  LATEST_SCAN_QUERY,
  scanCandidatesQuery('scan-1'),
  scanStaleQuery('scan-1'),
  LATEST_INGESTOR_CYCLE_QUERY,
  upcomingEventsQuery(NOW, NOW + 86_400_000),
  propOffersQuery(['evt-1', 'evt "2"']),
];

test('WORK-2026120901: every Track A read targets a real table and real columns', () => {
  const schema = schemaColumns();
  assert.ok(schema.size > 50, 'schema parse found the generated tables');
  for (const q of ALL_QUERIES) assert.deepEqual(schemaProblems(q, schema), [], q);
});

test('WORK-2026120901: the schema check rejects the four reads that failed in production', () => {
  const schema = schemaColumns();
  const formerReads = [
    'ingestor_cycles?select=stale_price_data,candidates_scanned,created_at&order=created_at.desc&limit=1',
    'ingestor_cycles?select=player_props_fetched,created_at&order=created_at.desc&limit=1',
    'events?start_time=gte.2026-12-09T00:00:00Z&start_time=lte.2026-12-10T00:00:00Z',
    'provider_offer_history?select=snapshot_at&market=like.player_*&event_start_time=gte.x&event_start_time=lte.y&order=snapshot_at.desc&limit=500',
  ];
  for (const q of formerReads) assert.notDeepEqual(schemaProblems(q, schema), [], q);
});

interface Fixture {
  counts?: Record<string, number>;
  json?: Array<{ match: (q: string) => boolean; rows: unknown[] }>;
}

function fixtureReader(f: Fixture): TrackAReader & { seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    async count(q) {
      seen.push(q);
      return f.counts?.[q] ?? 0;
    },
    async json<T>(q: string) {
      seen.push(q);
      return (f.json?.find((j) => j.match(q))?.rows ?? []) as T[];
    },
  };
}

const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
const hoursAhead = (h: number) => new Date(NOW + h * 3_600_000).toISOString();

test('WORK-2026120901: front-of-funnel metrics are derived from the primary sources', async () => {
  const reader = fixtureReader({
    counts: {
      [CLV_COUNT_QUERIES.closingForClvTotal]: 10,
      [CLV_COUNT_QUERIES.closingForClvBackfilled]: 4,
      [scanCandidatesQuery('scan-9')]: 80,
      [scanStaleQuery('scan-9')]: 30,
    },
    json: [
      {
        match: (q) => q === LATEST_SCAN_QUERY,
        rows: [{ scan_run_id: 'scan-9', run_at: minutesAgo(5), provenance_scan_run_id: 'scan-9' }],
      },
      { match: (q) => q === LATEST_INGESTOR_CYCLE_QUERY, rows: [{ details: { provider: 'sgo', pairedCount: 412 } }] },
      {
        match: (q) => q.startsWith('events?'),
        rows: [
          { external_id: 'e-soon', starts_at: hoursAhead(2) },
          { external_id: 'e-later', starts_at: hoursAhead(20) },
          { external_id: 'e-started', starts_at: minutesAgo(30) }, // already started: not upcoming
          { external_id: 'e-far', starts_at: hoursAhead(30) }, // beyond the 24h window
          { external_id: 'e-nostart', starts_at: null }, // no start time: not counted
        ],
      },
      {
        match: (q) => q.startsWith('provider_offer_current?'),
        rows: [
          { provider_event_id: 'e-soon', snapshot_at: minutesAgo(10) },
          { provider_event_id: 'e-soon', snapshot_at: minutesAgo(20) },
          { provider_event_id: 'e-later', snapshot_at: minutesAgo(90) },
        ],
      },
    ],
  });
  const s = await collectTrackASnapshot(reader, [], NOW);
  assert.equal(s.closingForClvNative, 6);
  assert.equal(s.candidatesScanned, 80);
  assert.equal(s.stalePriceRejections, 30);
  assert.equal(s.ingestorPropsFetched, 412);
  assert.equal(s.upcomingEventsTotal, 2);
  assert.equal(s.upcomingEventsWithPropCoverage, 1, 'only e-soon has an offer within the freshness threshold');
  assert.equal(s.providerOfferMaxAgeMinutes, 90);
  assert.equal(s.providerOfferMedianAgeMinutes, 20);
  const offerReads = reader.seen.filter((q) => q.startsWith('provider_offer_current?'));
  assert.equal(offerReads.length, 1);
  assert.match(decodeURIComponent(offerReads[0]!), /provider_event_id=in\.\("e-soon","e-later"\)/u);
  assert.ok(reader.seen.every((q) => !/ingestor_cycles|start_time=|event_start_time|provider_offer_history/u.test(q)));
});

test('WORK-2026120901: no scan run, no SGO cycle and no upcoming events give empty metrics, not errors', async () => {
  const reader = fixtureReader({ json: [{ match: (q) => q === LATEST_INGESTOR_CYCLE_QUERY, rows: [{ details: { provider: 'sgo' } }] }] });
  const errors: string[] = [];
  const s = await collectTrackASnapshot(reader, errors, NOW);
  assert.deepEqual(
    [s.candidatesScanned, s.stalePriceRejections, s.ingestorPropsFetched, s.upcomingEventsTotal, s.upcomingEventsWithPropCoverage],
    [0, 0, null, 0, 0],
  );
  assert.equal(s.providerOfferMaxAgeMinutes, null);
  assert.equal(s.providerOfferMedianAgeMinutes, null);
  assert.deepEqual(errors, []);
  assert.ok(!reader.seen.some((q) => q.startsWith('provider_offer_current?')), 'no offer read without upcoming events');
  assert.ok(!reader.seen.some((q) => q.startsWith('pick_candidates?scan_run_id=eq.')), 'no per-run count without a scan run');
});

test('WORK-2026120901: offer reads are chunked so request URLs stay bounded', async () => {
  const events = Array.from({ length: EVENT_ID_CHUNK + 50 }, (_, i) => ({ external_id: `e-${i}`, starts_at: hoursAhead(1) }));
  const reader = fixtureReader({ json: [{ match: (q) => q.startsWith('events?'), rows: events }] });
  const s = await collectTrackASnapshot(reader, [], NOW);
  assert.equal(s.upcomingEventsTotal, EVENT_ID_CHUNK + 50);
  assert.equal(reader.seen.filter((q) => q.startsWith('provider_offer_current?')).length, 2);
});

test('WORK-2026120901: read errors recorded by the reader reach the snapshot', async () => {
  const errors: string[] = [];
  const reader: TrackAReader = {
    async count(q) {
      if (q.startsWith('settlement_records')) errors.push('settlement_records -> HTTP 500');
      return 0;
    },
    async json() {
      return [];
    },
  };
  const s = await collectTrackASnapshot(reader, errors, NOW);
  assert.ok(s.errors.length > 0);
  assert.equal(s.errors, errors);
});

test('WORK-2026120901: the latest scan is chosen by provenance.runAt, not created_at (upserted rows keep their first insert time)', async () => {
  assert.match(LATEST_SCAN_QUERY, /order=provenance->>runAt\.desc/u);
  assert.doesNotMatch(LATEST_SCAN_QUERY, /created_at|updated_at/u);
  // scan-new re-scanned an existing universe row: inserted days ago, scanned 5 minutes ago.
  // scan-old's row was inserted a minute ago but scanned an hour ago. The fake ignores ORDER.
  const rows = [
    { scan_run_id: 'scan-old', run_at: minutesAgo(60), provenance_scan_run_id: 'scan-old', created_at: minutesAgo(1) },
    { scan_run_id: 'scan-new', run_at: minutesAgo(5), provenance_scan_run_id: 'scan-new', created_at: minutesAgo(3 * 24 * 60) },
  ];
  assert.equal(latestValidScan(rows)?.scanRunId, 'scan-new');
  const reader = fixtureReader({
    counts: { [scanCandidatesQuery('scan-new')]: 40, [scanStaleQuery('scan-new')]: 7 },
    json: [{ match: (q) => q === LATEST_SCAN_QUERY, rows }],
  });
  const s = await collectTrackASnapshot(reader, [], NOW);
  assert.deepEqual([s.candidatesScanned, s.stalePriceRejections], [40, 7]);
  assert.ok(!reader.seen.includes(scanCandidatesQuery('scan-old')));
});

test('WORK-2026120901: a malformed runAt or a runAt not paired with its scan_run_id never wins', async () => {
  const valid = { scan_run_id: 'scan-ok', run_at: minutesAgo(30), provenance_scan_run_id: 'scan-ok' };
  assert.equal(
    latestValidScan([
      { scan_run_id: 'scan-bad', run_at: 'zzzz-not-a-time', provenance_scan_run_id: 'scan-bad' },
      { scan_run_id: 'scan-local', run_at: '2026-12-09 11:59:00', provenance_scan_run_id: 'scan-local' },
      { scan_run_id: 'scan-unpaired', run_at: minutesAgo(1), provenance_scan_run_id: 'scan-other' },
      valid,
    ])?.scanRunId,
    'scan-ok',
  );
  const errors: string[] = [];
  const reader = fixtureReader({
    json: [{ match: (q) => q === LATEST_SCAN_QUERY, rows: [{ scan_run_id: 'x', run_at: 'bad', provenance_scan_run_id: 'x' }] }],
  });
  const s = await collectTrackASnapshot(reader, errors, NOW);
  assert.deepEqual([s.candidatesScanned, s.stalePriceRejections], [0, 0]);
  assert.ok(errors.some((e) => /provenance\.runAt/u.test(e)), 'an unusable scan timestamp is reported, not silently zero');
});

test('WORK-2026120901: offer reads page to the end, so coverage counts every row', async () => {
  const full = Array.from({ length: PAGE_SIZE }, () => ({ provider_event_id: 'e-1', snapshot_at: minutesAgo(50) }));
  const reader = fixtureReader({
    json: [
      { match: (q) => q.startsWith('events?'), rows: [{ external_id: 'e-1', starts_at: hoursAhead(1) }, { external_id: 'e-2', starts_at: hoursAhead(2) }] },
      { match: (q) => q.startsWith('provider_offer_current?') && q.endsWith('&offset=0'), rows: full },
      // The fresh offer for e-2 is only on the second page.
      { match: (q) => q.startsWith('provider_offer_current?') && q.endsWith(`&offset=${PAGE_SIZE}`), rows: [{ provider_event_id: 'e-2', snapshot_at: minutesAgo(5) }] },
    ],
  });
  const errors: string[] = [];
  const s = await collectTrackASnapshot(reader, errors, NOW);
  assert.equal(reader.seen.filter((q) => q.startsWith('provider_offer_current?')).length, 2);
  assert.equal(s.upcomingEventsWithPropCoverage, 1);
  assert.equal(s.providerOfferMaxAgeMinutes, 50);
  assert.deepEqual(errors, []);
});

test('WORK-2026120901: a read that hits the page cap is reported incomplete, not presented as exact', async () => {
  const full = Array.from({ length: PAGE_SIZE }, () => ({ provider_event_id: 'e-1', snapshot_at: minutesAgo(5) }));
  const reader = fixtureReader({
    json: [
      { match: (q) => q.startsWith('events?'), rows: [{ external_id: 'e-1', starts_at: hoursAhead(1) }] },
      { match: (q) => q.startsWith('provider_offer_current?'), rows: full },
    ],
  });
  const errors: string[] = [];
  await collectTrackASnapshot(reader, errors, NOW);
  assert.equal(reader.seen.filter((q) => q.startsWith('provider_offer_current?')).length, MAX_PAGES);
  assert.ok(errors.some((e) => /provider_offer_current -> incomplete/u.test(e)), errors.join('; '));
});
