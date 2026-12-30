import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryIngestorRepositoryBundle, type IngestorRepositoryBundle } from '@unit-talk/db';
import { ENTITY_BATCH_SIZE, resolveSgoEntities } from './entity-resolver.js';
import type { SGOResolvedEvent } from './sgo-fetcher.js';

/*
 * UTV2-1298 — entity resolution is the dominant cost behind the 240s MLB odds-path
 * wall-clock (~1,700 sequential PostgREST upserts on a heavy slate). Player entity
 * resolution is now bounded-concurrency parallel. These tests prove: all expected
 * writes still happen (no missing/duplicate links), the concurrency cap is honored,
 * the sequential fallback is reversible, and errors fail closed deterministically.
 */

function makeEvent(id: string, playerIds: string[]): SGOResolvedEvent {
  return {
    providerEventId: id,
    leagueKey: 'MLB',
    sportKey: 'MLB',
    eventName: `Event ${id}`,
    startsAt: '2026-06-23T18:00:00.000Z',
    status: null,
    venue: null,
    broadcast: null,
    teams: { home: null, away: null },
    players: playerIds.map((playerId) => ({
      playerId,
      teamId: null,
      displayName: playerId.toUpperCase(),
      firstName: null,
      lastName: null,
    })),
    providerParticipantIds: [],
  };
}

interface Recorder {
  eventUpserts: string[];
  participantUpserts: string[];
  eventParticipantLinks: Array<{ eventId: string; participantId: string }>;
  maxInFlight: number;
}

function makeRepositories(
  recorder: Recorder,
  hooks: { failOnPlayer?: string } = {},
): Pick<IngestorRepositoryBundle, 'events' | 'eventParticipants' | 'participants'> {
  let inFlight = 0;
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  const repositories = {
    events: {
      async upsertByExternalId(input: { externalId: string }) {
        recorder.eventUpserts.push(input.externalId);
        return { id: `event-${input.externalId}` };
      },
    },
    participants: {
      // All of a batch or none of it, as in the database.
      async upsertManyByExternalId(inputs: Array<{ externalId: string }>) {
        inFlight += 1;
        recorder.maxInFlight = Math.max(recorder.maxInFlight, inFlight);
        await tick();
        try {
          const ids = inputs.map((input) => input.externalId);
          if (hooks.failOnPlayer && ids.includes(hooks.failOnPlayer)) {
            throw new Error(`upsert failed for ${hooks.failOnPlayer}`);
          }
          recorder.participantUpserts.push(...ids);
          return ids.map((id) => ({ id: `participant-${id}` }));
        } finally {
          inFlight -= 1;
        }
      },
      async listByType() {
        return [];
      },
    },
    eventParticipants: {
      async upsertMany(inputs: Array<{ eventId: string; participantId: string }>) {
        for (const { eventId, participantId } of inputs) {
          recorder.eventParticipantLinks.push({ eventId, participantId });
        }
        return inputs.map((input) => ({ id: `${input.eventId}:${input.participantId}` }));
      },
    },
  };
  return repositories as unknown as Pick<
    IngestorRepositoryBundle,
    'events' | 'eventParticipants' | 'participants'
  >;
}

function emptyRecorder(): Recorder {
  return {
    eventUpserts: [],
    participantUpserts: [],
    eventParticipantLinks: [],
    maxInFlight: 0,
  };
}

