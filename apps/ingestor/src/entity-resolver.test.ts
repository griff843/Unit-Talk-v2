import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryIngestorRepositoryBundle, type IngestorRepositoryBundle } from '@unit-talk/db';
import { ENTITY_BATCH_SIZE, resolveSgoEntities } from './entity-resolver.js';
import { ingestLeague } from './ingest-league.js';
import { parseConfiguredLeagues, runIngestorCycles } from './ingestor-runner.js';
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
    const target = upsert === 'event' ? repositories.events : repositories.participants;
    const method = upsert === 'event' ? 'upsertByExternalId' : 'upsertManyByExternalId';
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

test('games are saved several at a time, within the cap, and sequentially when asked', async () => {
  const run = async (concurrency: number) => {
    const recorder = emptyRecorder();
    const repositories = makeRepositories(recorder);
    const save = repositories.events.upsertByExternalId.bind(repositories.events);
    let inFlight = 0;
    let most = 0;
    repositories.events.upsertByExternalId = async (input) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      return save(input);
    };
    const events = Array.from({ length: 20 }, (_u, i) => makeEvent(`e${i}`, [`p${i}`]));
    const summary = await resolveSgoEntities(events, repositories, { concurrency });
    assert.equal(summary.resolvedEventsCount, 20);
    assert.equal(summary.timings?.events, 20);
    assert.deepEqual(
      recorder.eventParticipantLinks.map((link) => `${link.eventId}:${link.participantId}`),
      events.map((_event, i) => `event-e${i}:participant-p${i}`),
    );
    return most;
  };
  assert.equal(await run(4), 4);
  assert.equal(await run(1), 1);
});

test('two copies of one game are saved in feed order, never at the same time', async () => {
  const repositories = makeRepositories(emptyRecorder());
  const log: string[] = [];
  repositories.events.upsertByExternalId = (async (input: { externalId: string; eventName: string }) => {
    log.push(`start ${input.eventName}`);
    await new Promise((resolve) => setImmediate(resolve));
    log.push(`end ${input.eventName}`);
    return { id: `event-${input.externalId}` };
  }) as unknown as typeof repositories.events.upsertByExternalId;
  const copy = (eventName: string) => ({ ...makeEvent('same', []), eventName });
  await resolveSgoEntities([copy('older'), copy('newer')], repositories, { concurrency: 8 });
  assert.deepEqual(log, ['start older', 'end older', 'start newer', 'end newer']);
});

