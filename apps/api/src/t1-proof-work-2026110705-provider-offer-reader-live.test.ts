/**
 * WORK-2026110705 — staging-only live-DB proof of the corrected provider-offer
 * read path. Runs through CI only (CI_FIXTURE_RUN_ID); never against production.
 *
 * It drives the REAL canonical readers against the REAL staging schema:
 *   - DatabaseProviderOfferRepository.listRecentOffers  (provider_offer_history,
 *     a RANGE-partitioned table): proves the `.range()` + `id` tie-break paging
 *     returns a population larger than the PostgREST 1000-row cap, honours the
 *     caller's `limit`, keeps rows that share a snapshot_at, and — as a
 *     non-vacuity control — that the pre-fix single `.limit(10000)` query is in
 *     fact clipped by this server.
 *   - fetchCurrentEventOffers (provider_offer_current): proves the explicit
 *     fresh / stale / empty / multi-page states, and maps each through the
 *     smart-form `describeOffersState` that renders the user-visible label.
 *
 * All rows are run-owned fixtures (event ids prefixed with this run's
 * namespace), inserted with the staging service role and deleted in `finally`;
 * the test asserts nothing of the namespace remains. No existing row is read for
 * its value, updated or deleted.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { loadEnvironment } from '@unit-talk/config';
import {
  createDatabaseClientFromConnection,
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  expandTeamSideOffers,
  fetchCurrentEventOffers,
  isApprovedLiveProofTarget,
} from '@unit-talk/db';
import { handleSubmitPick } from './handlers/submit-pick.js';

const require = createRequire(import.meta.url);
const { describeOffersState } = require('../../smart-form/lib/form-utils.ts') as {
  describeOffersState: (
    state: unknown,
  ) => { tone: string; label: string; lastObservedAt: string | null } | null;
};

const fixtureRun = process.env['CI_FIXTURE_RUN_ID'];
const skip = !fixtureRun
  ? 'requires staging-ci CI_SUPABASE_* credentials and CI_FIXTURE_RUN_ID; writable proof deferred locally'
  : false;

const HISTORY_ROWS = 1250; // > 1000 PostgREST max_rows
const MULTI_PAGE_CURRENT_ROWS = 1050; // > 1000, so one page cannot hold them (WORK-2026122507)
const INSERT_CHUNK = 250;

test(
  'WORK0705 staging: provider-offer readers page past the row cap and report explicit freshness state',
  { skip, timeout: 600_000 },
  async (t) => {
    const environment = loadEnvironment();
    const url = environment.SUPABASE_URL ?? '';
    assert.equal(process.env['CI'], 'true', 'writable proof runs through CI only');
    assert.ok(isApprovedLiveProofTarget(url, process.env), 'refusing any target other than approved staging or an opted-in disposable database');

    const connection = createServiceRoleDatabaseConnectionConfig(environment);
    const client = createDatabaseClientFromConnection(connection);
    const repositories = createDatabaseRepositoryBundle(connection);
    const namespace = `work0705-${fixtureRun}-${randomUUID().slice(0, 8)}`;

    const historyEvent = `${namespace}-hist`;
    const currentEvents = {
      multiPage: `${namespace}-cur-trunc`,
      fresh: `${namespace}-cur-fresh`,
      stale: `${namespace}-cur-stale`,
      empty: `${namespace}-cur-empty`,
    };

    // History window: tomorrow (UTC). Staging partitions exist ahead of today and
    // no real ingest writes into the future, so `since` isolates this fixture.
    const now = new Date();
    const dayStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
    );
    const since = dayStart.toISOString();
    const windowEnd = new Date(dayStart.getTime() + 24 * 3_600_000).toISOString();
    const snapshotSlots = [0, 1, 2].map((minute) =>
      new Date(dayStart.getTime() + 12 * 3_600_000 + minute * 60_000).toISOString(),
    );

    try {
      // ---- Population guard: the isolated window must be empty before we write.
      const before = await client
        .from('provider_offer_history')
        .select('id', { count: 'exact', head: true })
        .gte('snapshot_at', since);
      assert.equal(before.error, null);
      assert.equal(before.count, 0, 'external rows in the isolated future window; rerun proof');

      // ---- A. provider_offer_history via listRecentOffers ------------------
      const fixtures = Array.from({ length: HISTORY_ROWS }, (_, index) => ({
        id: randomUUID(),
        snapshot_at: snapshotSlots[index % snapshotSlots.length]!,
        idempotency_key: `${namespace}:hist:${index}`,
        provider_key: 'sgo',
        provider_event_id: historyEvent,
        provider_market_key: 'work0705-proof-market',
        provider_participant_id: null,
        bookmaker_key: null,
        devig_mode: 'PAIRED',
        line: 1.5,
        over_odds: -110,
        under_odds: -110,
        is_opening: false,
        is_closing: false,
      }));
      for (let offset = 0; offset < fixtures.length; offset += INSERT_CHUNK) {
        const inserted = await client
          .from('provider_offer_history')
          .insert(fixtures.slice(offset, offset + INSERT_CHUNK));
        assert.equal(inserted.error, null, `history insert failed: ${inserted.error?.message}`);
      }

      // Independent oracle: the ordering the reader must produce.
      const oracle = [...fixtures].sort((a, b) => {
        const byTime = Date.parse(b.snapshot_at) - Date.parse(a.snapshot_at);
        return byTime !== 0 ? byTime : a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
      });
      assert.equal(new Set(fixtures.map((row) => row.snapshot_at)).size, 3);
      assert.ok(HISTORY_ROWS > 1000);

      // Non-vacuity control: the pre-fix shape (one `.limit(10000)` query) is
      // clipped by this server's max_rows, so the paging below is load-bearing.
      const legacy = await client
        .from('provider_offer_history')
        .select('*')
        .gte('snapshot_at', since)
        .order('snapshot_at', { ascending: false })
        .limit(10_000);
      assert.equal(legacy.error, null);
      const legacyRows = legacy.data?.length ?? 0;
      assert.ok(
        legacyRows < HISTORY_ROWS,
        `server did not clip the legacy single query (${legacyRows} rows); proof would be vacuous`,
      );

      const full = await repositories.providerOffers.listRecentOffers(since);
      assert.equal(full.length, HISTORY_ROWS, 'reader must return the whole population past the row cap');
      assert.equal(new Set(full.map((row) => row.id)).size, full.length, 'duplicate rows across pages');
      assert.deepEqual(
        full.map((row) => row.id),
        oracle.map((row) => row.id),
        'reader order must be snapshot_at desc, id desc (ties across page boundaries kept)',
      );

      for (const limit of [1000, 1001, 1100]) {
        const capped = await repositories.providerOffers.listRecentOffers(since, limit);
        assert.equal(capped.length, limit, `limit ${limit} must be honoured, not clipped by the server`);
        assert.deepEqual(
          capped.map((row) => row.id),
          oracle.slice(0, limit).map((row) => row.id),
          `limit ${limit} must return the first ${limit} rows of the canonical order`,
        );
      }
      const none = await repositories.providerOffers.listRecentOffers(
        new Date(dayStart.getTime() + 36 * 3_600_000).toISOString(),
      );
      assert.equal(none.length, 0);

      // ---- B. provider_offer_current via fetchCurrentEventOffers ------------
      const observedFresh = new Date(now.getTime() - 60_000).toISOString();
      const observedStale = new Date(now.getTime() - 3 * 86_400_000).toISOString();
      const recentSince = new Date(now.getTime() - 3_600_000).toISOString();

      const currentRow = (eventId: string, key: string, snapshotAt: string, market: string) => ({
        id: randomUUID(),
        identity_key: `${namespace}:${key}`,
        idempotency_key: `${namespace}:cur:${key}`,
        provider_key: 'sgo',
        provider_event_id: eventId,
        provider_market_key: market,
        provider_participant_id: null,
        bookmaker_key: null,
        devig_mode: 'PAIRED',
        line: 2.5,
        over_odds: -105,
        under_odds: -115,
        is_opening: false,
        is_closing: false,
        snapshot_at: snapshotAt,
        created_at: snapshotAt,
      });
      const currentFixtures = [
        ...Array.from({ length: MULTI_PAGE_CURRENT_ROWS }, (_, i) =>
          currentRow(currentEvents.multiPage, `trunc:${i}`, observedFresh, `work0705-market-${i}`)),
        ...Array.from({ length: 3 }, (_, i) =>
          currentRow(currentEvents.fresh, `fresh:${i}`, observedFresh, `work0705-market-${i}`)),
        ...Array.from({ length: 3 }, (_, i) =>
          currentRow(currentEvents.stale, `stale:${i}`, observedStale, `work0705-market-${i}`)),
      ];
      for (let offset = 0; offset < currentFixtures.length; offset += INSERT_CHUNK) {
        const inserted = await client
          .from('provider_offer_current')
          .insert(currentFixtures.slice(offset, offset + INSERT_CHUNK));
        assert.equal(inserted.error, null, `current insert failed: ${inserted.error?.message}`);
      }

      const multiPage = await fetchCurrentEventOffers(client, currentEvents.multiPage, recentSince);
      assert.equal(multiPage.state.status, 'fresh');
      assert.equal(multiPage.state.truncated, false);
      assert.equal(multiPage.rows.length, MULTI_PAGE_CURRENT_ROWS, 'every page of the event is returned');
      assert.equal(new Set(multiPage.rows.map((row) => row.identity_key)).size, MULTI_PAGE_CURRENT_ROWS);
      assert.equal(describeOffersState(multiPage.state), null);

      const fresh = await fetchCurrentEventOffers(client, currentEvents.fresh, recentSince);
      assert.equal(fresh.state.status, 'fresh');
      assert.equal(fresh.state.truncated, false);
      assert.equal(fresh.rows.length, 3);
      assert.equal(describeOffersState(fresh.state), null);

      const stale = await fetchCurrentEventOffers(client, currentEvents.stale, recentSince);
      assert.equal(stale.state.status, 'stale');
      assert.equal(stale.rows.length, 0, 'stale rows must never be returned as current offers');
      assert.equal(Date.parse(stale.state.newestObservedAt ?? ''), Date.parse(observedStale));
      assert.match(describeOffersState(stale.state)?.label ?? '', /^Stale offers — last observed /);

      const empty = await fetchCurrentEventOffers(client, currentEvents.empty, recentSince);
      assert.equal(empty.state.status, 'empty');
      assert.equal(empty.state.newestObservedAt, null);
      assert.equal(empty.rows.length, 0);
      assert.equal(describeOffersState(empty.state)?.label, 'No offers recorded for this event');

      t.diagnostic(
        JSON.stringify({
          namespace,
          history: {
            fixtureRows: HISTORY_ROWS,
            distinctSnapshotAt: 3,
            legacySingleQueryRows: legacyRows,
            readerRows: full.length,
            cappedReads: [1000, 1001, 1100],
          },
          current: {
            multiPage: { fixtureRows: MULTI_PAGE_CURRENT_ROWS, returned: multiPage.rows.length, state: multiPage.state.status, flag: false },
            fresh: { returned: fresh.rows.length, state: fresh.state.status },
            stale: { returned: stale.rows.length, state: stale.state.status },
            empty: { returned: empty.rows.length, state: empty.state.status },
          },
        }),
      );
    } finally {
      // WORK-2026120501: bound every history statement by the fixture's own
      // one-day window. An event-only predicate cannot prune the 365 daily
      // partitions, so planning alone crossed the 8 s statement timeout under
      // CI load, the delete failed, and the leftover future-dated rows then
      // contaminated the next run's isolation guard and the 1282 dedup proof.
      const removedHistory = await client
        .from('provider_offer_history')
        .delete()
        .eq('provider_event_id', historyEvent)
        .gte('snapshot_at', since)
        .lt('snapshot_at', windowEnd);
      const removedCurrent = await client
        .from('provider_offer_current')
        .delete()
        .in('provider_event_id', Object.values(currentEvents));
      assert.equal(removedHistory.error, null, `history cleanup failed: ${removedHistory.error?.message}`);
      assert.equal(removedCurrent.error, null, `current cleanup failed: ${removedCurrent.error?.message}`);
      const leftHistory = await client
        .from('provider_offer_history')
        .select('id', { count: 'exact', head: true })
        .eq('provider_event_id', historyEvent)
        .gte('snapshot_at', since)
        .lt('snapshot_at', windowEnd);
      const leftCurrent = await client
        .from('provider_offer_current')
        .select('identity_key', { count: 'exact', head: true })
        .in('provider_event_id', Object.values(currentEvents));
      assert.equal(leftHistory.count, 0, 'fixture history rows must be removed');
      assert.equal(leftCurrent.count, 0, 'fixture current rows must be removed');
    }
  },
);

const STATEMENT_TIMEOUT_MS = 8_000; // PostgREST statement_timeout on staging
const MARKET_MISMATCH_LOOKBACK_MS = 30 * 86_400_000;

test(
  'WORK-2026120302 staging: listByProvider with an event scope reads only that event inside the inclusive snapshot_at window',
  { skip, timeout: 120_000 },
  async (t) => {
    // Read-only: no insert, update or delete. It reads real sgo rows that
    // already exist and asserts only properties of the rows returned, never a
    // population count that concurrent staging writers could move.
    const environment = loadEnvironment();
    const url = environment.SUPABASE_URL ?? '';
    assert.equal(process.env['CI'], 'true', 'live proof runs through CI only');
    assert.ok(isApprovedLiveProofTarget(url, process.env), 'refusing any target other than approved staging or an opted-in disposable database');

    const connection = createServiceRoleDatabaseConnectionConfig(environment);
    const client = createDatabaseClientFromConnection(connection);
    const repositories = createDatabaseRepositoryBundle(connection);

    // Find a recent real sgo event with offers. Every discovery read carries a
    // snapshot_at window ending now, so it is partition-pruned and never sees
    // the future-dated fixtures other proofs write; the window widens only if
    // the narrower one is empty.
    const now = Date.now();
    let anchor: { provider_event_id: string; snapshot_at: string } | null = null;
    for (const days of [3, 30, 180]) {
      const found = await client
        .from('provider_offer_history')
        .select('provider_event_id, snapshot_at')
        .eq('provider_key', 'sgo')
        .not('provider_event_id', 'is', null)
        .gte('snapshot_at', new Date(now - days * 86_400_000).toISOString())
        .lte('snapshot_at', new Date(now).toISOString())
        .order('snapshot_at', { ascending: false })
        .limit(1);
      assert.equal(found.error, null, `anchor discovery failed: ${found.error?.message}`);
      const row = (found.data ?? [])[0] as
        | { provider_event_id: string | null; snapshot_at: string | null }
        | undefined;
      if (row?.provider_event_id && row.snapshot_at) {
        anchor = { provider_event_id: row.provider_event_id, snapshot_at: row.snapshot_at };
        break;
      }
    }
    assert.ok(anchor, 'no real sgo offer found on staging in the last 180 days; the proof would be vacuous');

    // The same scope shape the market-mismatch diagnostic passes: one event,
    // [start - 30 d, start]. The anchor row's own snapshot_at is the upper bound,
    // so the inclusive window is guaranteed to contain at least that row.
    const anchorMs = Date.parse(anchor.snapshot_at);
    const scope = {
      providerEventId: anchor.provider_event_id,
      snapshotAtOrAfter: new Date(anchorMs - MARKET_MISMATCH_LOOKBACK_MS).toISOString(),
      snapshotAtOrBefore: new Date(anchorMs).toISOString(),
    };

    const startedAt = performance.now();
    const rows = await repositories.providerOffers.listByProvider('sgo', scope);
    const elapsedMs = performance.now() - startedAt;

    assert.ok(rows.length > 0, 'the scoped read must return the anchor event offers');
    const lower = Date.parse(scope.snapshotAtOrAfter);
    const upper = Date.parse(scope.snapshotAtOrBefore);
    for (const row of rows) {
      assert.equal(row.provider_key, 'sgo');
      assert.equal(row.provider_event_id, scope.providerEventId, 'a row from another event leaked into the scope');
      const at = Date.parse(row.snapshot_at ?? '');
      assert.ok(Number.isFinite(at), `row ${row.id} has no snapshot_at`);
      assert.ok(at >= lower && at <= upper, `row ${row.id} snapshot_at ${row.snapshot_at} is outside the scope`);
    }
    assert.ok(
      elapsedMs < STATEMENT_TIMEOUT_MS / 2,
      `scoped read took ${elapsedMs.toFixed(0)} ms; it must stay well under the ${STATEMENT_TIMEOUT_MS} ms statement timeout`,
    );

    t.diagnostic(
      JSON.stringify({
        scope,
        returnedRows: rows.length,
        elapsedMs: Math.round(elapsedMs),
      }),
    );
  },
);

test(
  'WORK-2026121522 live: only live prices reach provider_offer_current, and a stored spread reads back as one offer per team',
  { skip, timeout: 120_000 },
  async (t) => {
    const environment = loadEnvironment();
    const url = environment.SUPABASE_URL ?? '';
    assert.equal(process.env['CI'], 'true', 'writable proof runs through CI only');
    assert.ok(isApprovedLiveProofTarget(url, process.env), 'refusing any target other than approved staging or an opted-in disposable database');

    const connection = createServiceRoleDatabaseConnectionConfig(environment);
    const client = createDatabaseClientFromConnection(connection);
    const repositories = createDatabaseRepositoryBundle(connection);
    const eventId = `work1522-${fixtureRun}-${randomUUID().slice(0, 8)}`;
    const snapshotAt = new Date().toISOString();
    const since = new Date(Date.parse(snapshotAt) - 60_000).toISOString();
    const until = new Date(Date.parse(snapshotAt) + 60_000).toISOString();
    const offer = (market: string, participant: string | null, line: number, over: number, under: number, source = '') => ({
      providerKey: 'sgo',
      providerEventId: eventId,
      providerMarketKey: market,
      providerParticipantId: participant,
      sportKey: 'NBA',
      line,
      overOdds: over,
      underOdds: under,
      devigMode: 'PAIRED' as const,
      isOpening: source === ':open',
      isClosing: source === ':close',
      snapshotAt,
      idempotencyKey: `sgo:${eventId}:${market}:${participant ?? 'all'}:${line}:${snapshotAt}:draftkings${source}`,
      bookmakerKey: 'draftkings',
    });
    const batch = [
      offer('points-all-game-ou', 'WORK1522_PLAYER_1_NBA', 27.5, -110, -112),
      offer('points-all-game-ou', 'WORK1522_PLAYER_1_NBA', 25.5, -125, 105, ':open'),
      offer('points-all-game-ou', 'WORK1522_PLAYER_1_NBA', 24.5, -130, 110, ':close'),
      offer('points-all-game-sp', null, -2.5, -112, -108),
      offer('points-all-game-sp', null, -1.5, -105, -115, ':open'),
    ];

    try {
      await repositories.providerOffers.upsertBatch(batch);
      const history = await client
        .from('provider_offer_history')
        .select('line')
        .eq('provider_event_id', eventId)
        .gte('snapshot_at', since)
        .lte('snapshot_at', until);
      assert.equal(history.error, null);
      assert.equal(history.data?.length, batch.length, 'history keeps the live, open and close prices');

      const read = await fetchCurrentEventOffers(client, eventId, since);
      assert.deepEqual(
        read.rows.map((row) => [row.provider_market_key, Number(row.line)]).sort(),
        [['points-all-game-ou', 27.5], ['points-all-game-sp', -2.5]],
      );
      const team = (participantId: string, role: string) => ({
        participantId, canonicalId: null, participantType: 'team' as const, displayName: participantId, role, teamId: null, teamName: null,
      });
      const spread = expandTeamSideOffers(read.rows, [team('home-team', 'home'), team('away-team', 'away')])
        .filter((row) => row.provider_market_key === 'points-all-game-sp')
        .map((row) => [row.teamSideParticipantId, Number(row.line), row.over_odds]);
      assert.deepEqual(spread, [['home-team', -2.5, -112], ['away-team', 2.5, -108]]);
      t.diagnostic(JSON.stringify({ eventId, historyRows: history.data?.length, currentRows: read.rows.length, spread }));
    } finally {
      const removedHistory = await client
        .from('provider_offer_history')
        .delete()
        .eq('provider_event_id', eventId)
        .gte('snapshot_at', since)
        .lte('snapshot_at', until);
      const removedCurrent = await client.from('provider_offer_current').delete().eq('provider_event_id', eventId);
      assert.equal(removedHistory.error, null, `history cleanup failed: ${removedHistory.error?.message}`);
      assert.equal(removedCurrent.error, null, `current cleanup failed: ${removedCurrent.error?.message}`);
    }
  },
);

interface BrowseOffer {
  providerMarketKey: string;
  providerParticipantId: string | null;
  participantId: string | null;
  participantName: string | null;
  snapshotAt: string;
  sportsbookId: string | null;
  line: number | null;
  overOdds: number | null;
  underOdds: number | null;
}
interface SavedQuote {
  providerKey: string;
  providerMarketKey: string;
  snapshotAt: string;
  marketTypeId: string | null;
  providerParticipantId: string | null;
  participantId: string | null;
  side: 'over' | 'under' | 'side';
  line: number;
  odds: number;
}

test(
  'WORK-2026122501 live: a capper finds a stored price, sees it refresh, saves it Track Only, and the saved pick matches its source row',
  { skip, timeout: 300_000 },
  async (t) => {
    const environment = loadEnvironment();
    const url = environment.SUPABASE_URL ?? '';
    assert.equal(process.env['CI'], 'true', 'writable proof runs through CI only');
    assert.ok(isApprovedLiveProofTarget(url, process.env), 'refusing any target other than approved staging or an opted-in disposable database');

    // The form's own functions, so the pick is built the way the browser builds it.
    const form = require('../../smart-form/lib/form-utils.ts') as {
      buildSubmissionPayload: (values: Record<string, unknown>, context: Record<string, unknown>) => Record<string, unknown>;
      mapOfferToFormMarketType: (offer: BrowseOffer) => string | null;
      resolveOfferMarketTypeId: (offer: BrowseOffer) => string | null;
      easternDateIso: (now: Date) => string;
    };
    const quotes = require('../../smart-form/lib/offer-quote.ts') as {
      buildOfferQuote: (offer: BrowseOffer, side: string) => SavedQuote;
      recheckOffer: (previous: BrowseOffer, side: string, offers: readonly BrowseOffer[]) => { kind: string; offer: BrowseOffer };
      describeOfferAge: (snapshotAt: string, now: number) => { stale: boolean };
    };

    const connection = createServiceRoleDatabaseConnectionConfig(environment);
    const client = createDatabaseClientFromConnection(connection);
    const repositories = createDatabaseRepositoryBundle(connection);
    const run = `work2501-${fixtureRun}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const externalId = `${run}-event`;
    const totalKey = 'points-all-game-ou';
    // SGO's spread key is points-all-game-sp. This run's own key keeps its alias row from
    // colliding with the real one; the "-sp" ending is what the reader acts on.
    const spreadKey = `${run}-game-sp`;
    const playerKey = `${run}-points-all-game-ou`;
    const now = Date.now();
    const firstSnapshot = new Date(now - 5 * 60_000).toISOString();
    const secondSnapshot = new Date(now - 60_000).toISOString();
    const windowStart = new Date(now - 10 * 60_000).toISOString();
    const windowEnd = new Date(now + 60_000).toISOString();
    const gameDate = form.easternDateIso(new Date(now));
    const names = { home: `Home ${run}`, away: `Away ${run}` };
    const eventName = `${names.away} @ ${names.home}`;
    // WORK-2026122509: production has players with no alias, and aliases holding only participant_id.
    const players = [
      { feedId: `${run}-no-alias`, displayName: `No Alias ${run}`, id: '', line: 27.5, side: 'over' },
      { feedId: `${run}-participant-only`, displayName: `Participant Only ${run}`, id: '', line: 18.5, side: 'under' },
    ];
    const participantIds: string[] = [];
    let eventId: string | null = null;

    const price = (key: string, line: number, over: number, under: number, snapshotAt: string, player: string | null = null) => ({
      providerKey: 'sgo',
      providerEventId: externalId,
      providerMarketKey: key,
      providerParticipantId: player,
      sportKey: 'NBA',
      line,
      overOdds: over,
      underOdds: under,
      devigMode: 'PAIRED' as const,
      isOpening: false,
      isClosing: false,
      snapshotAt,
      idempotencyKey: `sgo:${externalId}:${key}:${player ?? 'all'}:${line}:${snapshotAt}:draftkings`,
      bookmakerKey: 'draftkings',
    });

    try {
      const capper = await client.from('cappers').upsert({ id: run, display_name: `Proof capper ${run}`, active: true });
      assert.equal(capper.error, null);
      const alias = await client.from('provider_market_aliases').insert([
        { provider: 'sgo', provider_market_key: spreadKey, provider_display_name: 'Spread', market_type_id: 'spread' },
        { provider: 'sgo', provider_market_key: playerKey, provider_display_name: 'Points', market_type_id: 'player_points_ou' },
      ]);
      assert.equal(alias.error, null, `alias insert failed: ${alias.error?.message}`);
      const event = await repositories.events.upsertByExternalId({
        externalId,
        sportId: 'NBA',
        eventName,
        eventDate: gameDate,
        status: 'scheduled',
        metadata: { starts_at: new Date(now + 60 * 60_000).toISOString() },
      });
      eventId = event.id;
      for (const role of ['home', 'away'] as const) {
        const team = await repositories.participants.upsertByExternalId({
          externalId: `${run}-${role}`,
          displayName: names[role],
          participantType: 'team',
          sport: 'NBA',
          league: 'NBA',
          metadata: {},
        });
        participantIds.push(team.id);
        await repositories.eventParticipants.upsert({ eventId: event.id, participantId: team.id, role });
      }
      for (const player of players) {
        const saved = await repositories.participants.upsertByExternalId({
          externalId: player.feedId,
          displayName: player.displayName,
          participantType: 'player',
          sport: 'NBA',
          league: 'NBA',
          metadata: { team_external_id: `${run}-away` },
        });
        player.id = saved.id;
        participantIds.push(saved.id);
        await repositories.eventParticipants.upsert({ eventId: event.id, participantId: saved.id, role: 'competitor' });
      }
      const playerAlias = await client.from('provider_entity_aliases').insert({
        provider: 'sgo',
        entity_kind: 'player',
        provider_entity_key: players[1]!.feedId,
        provider_display_name: players[1]!.displayName,
        participant_id: players[1]!.id,
      });
      assert.equal(playerAlias.error, null, `player alias insert failed: ${playerAlias.error?.message}`);

      // ---- Find: today's game, its teams and its prices.
      await repositories.providerOffers.upsertBatch([
        price(totalKey, 224.5, -110, -112, firstSnapshot),
        price(spreadKey, -2.5, -112, -108, firstSnapshot),
      ]);
      const matchups = await repositories.referenceData.listMatchups('NBA', gameDate);
      const matchup = matchups.find((row) => row.eventId === event.id);
      assert.deepEqual(matchup?.teams.map((team) => team.displayName).sort(), [names.away, names.home]);

      const browse = async () => {
        const result = await repositories.referenceData.getEventBrowse(event.id);
        assert.ok(result);
        assert.equal(result.offersState?.status, 'fresh');
        return result;
      };
      const pickOffer = (offers: readonly BrowseOffer[], market: string, participantId: string | null) => {
        const found = offers.filter(
          (offer) => form.mapOfferToFormMarketType(offer) === market && offer.participantId === participantId,
        );
        assert.equal(found.length, 1, `exactly one ${market} price for ${participantId ?? 'the game'}`);
        return found[0]!;
      };
      const first = await browse();
      const firstTotal = pickOffer(first.offers, 'total', null);
      assert.deepEqual([firstTotal.line, firstTotal.overOdds], [224.5, -110]);

      // ---- Refresh: the source moves, and the form's re-check says so.
      await repositories.providerOffers.upsertBatch([
        price(totalKey, 225.5, -105, -115, secondSnapshot),
        price(spreadKey, -3.5, -110, -110, secondSnapshot),
        ...players.map((player) => price(playerKey, player.line, -115, -105, secondSnapshot, player.feedId)),
      ]);
      // WORK-2026122507: a busy game. These prices share the players' snapshot and sort ahead
      // of them, so both players' prices are past the first page.
      const crowd = Array.from({ length: MULTI_PAGE_CURRENT_ROWS }, (_, i) =>
        price(playerKey, 9.5, -110, -110, secondSnapshot, `${run}-crowd-${String(i).padStart(4, '0')}`));
      for (let offset = 0; offset < crowd.length; offset += INSERT_CHUNK) {
        await repositories.providerOffers.upsertBatch(crowd.slice(offset, offset + INSERT_CHUNK));
      }
      const firstPage = await client
        .from('provider_offer_current')
        .select('provider_participant_id, snapshot_at')
        .eq('provider_event_id', externalId)
        .not('provider_participant_id', 'is', null)
        .order('identity_key', { ascending: true })
        .limit(1000);
      assert.equal(firstPage.error, null);
      assert.ok((firstPage.data?.length ?? 0) > 0 && (firstPage.data?.length ?? 0) <= 1000);
      assert.equal(new Set(firstPage.data?.map((row) => Date.parse(row.snapshot_at))).size, 1, 'the page is one snapshot');
      const onFirstPage = new Set(firstPage.data?.map((row) => row.provider_participant_id));
      for (const player of players) {
        assert.equal(onFirstPage.has(player.feedId), false, `${player.displayName} must be past the first page`);
      }
      const second = await browse();
      assert.equal(second.offersState?.truncated, false);
      assert.equal(
        second.offers.filter((offer) => offer.providerParticipantId !== null).length,
        MULTI_PAGE_CURRENT_ROWS + players.length,
      );
      const recheck = quotes.recheckOffer(firstTotal, 'over', second.offers);
      assert.equal(recheck.kind, 'moved');
      assert.deepEqual([recheck.offer.line, recheck.offer.overOdds], [225.5, -105]);
      assert.equal(quotes.describeOfferAge(recheck.offer.snapshotAt, Date.now()).stale, false);

      // ---- Submit Track Only, then compare the stored pick with the stored price.
      const side = (role: 'home' | 'away') => {
        const row = second.participants.find((participant) => participant.role === role);
        assert.ok(row);
        return { participantId: row.canonicalId ?? row.participantId, displayName: row.displayName, participantType: 'team', teamId: null };
      };
      const away = side('away');
      // Each player price names its own player, and only that player.
      const playerCases = players.map((player) => {
        const priced = second.offers.filter((offer) => offer.providerParticipantId === player.feedId);
        assert.deepEqual(
          priced.map((offer) => [offer.participantId, offer.participantName, offer.line]),
          [[player.id, player.displayName, player.line]],
        );
        return {
          market: 'player-prop',
          offer: pickOffer(second.offers, 'player-prop', player.id),
          side: player.side,
          team: away,
          player: { participantId: player.id, displayName: player.displayName, participantType: 'player', teamId: away.participantId },
          canonical: 'player_points_ou',
        };
      });
      const cases = [
        { market: 'total', offer: recheck.offer, side: 'over', team: null, player: null, canonical: 'game_total_ou' },
        { market: 'spread', offer: pickOffer(second.offers, 'spread', away.participantId), side: 'side', team: away, player: null, canonical: 'spread' },
        ...playerCases,
      ];
      const proven = [];
      for (const item of cases) {
        const { offer, team, player } = item;
        const quote = quotes.buildOfferQuote(offer, item.side);
        const payload = form.buildSubmissionPayload(
          {
            sport: 'NBA',
            marketType: item.market,
            eventName,
            gameDate,
            capper: run,
            units: 1,
            capperConviction: 7,
            trackOnly: true,
            line: offer.line,
            odds: quote.odds,
            sportsbook: offer.sportsbookId ?? '',
            ...(team ? { team: team.displayName } : {}),
            ...(item.side === 'side' ? {} : { direction: item.side }),
            ...(player ? { playerName: player.displayName, statType: 'Points' } : {}),
          },
          {
            submissionMode: 'live-offer',
            eventId: event.id,
            teamId: team?.participantId ?? null,
            playerId: player?.participantId ?? null,
            canonicalMarketTypeId: form.resolveOfferMarketTypeId(offer),
            sportsbookId: offer.sportsbookId,
            selectedOffer: quote,
            distributionMode: 'track-only',
            participantResolution: {
              resolution: 'canonical',
              sportId: 'NBA',
              eventId: event.id,
              eventName,
              away,
              home: side('home'),
              team,
              player,
            },
          },
        );
        const response = await handleSubmitPick(
          { body: payload, auth: { role: 'capper', capperId: run, identity: run } },
          repositories,
        );
        assert.equal(response.status, 201, JSON.stringify(response.body));
        assert.ok(response.body.ok);
        if (!response.body.ok) return;
        const pickId = response.body.data.pickId;

        const saved = await client.from('picks').select('source,capper_id,market,line,odds,metadata').eq('id', pickId).single();
        assert.equal(saved.error, null);
        const pick = saved.data!;
        const metadata = pick.metadata as Record<string, unknown>;
        const stored = metadata['selectedOffer'] as SavedQuote;
        assert.equal(pick.source, 'smart-form');
        assert.equal(pick.capper_id, run);
        assert.equal(metadata['distributionMode'], 'track-only');
        assert.equal(metadata['eventId'], event.id);
        assert.deepEqual(metadata['manualOverrideFields'], [], 'nothing was typed over the quoted price');
        assert.equal(stored.marketTypeId, item.canonical);
        assert.equal(metadata['playerId'], player?.participantId ?? null);
        assert.equal(stored.participantId, player?.participantId ?? team?.participantId ?? null);

        const history = client
          .from('provider_offer_history')
          .select('line,over_odds,under_odds,bookmaker_key')
          .eq('provider_key', stored.providerKey)
          .eq('provider_event_id', externalId)
          .eq('provider_market_key', stored.providerMarketKey)
          .eq('snapshot_at', stored.snapshotAt);
        const source = await (stored.providerParticipantId
          ? history.eq('provider_participant_id', stored.providerParticipantId)
          : history.is('provider_participant_id', null));
        assert.equal(source.error, null);
        assert.equal(source.data?.length, 1, 'the saved quote names exactly one stored source price');
        const row = source.data![0]!;
        // A spread is stored from the home side, so the away team's line is its negative.
        const expected = item.market === 'spread'
          ? { line: -Number(row.line), odds: Number(row.under_odds) }
          : { line: Number(row.line), odds: Number(item.side === 'under' ? row.under_odds : row.over_odds) };
        assert.deepEqual({ line: Number(stored.line), odds: Number(stored.odds) }, expected);
        assert.deepEqual({ line: Number(pick.line), odds: Number(pick.odds) }, expected);

        const outbox = await client.from('distribution_outbox').select('id').eq('pick_id', pickId);
        assert.equal(outbox.error, null);
        assert.equal(outbox.data?.length, 0, 'a Track Only pick queues no delivery');
        proven.push({ pickId, market: pick.market, player: player?.displayName ?? null, ...expected, snapshotAt: stored.snapshotAt });
      }
      t.diagnostic(JSON.stringify({ run, playerPrices: MULTI_PAGE_CURRENT_ROWS + players.length, proven }));
    } finally {
      // Picks stay, like every other live proof. Everything a capper could browse is removed.
      const cleanup = [
        await client
          .from('provider_offer_history')
          .delete()
          .eq('provider_event_id', externalId)
          .gte('snapshot_at', windowStart)
          .lte('snapshot_at', windowEnd),
        await client.from('provider_offer_current').delete().eq('provider_event_id', externalId),
        await client.from('provider_market_aliases').delete().in('provider_market_key', [spreadKey, playerKey]),
        ...(eventId
          ? [
              await client.from('event_participants').delete().eq('event_id', eventId),
              await client.from('events').delete().eq('id', eventId),
            ]
          : []),
        // The player's alias goes with the player (ON DELETE CASCADE).
        ...(participantIds.length > 0 ? [await client.from('participants').delete().in('id', participantIds)] : []),
      ];
      for (const removed of cleanup) assert.equal(removed.error, null, `cleanup failed: ${removed.error?.message}`);
    }
  },
);

test(
  'WORK-2026122591 live: each fighter has a price, and a listed or unlisted fight saves Track Only',
  { skip, timeout: 120_000 },
  async () => {
    const environment = loadEnvironment();
    assert.equal(process.env['CI'], 'true', 'writable proof runs through CI only');
    assert.ok(
      isApprovedLiveProofTarget(environment.SUPABASE_URL ?? '', process.env),
      'refusing any target other than approved staging or an opted-in disposable database',
    );
    const form = require('../../smart-form/lib/form-utils.ts') as {
      buildSubmissionPayload: (values: Record<string, unknown>, context: Record<string, unknown>) => Record<string, unknown>;
      easternDateIso: (now: Date) => string;
    };
    const quotes = require('../../smart-form/lib/offer-quote.ts') as {
      buildOfferQuote: (offer: BrowseOffer, side: string) => SavedQuote;
    };
    const connection = createServiceRoleDatabaseConnectionConfig(environment);
    const client = createDatabaseClientFromConnection(connection);
    const repositories = createDatabaseRepositoryBundle(connection);
    const run = `work2591-${fixtureRun}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const externalId = `${run}-event`;
    const now = Date.now();
    const snapshotAt = new Date(now - 60_000).toISOString();
    const gameDate = form.easternDateIso(new Date(now));
    const eventName = `Away ${run} @ Home ${run}`;
    const participantIds: string[] = [];
    let eventId: string | null = null;

    try {
      const capper = await client.from('cappers').upsert({ id: run, display_name: `Proof capper ${run}`, active: true });
      assert.equal(capper.error, null);
      const event = await repositories.events.upsertByExternalId({
        externalId,
        sportId: 'MMA',
        eventName,
        eventDate: gameDate,
        status: 'scheduled',
        metadata: { starts_at: new Date(now + 60 * 60_000).toISOString() },
      });
      eventId = event.id;
      const saveFighter = async (name: string) => {
        const displayName = `${name} ${run}`;
        const { id } = await repositories.participants.upsertByExternalId({
          externalId: `${run}-${name.toLowerCase()}`,
          displayName,
          participantType: 'player',
          sport: 'MMA',
          league: 'UFC',
          metadata: {},
        });
        participantIds.push(id);
        return { participantId: id, displayName, participantType: 'player', teamId: null };
      };
      const home = await saveFighter('Home');
      const away = await saveFighter('Away');
      const unlisted = await saveFighter('Unlisted');
      await repositories.eventParticipants.upsert({ eventId: event.id, participantId: home.participantId, role: 'home' });
      await repositories.eventParticipants.upsert({ eventId: event.id, participantId: away.participantId, role: 'away' });
      await repositories.providerOffers.upsertBatch([
        {
          providerKey: 'sgo',
          providerEventId: externalId,
          providerMarketKey: 'points-all-game-ml',
          providerParticipantId: null,
          sportKey: 'UFC',
          line: null,
          overOdds: -150,
          underOdds: 130,
          devigMode: 'PAIRED',
          isOpening: false,
          isClosing: false,
          snapshotAt,
          idempotencyKey: `sgo:${externalId}:ml:${snapshotAt}:draftkings`,
          bookmakerKey: 'draftkings',
        },
      ]);

      const browsed = await repositories.referenceData.getEventBrowse(event.id);
      assert.deepEqual(
        browsed?.offers.map((offer) => [offer.participantId, offer.overOdds]).sort((a, b) => Number(a[1]) - Number(b[1])),
        [[home.participantId, -150], [away.participantId, 130]],
      );

      const save = async (picked: typeof home, opponent: typeof home, listed: boolean) => {
        const fightName = listed ? eventName : `${picked.displayName} @ ${opponent.displayName}`;
        const offer = listed ? browsed?.offers.find((row) => row.participantId === picked.participantId) : undefined;
        const quote = offer ? quotes.buildOfferQuote(offer, 'side') : null;
        const payload = form.buildSubmissionPayload(
          {
            sport: 'MMA',
            marketType: 'moneyline',
            eventName: fightName,
            gameDate,
            capper: run,
            units: 1,
            capperConviction: 7,
            trackOnly: true,
            odds: quote?.odds ?? 120,
            sportsbook: 'draftkings',
            team: picked.displayName,
            playerName: '',
          },
          {
            submissionMode: quote ? 'live-offer' : 'manual',
            eventId: listed ? event.id : null,
            teamId: picked.participantId,
            playerId: null,
            pickedSideIsPlayer: true,
            canonicalMarketTypeId: 'moneyline',
            sportsbookId: 'draftkings',
            selectedOffer: quote,
            distributionMode: 'track-only',
            participantResolution: {
              resolution: 'canonical',
              sportId: 'MMA',
              eventId: listed ? event.id : null,
              eventName: fightName,
              away: listed ? away : picked,
              home: listed ? home : opponent,
              team: null,
              player: picked,
            },
          },
        );
        const response = await handleSubmitPick(
          { body: payload, auth: { role: 'capper', capperId: run, identity: run } },
          repositories,
        );
        assert.equal(response.status, 201, JSON.stringify(response.body));
        assert.ok(response.body.ok);
        if (!response.body.ok) return;
        const saved = await client.from('picks').select('selection,odds,metadata').eq('id', response.body.data.pickId).single();
        assert.equal(saved.error, null);
        const metadata = saved.data!.metadata as Record<string, unknown>;
        assert.equal(saved.data!.selection, picked.displayName);
        assert.equal(Number(saved.data!.odds), quote?.odds ?? 120);
        assert.equal(metadata['participantId'], picked.participantId);
        assert.equal(metadata['teamId'] ?? null, null, 'a fighter is never saved as a team');
        const outbox = await client.from('distribution_outbox').select('id').eq('pick_id', response.body.data.pickId);
        assert.equal(outbox.error, null);
        assert.equal(outbox.data?.length, 0, 'a Track Only pick queues no delivery');
      };
      await save(away, home, true);
      await save(unlisted, home, false);

      // WORK-2026122842: once the event is over, its minute-old price is no longer a current one.
      const finished = await client.from('events').update({ status: 'completed' }).eq('id', event.id);
      assert.equal(finished.error, null);
      const afterEnd = await repositories.referenceData.getEventBrowse(event.id);
      assert.deepEqual(afterEnd?.offers, [], 'a finished event shows no current price');
      assert.equal(browsed?.offersState?.status, 'fresh');
      assert.equal(afterEnd?.offersState?.status, 'stale');
    } finally {
      // Picks stay, like every other live proof. Everything a capper could browse is removed.
      const cleanup = [
        await client
          .from('provider_offer_history')
          .delete()
          .eq('provider_event_id', externalId)
          .gte('snapshot_at', new Date(now - 10 * 60_000).toISOString())
          .lte('snapshot_at', new Date(now + 60_000).toISOString()),
        await client.from('provider_offer_current').delete().eq('provider_event_id', externalId),
        ...(eventId
          ? [
              await client.from('event_participants').delete().eq('event_id', eventId),
              await client.from('events').delete().eq('id', eventId),
            ]
          : []),
        ...(participantIds.length > 0 ? [await client.from('participants').delete().in('id', participantIds)] : []),
      ];
      for (const removed of cleanup) assert.equal(removed.error, null, `cleanup failed: ${removed.error?.message}`);
    }
  },
);