test('bounded concurrency preserves all entity + event-participant writes with no duplicates', async () => {
  const recorder = emptyRecorder();
  const events = [
    makeEvent('e1', ['p1', 'p2', 'p3']),
    makeEvent('e2', ['p4', 'p5']),
  ];
  const summary = await resolveSgoEntities(events, makeRepositories(recorder), {
    concurrency: 4,
  });

  assert.deepEqual(recorder.eventUpserts.sort(), ['e1', 'e2']);
  assert.deepEqual(recorder.participantUpserts.sort(), ['p1', 'p2', 'p3', 'p4', 'p5']);
  // Exactly one event-participant link per player, mapped to the correct event.
  assert.equal(recorder.eventParticipantLinks.length, 5);
  const links = recorder.eventParticipantLinks
    .map((l) => `${l.eventId}->${l.participantId}`)
    .sort();
  assert.deepEqual(links, [
    'event-e1->participant-p1',
    'event-e1->participant-p2',
    'event-e1->participant-p3',
    'event-e2->participant-p4',
    'event-e2->participant-p5',
  ]);
  // No duplicate links.
  assert.equal(new Set(links).size, links.length);
  assert.equal(summary.resolvedEventsCount, 2);
  assert.equal(summary.resolvedParticipantsCount, 5);
  assert.ok(summary.timings, 'timings must be present when resolution runs');
  assert.equal(summary.timings?.players, 5);
  assert.equal(summary.timings?.eventParticipants, 5);
  assert.equal(summary.timings?.errors, 0);
  assert.equal(summary.timings?.transientRetryCount, 0);
});

test('concurrency cap is honored', async () => {
  const recorder = emptyRecorder();
  const events = [makeEvent('e1', Array.from({ length: 200 }, (_u, i) => `p${i}`))];
  const summary = await resolveSgoEntities(events, makeRepositories(recorder), {
    concurrency: 3,
  });
  assert.ok(recorder.maxInFlight <= 3, `max in-flight ${recorder.maxInFlight} exceeded cap 3`);
  assert.ok(recorder.maxInFlight >= 2, 'should run players concurrently above 1');
  assert.equal(summary.timings?.concurrency, 3);
  assert.equal(recorder.participantUpserts.length, 200);
});

test('sequential fallback via env flag is reversible (overrides concurrency option)', async () => {
  const recorder = emptyRecorder();
  const events = [makeEvent('e1', Array.from({ length: 200 }, (_u, i) => `p${i}`))];
  const prev = process.env.UNIT_TALK_INGESTOR_ENTITY_RESOLUTION_SEQUENTIAL;
  process.env.UNIT_TALK_INGESTOR_ENTITY_RESOLUTION_SEQUENTIAL = 'true';
  try {
    const summary = await resolveSgoEntities(events, makeRepositories(recorder), {
      concurrency: 8,
    });
    assert.equal(recorder.maxInFlight, 1, 'sequential flag must force one-at-a-time');
    assert.equal(summary.timings?.concurrency, 1);
  } finally {
    if (prev === undefined) {
      delete process.env.UNIT_TALK_INGESTOR_ENTITY_RESOLUTION_SEQUENTIAL;
    } else {
      process.env.UNIT_TALK_INGESTOR_ENTITY_RESOLUTION_SEQUENTIAL = prev;
    }
  }
});

test('a failed entity write fails closed (rejects) and does not dispatch all players', async () => {
  const recorder = emptyRecorder();
  const events = [makeEvent('e1', Array.from({ length: 300 }, (_u, i) => `p${i}`))];
  await assert.rejects(
    resolveSgoEntities(events, makeRepositories(recorder, { failOnPlayer: 'p1' }), {
      concurrency: 2,
    }),
    /upsert failed for p1/,
  );
  // The successful participant writes must not include the full slate (early stop).
  assert.ok(
    recorder.participantUpserts.length < 300,
    `expected fail-closed early stop, wrote ${recorder.participantUpserts.length}/300`,
  );
});

/*
 * UTV2-1373 — transient statement-timeout retry on participant upserts.
 * Tests use a call-count-per-player map so the mock can succeed on attempt N.
 */

interface RetryRecorder extends Recorder {
  callCountByPlayer: Map<string, number>;
}

function emptyRetryRecorder(): RetryRecorder {
  return { ...emptyRecorder(), callCountByPlayer: new Map() };
}

/**
 * Extended mock that supports per-player transient failure (fail first N attempts, then succeed)
 * and permanent failure by player ID.
 */