test('the teams of a sport are read once for a whole slate', async () => {
  const repositories = makeRepositories(emptyRecorder());
  let reads = 0;
  repositories.participants.listByType = async () => {
    reads += 1;
    await new Promise((resolve) => setImmediate(resolve));
    return [];
  };
  const events = Array.from({ length: 10 }, (_u, i) => ({
    ...makeEvent(`e${i}`, []),
    teams: { home: feedSide('H', 'Home'), away: feedSide('A', 'Away') },
  }));
  await resolveSgoEntities(events, repositories, { concurrency: 8 });
  assert.equal(reads, 1);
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

// WORK-2026122591: in a UFC event the feed puts one person in each team slot.
function fight(overrides: Partial<SGOResolvedEvent> = {}): SGOResolvedEvent {
  return {
    ...makeEvent('bout', []),
    leagueKey: 'UFC',
    sportKey: 'MMA',
    teams: { home: feedSide('HOME_FIGHTER_UFC', 'José Aldo'), away: feedSide('AWAY_FIGHTER_UFC', 'Max Holloway') },
    ...overrides,
  };
}
const feedSide = (teamId: string | null, displayName: string) => ({ teamId, displayName, abbreviation: null, city: null });
const feedFighter = (playerId: string, displayName: string, teamId: string | null = null) => ({ playerId, teamId, displayName, firstName: null, lastName: null });

async function resolveFight(event: SGOResolvedEvent) {
  const saved: Array<{ externalId: string; displayName: string; displayNameIsPlaceholder?: boolean; participantType: string; sport: string; league: string | null; metadata: unknown }> = [];
  const links: Record<string, string> = {};
  const eventSports: string[] = [];
  const summary = await resolveSgoEntities([event], {
    events: { async upsertByExternalId(input: { sportId: string }) { eventSports.push(input.sportId); return { id: 'e' }; } },
    participants: {
      async upsertManyByExternalId(inputs: typeof saved) {
        saved.push(...inputs);
        return inputs.map((input) => ({ id: `id-${input.externalId}`, external_id: input.externalId }));
      },
      async listByType() { throw new Error('a fight must not look for teams'); },
    },
    eventParticipants: {
      async upsertMany(inputs: Array<{ participantId: string; role: string }>) {
        for (const input of inputs) links[input.participantId] = input.role;
        return inputs;
      },
    },
  } as never, { logger: { warn() {} } });
  return { saved, links, eventSports, unmatched: summary.teams?.unmatched };
}

test('WORK-2026122591: fighters listed only as sides are saved as players of MMA with their side', async () => {
  const { saved, links, eventSports, unmatched } = await resolveFight(fight());
  assert.deepEqual(eventSports, ['MMA']);
  assert.deepEqual(saved.map((row) => [row.externalId, row.displayName, row.participantType, row.sport, row.league, row.metadata]), [
    ['HOME_FIGHTER_UFC', 'José Aldo', 'player', 'MMA', 'UFC', {}],
    ['AWAY_FIGHTER_UFC', 'Max Holloway', 'player', 'MMA', 'UFC', {}],
  ]);
  assert.deepEqual(links, { 'id-HOME_FIGHTER_UFC': 'home', 'id-AWAY_FIGHTER_UFC': 'away' });
  assert.deepEqual(unmatched, {});
});

test('WORK-2026122591: a listed fighter is matched by id, then by one exact name, and never saved twice', async () => {
  const byOwnId = await resolveFight(fight({ providerParticipantIds: ['HOME_FIGHTER_UFC'] }));
  assert.equal(byOwnId.saved.length, 2);
  // The side's real name replaces the name made from the odds id.
  assert.deepEqual([byOwnId.saved[0]?.displayName, byOwnId.saved[0]?.displayNameIsPlaceholder], ['José Aldo', false]);

  const bySideId = await resolveFight(fight({ players: [feedFighter('ALDO_1', 'J. Aldo', 'HOME_FIGHTER_UFC'), feedFighter('MAX_1', 'Max Holloway')] }));
  assert.deepEqual(bySideId.links, { 'id-ALDO_1': 'home', 'id-MAX_1': 'away' });
  assert.deepEqual(bySideId.saved.map((row) => row.metadata), [{}, {}]);

  const byName = await resolveFight(fight({ players: [feedFighter('ALDO_1', 'Jose Aldo'), feedFighter('MAX_1', 'Max Holloway')] }));
  assert.deepEqual(byName.links, { 'id-ALDO_1': 'home', 'id-MAX_1': 'away' });
});

test('WORK-2026122591: a side that could be two people, or nobody, gets no side', async () => {
  const twoNames = await resolveFight(fight({ players: [feedFighter('ALDO_1', 'Jose Aldo'), feedFighter('ALDO_2', 'José Aldo'), feedFighter('MAX_1', 'Max Holloway')] }));
  assert.deepEqual(twoNames.links, { 'id-ALDO_1': 'competitor', 'id-ALDO_2': 'competitor', 'id-MAX_1': 'away' });
  assert.deepEqual(twoNames.unmatched, { HOME_FIGHTER_UFC: 'José Aldo' });

  const noId = await resolveFight(fight({ teams: { home: feedSide(null, 'José Aldo'), away: feedSide('AWAY_FIGHTER_UFC', 'Max Holloway') } }));
  assert.deepEqual(noId.links, { 'id-AWAY_FIGHTER_UFC': 'away' });

  const samePerson = await resolveFight(fight({ teams: { home: feedSide('ONE', 'José Aldo'), away: feedSide('ONE', 'José Aldo') } }));
  assert.deepEqual(samePerson.links, {});
});

test('WORK-2026122591: a side spelled differently from a listed fighter never makes a second person', async () => {
  const teams = { home: feedSide('JON_JONES_UFC', 'Jon Jones'), away: feedSide('STIPE_MIOCIC_UFC', 'Stipe Miocic') };
  const stipe = feedFighter('P2', 'Stipe Miocic');
  const spelledDifferently = await resolveFight(fight({ teams, players: [feedFighter('P1', 'Jonathan Jones'), stipe] }));
  assert.deepEqual(spelledDifferently.saved.map((row) => row.externalId).sort(), ['P1', 'P2']);
  assert.deepEqual(spelledDifferently.links, { 'id-P1': 'competitor', 'id-P2': 'away' });
  assert.deepEqual(spelledDifferently.unmatched, { JON_JONES_UFC: 'Jon Jones' });

  // When everyone listed is the other side, the missing fighter is still saved.
  const onlyOpponentListed = await resolveFight(fight({ teams, players: [stipe] }));
  assert.deepEqual(onlyOpponentListed.links, { 'id-JON_JONES_UFC': 'home', 'id-P2': 'away' });
  assert.deepEqual(onlyOpponentListed.unmatched, {});
});

test('WORK-2026122591: UFC is read only when named, and unknown leagues are still refused', async () => {
  assert.deepEqual(parseConfiguredLeagues(undefined), ['NBA', 'NFL', 'MLB', 'NHL']);
  const repositories = createInMemoryIngestorRepositoryBundle();
  const run = (league: string) => runIngestorCycles({ repositories, leagues: [league], maxCycles: 1, logger: { warn() {}, info() {} } });
  await run('UFC');
  await assert.rejects(run('CRICKET'), /Unsupported SGO league: CRICKET/);
});

test('a UFC cycle asks only for game lines, and for the results of finished fights', async () => {
  const urls: string[] = [];
  await ingestLeague('UFC', 'test-key', createInMemoryIngestorRepositoryBundle(), {
    snapshotAt: '2026-12-25T12:00:00.000Z',
    sleep: async () => undefined,
    logger: { warn() {}, info() {} },
    fetchImpl: (async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
    }) as typeof fetch,
  });
  const requests = urls.map((url) => new URL(url).searchParams);
  assert.ok(requests.every((query) => query.get('leagueID') === 'UFC'));
  const results = requests.filter((query) => query.get('finalized') === 'true');
  assert.equal(results.length, 1);
  const prices = requests.filter((query) => query.get('finalized') !== 'true');
  assert.ok(prices.length > 0);
  assert.ok(prices.every((query) => query.get('oddID')?.startsWith('points-home-game-ml-home,points-away-game-ml-away,')));
});

// The shape follows SGO's documentation (`points`: 1 for the winner, 0 for the loser). No live
// fight has been read yet.
const BOUT_START = '2026-12-27T03:00:00.000Z';
type BoutScores = { home?: number; away?: number; total?: number; status?: Record<string, boolean>; away_id?: string; away_name?: string };
function feedBout({ home, away, total, status = {}, away_id = 'MAX_HOLLOWAY_1_UFC', away_name = 'Max Holloway' }: BoutScores) {
  const market = (oddID: string, statEntityID: string, score: number | undefined) => ({
    oddID, statEntityID, scoringSupported: true, ...(score === undefined ? {} : { score }),
  });
  return {
    eventID: 'bout', sportID: 'MMA', leagueID: 'UFC',
    status: { startsAt: BOUT_START, started: true, ended: true, finalized: true, ...status },
    teams: { home: { teamID: 'JOSE_ALDO_1_UFC', names: { long: 'Jose Aldo' } }, away: { teamID: away_id, names: { long: away_name } } },
    players: {},
    odds: {
      'points-home-game-ml-home': market('points-home-game-ml-home', 'home', home),
      'points-away-game-ml-away': market('points-away-game-ml-away', 'away', away),
      'points-home-game-sp-home': market('points-home-game-sp-home', 'home', home),
      'points-away-game-sp-away': market('points-away-game-sp-away', 'away', away),
      'points-all-game-ou-over': market('points-all-game-ou-over', 'all', total),
    },
  };
}

function boutFeed() {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const warnings: string[] = [];
  return {
    repositories,
    warnings,
    async poll(bout: BoutScores) {
      await ingestLeague('UFC', 'test-key', repositories, {
        snapshotAt: '2026-12-27T08:00:00.000Z',
        sleep: async () => undefined,
        logger: { warn: (message: string) => void warnings.push(message), info() {} },
        fetchImpl: (async (url: string | URL | Request) =>
          new Response(JSON.stringify({ success: true, data: new URL(String(url)).searchParams.get('finalized') === 'true' ? [feedBout(bout)] : [] }), { status: 200 })) as typeof fetch,
      });
      const event = await repositories.events.findByExternalId('bout');
      assert.equal(event?.sport_id, 'MMA');
      const people = new Map((await repositories.participants.listByType('player', 'MMA')).map((row) => [row.id, row.display_name]));
      return (await repositories.gradeResults.listByEvent(event!.id))
        .map((row) => [people.get(row.participant_id ?? ''), row.market_key, Number(row.actual_value)])
        .sort();
    },
    changes: async () => (await repositories.runs.listByType('results.score_changed', 10)).map((run) => run.details as Record<string, unknown>),
  };
}

test('a finished fight stores its winner and loser, and never a total or a spread', async () => {
  for (const [home, away] of [[1, 0], [0, 1]] as const) {
    assert.deepEqual(await boutFeed().poll({ home, away, total: 3 }), [
      ['Jose Aldo', 'game_moneyline_win', home],
      ['Max Holloway', 'game_moneyline_win', away],
    ]);
  }
});

test('a fight without exactly one winner stores nothing and says so', async () => {
  const cases: BoutScores[] = [
    { home: 0, away: 0 }, { home: 1, away: 1 }, { home: 0.5, away: 0.5 },
    { home: 1 }, { away: 0 }, {}, { home: 29, away: 28 }, { home: 2, away: 0 }, { home: -1, away: 0 },
  ];
  for (const scores of cases) {
    const feed = boutFeed();
    assert.deepEqual(await feed.poll(scores), [], JSON.stringify(scores));
    assert.ok(feed.warnings.some((message) => message.includes('no clear winner for fight bout')), JSON.stringify(scores));
  }
});

test('a cancelled fight, or one that never started, stores nothing', async () => {
  for (const status of [{ cancelled: true }, { delayed: true, started: false }]) {
    assert.deepEqual(await boutFeed().poll({ home: 1, away: 0, status }), []);
  }
});

test('a fight whose opponent was replaced stores nothing, because that side has two fighters', async () => {
  const feed = boutFeed();
  assert.deepEqual(await feed.poll({}), []);
  assert.deepEqual(await feed.poll({ home: 1, away: 0, away_id: 'LATE_REPLACEMENT_1_UFC', away_name: 'Late Replacement' }), []);
  assert.ok(feed.warnings.some((message) => message.includes('teams not confirmed (wrong_link)')));
});

test('a win taken back later keeps the stored result and is recorded once', async () => {
  const feed = boutFeed();
  const stored = await feed.poll({ home: 1, away: 0 });
  assert.equal(stored.length, 2);
  assert.deepEqual(await feed.poll({ home: 1, away: 0 }), stored);
  assert.deepEqual(await feed.changes(), []);

  assert.deepEqual(await feed.poll({ home: 0, away: 0 }), stored);
  assert.deepEqual(await feed.poll({ home: 0, away: 0 }), stored);
  const changes = await feed.changes();
  assert.equal(changes.length, 1);
  assert.equal(changes[0]!['heldBecause'], 'no_clear_winner');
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

// The feed names a team for everyone it lists, and sometimes lists a player with an old team.
const SAINTS = 'NEW_ORLEANS_SAINTS_NFL';
const COMMANDERS = 'WASHINGTON_COMMANDERS_NFL';
const CARDINALS = 'ARIZONA_CARDINALS_NFL';
const PLAYER = 'CHASE_YOUNG_1_NFL';
type FeedGame = { on: string; team: string; seen: string; played?: boolean; teams?: [string, string] };

async function playerAfter(stored: Record<string, unknown> | null, games: FeedGame[]) {
  const repositories = createInMemoryIngestorRepositoryBundle();
  if (stored) {
    await repositories.participants.upsertByExternalId({ externalId: PLAYER, displayName: 'Chase Young', participantType: 'player', sport: 'NFL', league: 'NFL', metadata: stored });
  }
  const teams: unknown[] = [];
  for (const { on, team, seen, played = false, teams: [home, away] = [team, CARDINALS] } of games) {
    await resolveSgoEntities(
      [{
        ...makeEvent(`${on}-${home}`, []), leagueKey: 'NFL', sportKey: 'FOOTBALL', startsAt: `2027-01-${on}T18:00:00.000Z`,
        teams: { home: feedSide(home, home), away: feedSide(away, away) },
        players: [feedFighter(PLAYER, 'Chase Young', team)],
      }],
      repositories,
      { snapshotAt: `2027-01-${seen}T12:00:00.000Z`, logger: { warn() {} }, playedIds: new Set(played ? [PLAYER] : []) },
    );
    teams.push(((await repositories.participants.findByExternalId(PLAYER))?.metadata as Record<string, unknown>)['team_external_id']);
  }
  const row = await repositories.participants.findByExternalId(PLAYER);
  return { teams, metadata: row?.metadata as Record<string, unknown> };
}

test('a game the player played in corrects a wrong team, and later listings of the old team are ignored', async () => {
  const { teams } = await playerAfter({ team_external_id: COMMANDERS }, [
    { on: '02', team: COMMANDERS, seen: '01' },
    { on: '03', team: SAINTS, seen: '04', played: true },
    { on: '09', team: COMMANDERS, seen: '05' },
    { on: '10', team: SAINTS, seen: '05' },
    { on: '09', team: COMMANDERS, seen: '10' },
  ]);
  assert.deepEqual(teams, [COMMANDERS, SAINTS, SAINTS, SAINTS, SAINTS]);
});

test('a first false listing is undone by the next game the player plays, though that game comes first', async () => {
  const { teams } = await playerAfter({ team_external_id: SAINTS }, [
    { on: '09', team: COMMANDERS, seen: '02' },
    { on: '03', team: SAINTS, seen: '04', played: true },
    { on: '09', team: COMMANDERS, seen: '05' },
  ]);
  assert.deepEqual(teams, [COMMANDERS, SAINTS, SAINTS]);
});

test('a trade is stored from the first listing, even for a player who has not played yet', async () => {
  const { teams, metadata } = await playerAfter({ team_external_id: SAINTS, jersey_number: '99' }, [
    { on: '03', team: SAINTS, seen: '04', played: true },
    { on: '10', team: COMMANDERS, seen: '06' },
    // A late result of the last game for the old team, and a listing that lags the trade.
    { on: '03', team: SAINTS, seen: '07', played: true },
    { on: '10', team: SAINTS, seen: '07' },
    { on: '10', team: COMMANDERS, seen: '11', played: true },
  ]);
  assert.deepEqual(teams, [SAINTS, COMMANDERS, COMMANDERS, COMMANDERS, COMMANDERS]);
  assert.equal(metadata['jersey_number'], null, 'the old number is dropped as before');
});

test('a player who really returns to an old team is moved by the first game played there', async () => {
  const { teams } = await playerAfter({ team_external_id: SAINTS }, [
    { on: '03', team: COMMANDERS, seen: '04', played: true },
    { on: '10', team: SAINTS, seen: '08' },
    { on: '10', team: SAINTS, seen: '11', played: true },
    { on: '17', team: COMMANDERS, seen: '12' },
  ]);
  assert.deepEqual(teams, [COMMANDERS, COMMANDERS, SAINTS, SAINTS]);
});

test('a team set by the roster import holds against listings of the team it replaced', async () => {
  const imported = {
    team_external_id: SAINTS,
    reference_catalog: { source: 'sgo', observed_at: '2027-01-04T00:00:00.000Z', previous_teams: [{ team_external_id: COMMANDERS, replaced_at: '2027-01-04T00:00:00.000Z' }] },
  };
  assert.deepEqual((await playerAfter(imported, [
    { on: '09', team: COMMANDERS, seen: '05' },
    { on: '03', team: COMMANDERS, seen: '05', played: true },
    { on: '09', team: COMMANDERS, seen: '10', played: true },
  ])).teams, [SAINTS, SAINTS, COMMANDERS]);

  // The feed had already moved this player back, so the note no longer describes the stored team.
  const overwritten = { ...imported, team_external_id: COMMANDERS };
  assert.deepEqual((await playerAfter(overwritten, [{ on: '10', team: SAINTS, seen: '05' }])).teams, [SAINTS]);

  // The import moved this player away and back after the last game played, so it knows best.
  const returned = {
    team_external_id: SAINTS,
    game_team: { team: SAINTS, since: '2027-01-01T00:00:00.000Z', left: [] },
    reference_catalog: { previous_teams: [{ team_external_id: SAINTS, replaced_at: '2027-01-02T00:00:00.000Z' }, { team_external_id: COMMANDERS, replaced_at: '2027-01-08T00:00:00.000Z' }] },
  };
  assert.deepEqual((await playerAfter(returned, [
    { on: '05', team: COMMANDERS, seen: '09', played: true },
    { on: '12', team: COMMANDERS, seen: '09' },
    { on: '12', team: COMMANDERS, seen: '13', played: true },
  ])).teams, [SAINTS, SAINTS, COMMANDERS]);

  // Notes about a team that is no longer the stored one are not used.
  const stale = { ...imported, game_team: { team: COMMANDERS, since: '2027-01-20T00:00:00.000Z', left: [CARDINALS] } };
  assert.deepEqual((await playerAfter(stale, [{ on: '10', team: CARDINALS, seen: '05' }])).teams, [CARDINALS]);
});

test('a new player gets the listed team, and a repeat or an ordinary listing writes no notes', async () => {
  const listed = await playerAfter(null, [{ on: '02', team: SAINTS, seen: '01' }, { on: '09', team: SAINTS, seen: '03' }]);
  assert.deepEqual(listed.metadata, { team_external_id: SAINTS });
  const played = await playerAfter(null, [{ on: '02', team: SAINTS, seen: '03', played: true }]);
  assert.deepEqual(played.metadata, { team_external_id: SAINTS, game_team: { team: SAINTS, since: '2027-01-02T18:00:00.000Z', left: [] } });
});

test('a box score proves nothing about a team that is not in the game', async () => {
  const { teams } = await playerAfter({ team_external_id: SAINTS }, [
    { on: '03', team: COMMANDERS, seen: '04', played: true },
    { on: '10', team: SAINTS, seen: '11', played: true, teams: [COMMANDERS, CARDINALS] },
  ]);
  assert.deepEqual(teams, [COMMANDERS, COMMANDERS]);
});

test('a finished game read from the feed moves only the players it shows playing', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const save = (externalId: string, participantType: 'team' | 'player', metadata: Record<string, unknown>) =>
    repositories.participants.upsertByExternalId({ externalId, displayName: externalId, participantType, sport: 'NFL', league: 'NFL', metadata });
  await save(SAINTS, 'team', {});
  await save(CARDINALS, 'team', {});
  await save(COMMANDERS, 'team', {});
  const left = { team_external_id: COMMANDERS, game_team: { team: COMMANDERS, since: '2026-12-20T18:00:00.000Z', left: [SAINTS] } };
  await save(PLAYER, 'player', left);
  await save('SAT_OUT_1_NFL', 'player', left);
  await save('PROP_ONLY_1_NFL', 'player', left);
  const market = (oddID: string, statEntityID: string, score: number) => ({ oddID, statEntityID, scoringSupported: true, score });
  const finished = {
    eventID: 'final', sportID: 'FOOTBALL', leagueID: 'NFL',
    status: { startsAt: '2026-12-27T21:05:00.000Z', started: true, ended: true, finalized: true },
    teams: { home: { teamID: SAINTS, names: { long: 'New Orleans Saints' } }, away: { teamID: CARDINALS, names: { long: 'Arizona Cardinals' } } },
    players: Object.fromEntries([PLAYER, 'SAT_OUT_1_NFL', 'PROP_ONLY_1_NFL'].map((playerID) => [playerID, { playerID, teamID: SAINTS, name: playerID }])),
    results: { game: { [PLAYER]: { defense_combinedTackles: 1 }, SAT_OUT_1_NFL: { defense_combinedTackles: 0 } } },
    odds: {
      'points-home-game-ml-home': market('points-home-game-ml-home', 'home', 24),
      'points-away-game-ml-away': market('points-away-game-ml-away', 'away', 17),
      ...Object.fromEntries([['PROP_ONLY_1_NFL', 1], ['SAT_OUT_1_NFL', 0]].map(([id, score]) => {
        const oddID = `defense_combinedTackles-${id}-game-ou-over`;
        return [oddID, { ...market(oddID, String(id), Number(score)), playerID: id }];
      })),
    },
  };
  let upserts = 0;
  const upsertMany = repositories.participants.upsertManyByExternalId.bind(repositories.participants);
  repositories.participants.upsertManyByExternalId = async (inputs) => { upserts += 1; return upsertMany(inputs); };
  const poll = (...replies: object[]) => ingestLeague('NFL', 'test-key', repositories, {
    snapshotAt: '2026-12-28T08:00:00.000Z',
    sleep: async () => undefined,
    logger: { warn() {}, info() {} },
    fetchImpl: (async (url: string | URL | Request) =>
      new Response(JSON.stringify({ success: true, data: new URL(String(url)).searchParams.get('finalized') === 'true' ? replies : [] }), { status: 200 })) as typeof fetch,
  });
  await poll(finished);
  const teamOf = async (id: string) => ((await repositories.participants.findByExternalId(id))?.metadata as Record<string, unknown>)['team_external_id'];
  assert.equal(await teamOf(PLAYER), SAINTS);
  assert.equal(await teamOf('PROP_ONLY_1_NFL'), SAINTS, 'a graded prop is enough');
  assert.equal(await teamOf('SAT_OUT_1_NFL'), COMMANDERS);

  // The game is stored in full now, so it is not saved again, until a late stat proves a team.
  await poll(finished);
  assert.equal(upserts, 1);
  const lateStat = { ...finished, results: { game: { ...finished.results.game, SAT_OUT_1_NFL: { defense_sacks: 1 } } } };
  await poll(lateStat);
  assert.equal(await teamOf('SAT_OUT_1_NFL'), SAINTS);
  await poll(lateStat);
  assert.equal(upserts, 2, 'and only once');

  // A late stat that confirms the stored team is saved too: it outdates anything older.
  const game = (eventID: string, day: string, played: string[], home = SAINTS) => ({
    ...finished,
    eventID,
    status: { ...finished.status, startsAt: `2026-12-${day}T21:05:00.000Z` },
    teams: { ...finished.teams, home: { teamID: home, names: { long: home } } },
    players: Object.fromEntries(Object.keys(finished.players).map((playerID) => [playerID, { playerID, teamID: home, name: playerID }])),
    results: { game: Object.fromEntries(played.map((id) => [id, { defense_sacks: 1 }])) },
    odds: Object.fromEntries(Object.entries(finished.odds).filter(([oddID]) => oddID.startsWith('points-'))),
  });
  const notesOf = async (id: string) => ((await repositories.participants.findByExternalId(id))?.metadata as Record<string, unknown>)['game_team'];
  await poll(game('newer', '29', []));
  await poll(game('newer', '29', ['SAT_OUT_1_NFL']));
  assert.deepEqual(await notesOf('SAT_OUT_1_NFL'), { team: SAINTS, since: '2026-12-29T21:05:00.000Z', left: [COMMANDERS] });
  assert.equal(upserts, 4);

  // One reply holds an older game for another team, then the newer game with a late stat.
  await poll(game('older', '28', [PLAYER], COMMANDERS), game('newer', '29', ['SAT_OUT_1_NFL', PLAYER]));
  assert.equal(await teamOf(PLAYER), SAINTS, 'the newest game decides');
  assert.equal(await teamOf('SAT_OUT_1_NFL'), SAINTS);
  await poll(game('older', '28', [PLAYER], COMMANDERS), game('newer', '29', ['SAT_OUT_1_NFL', PLAYER]));
  assert.equal(upserts, 6, 'and neither game is saved again');
});
