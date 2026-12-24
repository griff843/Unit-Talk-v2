import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  InMemoryParticipantRepository,
  type ParticipantRow,
  type SystemRunRepository,
  type SystemRunRecord,
} from '@unit-talk/db';
import { applyAvailabilityFeedRecords } from './availability-feed.js';
import { resolveSgoEntities } from './entity-resolver.js';
import type { SGOResolvedEvent } from './sgo-fetcher.js';

class FakeRunRepository {
  readonly runs: SystemRunRecord[] = [];

  async startRun(input: {
    runType: string;
    actor?: string;
    details: Record<string, unknown>;
  }): Promise<SystemRunRecord> {
    const now = new Date().toISOString();
    const run: SystemRunRecord = {
      id: `run-${this.runs.length + 1}`,
      run_type: input.runType,
      actor: input.actor ?? null,
      status: 'running',
      started_at: now,
      finished_at: null,
      details: input.details as SystemRunRecord['details'],
      idempotency_key: null,
      created_at: now,
    };
    this.runs.push(run);
    return run;
  }

  async completeRun(input: {
    runId: string;
    status: 'succeeded' | 'failed' | 'cancelled';
    details?: Record<string, unknown>;
  }): Promise<SystemRunRecord> {
    const run = this.runs.find((row) => row.id === input.runId);
    assert.ok(run, 'run should exist');
    run.status = input.status;
    run.finished_at = new Date().toISOString();
    run.details = (input.details as SystemRunRecord['details'] | undefined) ?? run.details;
    return run;
  }

  async listByType(runType: string, limit = 20): Promise<SystemRunRecord[]> {
    return this.runs
      .filter((run) => run.run_type === runType)
      .slice(0, limit);
  }

  async reapStaleRuns(_input: { runType: string; staleAfterMs: number }): Promise<number> {
    return 0;
  }
}

test('applyAvailabilityFeedRecords writes provider availability into participant metadata', async () => {
  const participants = new InMemoryParticipantRepository([
    makeParticipant({
      id: 'participant-1',
      external_id: 'provider-player-1',
      metadata: { headshot_url: 'https://example.test/headshot.png' },
    }),
  ]);
  const runs = new FakeRunRepository();

  const result = await applyAvailabilityFeedRecords(
    { participants, runs: runs as SystemRunRepository },
    [{
      source: 'sportsdata',
      providerParticipantId: 'provider-player-1',
      status: 'questionable',
      injuryNote: 'Hamstring',
      lastUpdatedAt: '2026-04-21T12:00:00.000Z',
      metadata: { reportId: 'injury-123' },
    }],
  );

  assert.equal(result.updated, 1);
  assert.equal(result.skipped, 0);

  const participant = await participants.findById('participant-1');
  const metadata = participant?.metadata as Record<string, unknown>;
  const availability = metadata['availability'] as Record<string, unknown>;
  assert.equal(availability['source'], 'sportsdata');
  assert.equal(availability['status'], 'questionable');
  assert.equal(availability['injuryNote'], 'Hamstring');
  assert.equal(metadata['headshot_url'], 'https://example.test/headshot.png');
  assert.equal(runs.runs[0]?.status, 'succeeded');
});

test('applyAvailabilityFeedRecords distinguishes missing participants and invalid statuses', async () => {
  const participants = new InMemoryParticipantRepository([]);
  const runs = new FakeRunRepository();

  const result = await applyAvailabilityFeedRecords(
    { participants, runs: runs as SystemRunRepository },
    [
      {
        source: 'sportsdata',
        providerParticipantId: 'missing-player',
        status: 'probable',
        lastUpdatedAt: '2026-04-21T12:00:00.000Z',
      },
      {
        source: 'sportsdata',
        providerParticipantId: 'missing-player',
        status: 'not-a-status',
        lastUpdatedAt: '2026-04-21T12:00:00.000Z',
      },
    ],
  );

  assert.equal(result.updated, 0);
  assert.equal(result.missingParticipant, 1);
  assert.equal(result.invalidStatus, 1);
  assert.equal(result.skipped, 2);
  assert.equal(runs.runs[0]?.status, 'succeeded');
});