function makeRetryRepositories(
  recorder: RetryRecorder,
  hooks: {
    /** Player IDs that should timeout on first attempt but succeed from attempt 2 onward. */
    transientFailPlayers?: string[];
    /** Player ID that always throws a timeout — exhausts budget. */
    permanentTimeoutPlayer?: string;
    /** Player ID that throws a non-retryable (non-timeout) error. */
    nonRetryableFailPlayer?: string;
  } = {},
): Pick<IngestorRepositoryBundle, 'events' | 'eventParticipants' | 'participants'> {
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  const repositories = {
    events: {
      async upsertByExternalId(input: { externalId: string }) {
        recorder.eventUpserts.push(input.externalId);
        return { id: `event-${input.externalId}` };
      },
    },
    participants: {
      // All of a batch or none of it, as in the database.
      async upsertManyByExternalId(inputs: Array<{ externalId: string }>) {
        const ids = inputs.map((input) => input.externalId);
        for (const id of ids) {
          recorder.callCountByPlayer.set(id, (recorder.callCountByPlayer.get(id) ?? 0) + 1);
        }
        await tick();
        if (ids.some((id) => hooks.permanentTimeoutPlayer === id)) {
          throw new Error('canceling statement due to statement timeout');
        }
        if (ids.some((id) => hooks.nonRetryableFailPlayer === id)) {
          throw new Error('permission denied for table participants');
        }
        if (
          ids.some(
            (id) =>
              hooks.transientFailPlayers?.includes(id) &&
              recorder.callCountByPlayer.get(id) === 1,
          )
        ) {
          throw new Error('statement timeout');
        }
        recorder.participantUpserts.push(...ids);
        return ids.map((id) => ({ id: `participant-${id}` }));
      },
      async listByType() {
        return [];
      },
    },
    eventParticipants: {
      async upsertMany(inputs: Array<{ eventId: string; participantId: string }>) {
        for (const { eventId, participantId } of inputs) {
          recorder.eventParticipantLinks.push({ eventId, participantId });
        }
        return inputs.map((input) => ({ id: `${input.eventId}:${input.participantId}` }));
      },
    },
  };
  return repositories as unknown as Pick<
    IngestorRepositoryBundle,
    'events' | 'eventParticipants' | 'participants'
  >;
}

test('transient timeout is retried and cycle completes; transientRetryCount is incremented', async () => {
  const recorder = emptyRetryRecorder();
  const events = [makeEvent('e1', ['p1', 'p2', 'p3'])];
  const summary = await resolveSgoEntities(
    events,
    makeRetryRepositories(recorder, { transientFailPlayers: ['p1', 'p3'] }),
    { concurrency: 1, upsertAttempts: 3 },
  );
  // All three players resolved despite two transient failures.
  assert.deepEqual(recorder.participantUpserts.sort(), ['p1', 'p2', 'p3']);
  assert.equal(summary.timings?.players, 3);
  // One batch, tried twice.
  assert.equal(recorder.callCountByPlayer.get('p1'), 2, 'p1 should have been called twice');
  assert.equal(recorder.callCountByPlayer.get('p3'), 2, 'p3 should have been called twice');
  assert.equal(summary.timings?.transientRetryCount, 1, 'one successful retry recorded');
  assert.equal(summary.timings?.errors, 0, 'recovered retries must NOT count as errors');
});

test('budget exhausted on permanent timeout: cycle fails closed', async () => {
  const recorder = emptyRetryRecorder();
  const events = [makeEvent('e1', ['p1', 'p2'])];
  await assert.rejects(
    resolveSgoEntities(
      events,
      makeRetryRepositories(recorder, { permanentTimeoutPlayer: 'p1' }),
      { concurrency: 1, upsertAttempts: 3 },
    ),
    /statement timeout/,
  );
  // p1 must have been attempted 3 times (budget exhausted) before fail-closed rejection.
  assert.equal(recorder.callCountByPlayer.get('p1'), 3, 'all 3 attempts must have fired');
});

test('non-retryable error is not retried and propagates immediately', async () => {
  const recorder = emptyRetryRecorder();
  const events = [makeEvent('e1', ['p1'])];
  await assert.rejects(
    resolveSgoEntities(
      events,
      makeRetryRepositories(recorder, { nonRetryableFailPlayer: 'p1' }),
      { concurrency: 1, upsertAttempts: 3 },
    ),
    /permission denied/,
  );
  assert.equal(recorder.callCountByPlayer.get('p1'), 1, 'non-retryable must not use retry budget');
});

test('upsertAttempts=1 disables retry (matches today behavior)', async () => {
  const recorder = emptyRetryRecorder();
  const events = [makeEvent('e1', ['p1', 'p2'])];
  await assert.rejects(
    resolveSgoEntities(
      events,
      makeRetryRepositories(recorder, { transientFailPlayers: ['p1'] }),
      { concurrency: 1, upsertAttempts: 1 },
    ),
    /statement timeout/,
  );
  assert.equal(recorder.callCountByPlayer.get('p1'), 1, 'no retry when attempts=1');
});

/*
 * WORK-2026121512: teams are linked by the feed's own id, never by how a name ends.
 */

async function linkedTeams(
  catalog: Array<{ id: string; display_name: string; external_id: string | null }>,
  home: { teamId: string | null; displayName: string },
) {
  const links: string[] = [];
  const repositories = {
    events: { upsertByExternalId: async () => ({ id: 'event-1' }) },
    participants: { listByType: async () => catalog },
    eventParticipants: {
      upsert: async (input: { participantId: string }) => links.push(input.participantId),
    },
  } as unknown as Parameters<typeof resolveSgoEntities>[1];
  const event = makeEvent('e1', []);
  event.teams.home = { abbreviation: null, city: null, ...home };
  const summary = await resolveSgoEntities([event], repositories);
  return { links, unmatched: summary.timings?.teamLinksUnmatched };
}

const NETS = { id: 'nets', display_name: 'Nets', external_id: 'BROOKLYN_NETS_NBA' };
const HORNETS = { id: 'hornets', display_name: 'Hornets', external_id: 'CHARLOTTE_HORNETS_NBA' };
const SIXERS = { id: 'sixers', display_name: 'Sixers', external_id: 'PHILADELPHIA_76ERS_NBA' };

test('WORK-2026121512: a team links by feed id although the names share nothing', async () => {
  const result = await linkedTeams([NETS, HORNETS, SIXERS], {
    teamId: 'PHILADELPHIA_76ERS_NBA',
    displayName: 'Philadelphia 76ers',
  });
  assert.deepEqual(result, { links: ['sixers'], unmatched: 0 });
});

test('WORK-2026121512: the Hornets link correctly in either load order', async () => {
  const feedTeam = { teamId: 'CHARLOTTE_HORNETS_NBA', displayName: 'Charlotte Hornets' };
  for (const catalog of [[HORNETS, NETS], [NETS, HORNETS]]) {
    assert.deepEqual((await linkedTeams(catalog, feedTeam)).links, ['hornets']);
  }
});

test('WORK-2026121512: no single id match means no link, and it is counted', async () => {
  for (const [catalog, teamId] of [
    [[NETS], 'CHARLOTTE_HORNETS_NBA'],
    [[HORNETS], null],
    [[{ ...HORNETS, external_id: null }], null],
    [[HORNETS, { ...HORNETS, id: 'copy' }], 'CHARLOTTE_HORNETS_NBA'],
  ] as const) {
    const result = await linkedTeams([...catalog], { teamId, displayName: 'Hornets' });
    assert.deepEqual(result, { links: [], unmatched: 1 });
  }
});