function makeParticipant(overrides: Partial<ParticipantRow>): ParticipantRow {
  const now = '2026-04-21T12:00:00.000Z';
  return {
    id: 'participant-1',
    display_name: 'Test Player',
    external_id: 'provider-player-1',
    league: null,
    metadata: {},
    participant_type: 'player',
    sport: 'NBA',
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

// WORK-2026122402: each participant metadata key against the behavior that governs it,
// driven through the real game-import resolver (resolveSgoEntities).
function gameWith(teamId: string | null): SGOResolvedEvent {
  return {
    providerEventId: 'event-1',
    leagueKey: 'NBA',
    sportKey: 'NBA',
    eventName: 'Event 1',
    startsAt: '2026-04-21T23:00:00.000Z',
    status: null,
    venue: null,
    broadcast: null,
    teams: { home: null, away: null },
    players: [{ playerId: 'provider-player-1', teamId, displayName: 'Player One', firstName: null, lastName: null }],
    providerParticipantIds: [],
  };
}

const enriched = {
  headshot_url: 'https://example.test/headshot.png',
  position: 'PG',
  jersey_number: '3',
  team_external_id: 'TEAM_A',
};

async function seededPlayer(metadata: Record<string, unknown>) {
  const participants = new InMemoryParticipantRepository([
    makeParticipant({ id: 'participant-1', external_id: 'provider-player-1', metadata: metadata as ParticipantRow['metadata'] }),
  ]);
  await applyAvailabilityFeedRecords(
    { participants, runs: new FakeRunRepository() as SystemRunRepository },
    [{ source: 'sportsdata', providerParticipantId: 'provider-player-1', status: 'out', lastUpdatedAt: '2026-04-21T12:00:00.000Z' }],
  );
  const read = async () => (await participants.findById('participant-1'))?.metadata as Record<string, unknown>;
  const importGame = async (teamId: string | null) => {
    await resolveSgoEntities([gameWith(teamId)], {
      participants,
      events: { async upsertByExternalId() { return { id: 'event-row-1' }; } },
      eventParticipants: { async upsertMany() { return []; } },
    } as unknown as Parameters<typeof resolveSgoEntities>[1]);
    return read();
  };
  const upsert = async (meta: Record<string, unknown>) => {
    await participants.upsertByExternalId({
      externalId: 'provider-player-1',
      displayName: 'Player One',
      participantType: 'player',
      sport: 'NBA',
      league: 'nba',
      metadata: meta,
    });
    return read();
  };
  return { participants, importGame, upsert };
}

const availabilityOf = (m: Record<string, unknown>) => (m['availability'] as Record<string, unknown> | undefined)?.['status'];

test('WORK-2026122402: a game import on the same team keeps every stored key', async () => {
  const { importGame } = await seededPlayer({ ...enriched, proofIssue: 'UTV2-614' });
  const m = await importGame('TEAM_A');
  assert.equal(availabilityOf(m), 'out', 'injury status');
  assert.equal(m['headshot_url'], enriched.headshot_url);
  assert.equal(m['position'], 'PG');
  assert.equal(m['jersey_number'], '3');
  assert.equal(m['team_external_id'], 'TEAM_A');
  assert.equal(m['proofIssue'], 'UTV2-614', 'a proof fixture stays excluded from search');
});

test('WORK-2026122402: a game import with a new team moves the link, keeps the rest, and clears the old jersey', async () => {
  const { importGame } = await seededPlayer(enriched);
  const m = await importGame('TEAM_B');
  assert.equal(m['team_external_id'], 'TEAM_B');
  assert.equal(availabilityOf(m), 'out');
  assert.equal(m['headshot_url'], enriched.headshot_url);
  assert.equal(m['position'], 'PG');
  assert.equal(m['jersey_number'], null, 'coordinator default: the old team number is cleared');
});

test('WORK-2026122402: a game import that names no team keeps the stored team link', async () => {
  const { importGame } = await seededPlayer(enriched);
  const m = await importGame(null);
  assert.equal(m['team_external_id'], 'TEAM_A');
  assert.equal(m['jersey_number'], '3');
  assert.equal(availabilityOf(m), 'out');
});

test('WORK-2026122402: explicit values from another writer still replace, and an explicit null still clears', async () => {
  const { upsert } = await seededPlayer(enriched);
  let m = await upsert({ position: 'SG', jersey_number: '7', team_external_id: 'TEAM_C', headshot_url: 'https://example.test/new.png' });
  assert.deepEqual([m['position'], m['jersey_number'], m['team_external_id'], m['headshot_url']], ['SG', '7', 'TEAM_C', 'https://example.test/new.png']);
  m = await upsert({ position: null, jersey_number: null, team_external_id: null });
  assert.deepEqual([m['position'], m['jersey_number'], m['team_external_id']], [null, null, null]);
  assert.equal(m['headshot_url'], 'https://example.test/new.png', 'headshot keeps its existing null-keeps rule');
  assert.equal(availabilityOf(m), 'out');
});

test('WORK-2026122402: a transfer that sends its jersey keeps that jersey', async () => {
  const { upsert } = await seededPlayer(enriched);
  const m = await upsert({ team_external_id: 'TEAM_B', jersey_number: '11' });
  assert.equal(m['jersey_number'], '11');
});

test('WORK-2026122402: a new availability report still replaces the stored one', async () => {
  const { participants, importGame } = await seededPlayer(enriched);
  await importGame('TEAM_A');
  await applyAvailabilityFeedRecords(
    { participants, runs: new FakeRunRepository() as SystemRunRepository },
    [{ source: 'sportsdata', providerParticipantId: 'provider-player-1', status: 'questionable', lastUpdatedAt: '2026-04-22T12:00:00.000Z' }],
  );
  const m = (await participants.findById('participant-1'))?.metadata as Record<string, unknown>;
  assert.equal(availabilityOf(m), 'questionable');
  assert.equal(m['position'], 'PG');
});

test('WORK-2026122402 v5: a player seen only in odds keeps a stored real name', async () => {
  const { participants } = await seededPlayer(enriched);
  const oddsOnly: SGOResolvedEvent = { ...gameWith(null), players: [], providerParticipantIds: ['provider-player-1'] };
  await resolveSgoEntities([oddsOnly], {
    participants,
    events: { async upsertByExternalId() { return { id: 'event-row-1' }; } },
    eventParticipants: { async upsertMany() { return []; } },
  } as unknown as Parameters<typeof resolveSgoEntities>[1]);
  const row = await participants.findById('participant-1');
  assert.equal(row?.display_name, 'Test Player', 'stored name kept');
  assert.equal((row?.metadata as Record<string, unknown>)['team_external_id'], 'TEAM_A');
});

test('WORK-2026122402 v5: a new odds-only player still gets a name, and a real name still replaces', async () => {
  const participants = new InMemoryParticipantRepository([]);
  const repos = {
    participants,
    events: { async upsertByExternalId() { return { id: 'event-row-1' }; } },
    eventParticipants: { async upsertMany() { return []; } },
  } as unknown as Parameters<typeof resolveSgoEntities>[1];
  await resolveSgoEntities([{ ...gameWith(null), players: [], providerParticipantIds: ['JANE_DOE_1_NBA'] }], repos);
  const created = await participants.findByExternalId('JANE_DOE_1_NBA');
  assert.ok(created && created.display_name.length > 0, 'a new player gets the made-up name');
  await resolveSgoEntities([{ ...gameWith(null), players: [{ playerId: 'JANE_DOE_1_NBA', teamId: 'TEAM_A', displayName: 'Jane Doe-Smith', firstName: null, lastName: null }], providerParticipantIds: [] }], repos);
  assert.equal((await participants.findByExternalId('JANE_DOE_1_NBA'))?.display_name, 'Jane Doe-Smith');
});