test('WORK-2026121527: a timed-out cycle stops before the next game and the next batch of players', async () => {
  const players = Array.from({ length: ENTITY_BATCH_SIZE + 1 }, (_u, i) => `p${i}`);
  const stopAfter = async (upsert: 'event' | 'player') => {
    const controller = new AbortController();
    const recorder: Recorder = {
      eventUpserts: [], participantUpserts: [], eventParticipantLinks: [], maxInFlight: 0,
    };
    const repositories = makeRepositories(recorder);
    const target = upsert === 'event' ? repositories.eventParticipants : repositories.participants;
    const method = upsert === 'event' ? 'upsertMany' : 'upsertManyByExternalId';
    const original = Reflect.get(target, method) as (input: unknown) => Promise<unknown>;
    Reflect.set(target, method, async (input: unknown) => {
      controller.abort(new Error('timed out'));
      return original.call(target, input);
    });
    await assert.rejects(
      resolveSgoEntities(
        [makeEvent('E1', upsert === 'event' ? players.slice(0, 1) : players), makeEvent('E2', [])],
        repositories,
        { concurrency: 1, signal: controller.signal },
      ),
      /timed out/,
    );
    return recorder;
  };
  assert.deepEqual((await stopAfter('event')).eventUpserts, ['E1']);
  const stopped = await stopAfter('player');
  assert.deepEqual(stopped.participantUpserts, players.slice(0, ENTITY_BATCH_SIZE));
  assert.deepEqual(stopped.eventParticipantLinks, []);
});

test('WORK-2026121527: a cycle that times out while saving a game saves none of its players', async () => {
  const controller = new AbortController();
  const recorder = emptyRecorder();
  const repositories = makeRepositories(recorder);
  const upsertEvent = repositories.events.upsertByExternalId;
  repositories.events.upsertByExternalId = async (input) => {
    controller.abort(new Error('timed out'));
    return upsertEvent(input);
  };
  await assert.rejects(
    resolveSgoEntities([makeEvent('E1', ['a'])], repositories, { signal: controller.signal }),
    /timed out/,
  );
  assert.deepEqual(recorder.eventUpserts, ['E1']);
  assert.deepEqual(recorder.participantUpserts, []);
});

test('WORK-2026122844: a late live reply never moves the start back, and a newer one still moves it', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const EARLY = '2026-06-23T18:00:00.000Z';
  const LATE = '2026-06-24T23:00:00.000Z';
  const reply = async (snapshotAt: string, startsAt: string, status: object | null = null, historical = false) => {
    await resolveSgoEntities(
      [{ ...makeEvent('E1', []), startsAt, status: status as SGOResolvedEvent['status'] }],
      repositories,
      { snapshotAt, historical },
    );
    const row = await repositories.events.findByExternalId('E1');
    return [(row?.metadata as Record<string, unknown>)['starts_at'], row?.event_date, row?.status];
  };
  const final = { started: true, finalized: true };

  assert.deepEqual(await reply('2026-06-23T10:00:00.000Z', EARLY), [EARLY, '2026-06-23', 'scheduled']);
  // Postponed a day, then put back: each newer reply is believed.
  assert.deepEqual(await reply('2026-06-23T11:00:00.000Z', LATE), [LATE, '2026-06-24', 'scheduled']);
  assert.deepEqual(await reply('2026-06-23T12:00:00.000Z', EARLY), [EARLY, '2026-06-23', 'scheduled']);
  assert.deepEqual(await reply('2026-06-23T13:00:00.000Z', LATE), [LATE, '2026-06-24', 'scheduled']);

  assert.deepEqual(await reply('2026-06-23T12:30:00.000Z', EARLY), [LATE, '2026-06-24', 'scheduled'], 'late');
  assert.deepEqual(await reply('2026-06-23T12:30:00.000Z', EARLY, final), [LATE, '2026-06-24', 'completed'], 'a late final');
  // The results read in the same cycle carry the same time.
  assert.deepEqual(await reply('2026-06-23T13:00:00.000Z', EARLY), [EARLY, '2026-06-23', 'completed'], 'the same cycle');
  // A backfill asks again now, whatever day it asks about.
  assert.deepEqual(await reply('2026-06-20T00:00:00.000Z', LATE, null, true), [LATE, '2026-06-24', 'completed'], 'a backfill');
});
