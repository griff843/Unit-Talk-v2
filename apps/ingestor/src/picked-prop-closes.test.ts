import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test, { after } from 'node:test';
import { createInMemoryIngestorRepositoryBundle } from '@unit-talk/db';
import { ingestLeague } from './ingest-league.js';
import {
  eventsAboutToStart,
  isAlreadyCollected,
  pickedPropOddIds,
  createPickedPropReader,
  toPickedProps,
  type PickedProp,
} from './picked-prop-closes.js';
import { SGO_PLAYER_PROP_ODD_ID_PATTERNS } from './sgo-request-contract.js';

const ownFolder = mkdtempSync(`${tmpdir()}/ingestor-test-`);
process.chdir(ownFolder);
after(() => {
  process.chdir(tmpdir());
  rmSync(ownFolder, { recursive: true, force: true });
});

const SNAPSHOT = '2026-12-29T01:00:00.000Z';
const EVENT = 'evt-nfl-1';
const GIBBS = 'JAHMYR_GIBBS_1_NFL';
const LIKELY = 'ISAIAH_LIKELY_1_NFL';
const YARDS = 'receiving_yards-all-game-ou';
const PICKED: PickedProp = { providerEventId: EVENT, marketKey: YARDS, providerParticipantId: GIBBS };

const reply = (minutesToStart: number, odds: Record<string, unknown> = {}) =>
  new Response(
    JSON.stringify({
      data: [
        {
          eventID: EVENT,
          leagueID: 'NFL',
          status: {
            oddsAvailable: true,
            startsAt: new Date(Date.parse(SNAPSHOT) + minutesToStart * 60_000).toISOString(),
          },
          odds,
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

function overUnder(player: string, line: string) {
  return Object.fromEntries(
    ['over', 'under'].map((side) => {
      const oddID = `receiving_yards-${player}-game-ou-${side}`;
      return [
        oddID,
        {
          oddID,
          playerID: player,
          bookOverUnder: line,
          bookOdds: '-110',
          byBookmaker: { fanduel: { odds: '-112', overUnder: line, available: true } },
        },
      ];
    }),
  );
}

async function poll(options: {
  minutesToStart: number;
  read?: () => Promise<PickedProp[]>;
  failProps?: boolean;
}) {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const propUrls: URL[] = [];
  const warnings: string[] = [];
  let reads = 0;
  const summary = await ingestLeague('NFL', 'test-key', repositories, {
    snapshotAt: SNAPSHOT,
    skipResults: true,
    sleep: async () => undefined,
    logger: { info: () => undefined, warn: (message: string) => void warnings.push(message) },
    readPickedProps: async () => {
      reads += 1;
      return options.read ? options.read() : [PICKED];
    },
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (!(url.searchParams.get('oddID') ?? '').includes('receiving_yards')) {
        return reply(options.minutesToStart);
      }
      propUrls.push(url);
      if (options.failProps) return new Response('{}', { status: 400 });
      // SGO answering with more than was asked for must not widen what is saved.
      return reply(options.minutesToStart, { ...overUnder(GIBBS, '29.5'), ...overUnder(LIKELY, '40.5') });
    },
  });
  const close = (player: string) =>
    repositories.providerOffers.findClosingLine({
      providerEventId: EVENT,
      providerMarketKey: YARDS,
      providerParticipantId: player,
      before: new Date(Date.parse(SNAPSHOT) + options.minutesToStart * 60_000).toISOString(),
    });
  return { summary, propUrls, warnings, close, reads: () => reads };
}

test('a picked NFL prop gets a closing price, and only that player and stat is asked for and saved', async () => {
  const { summary, propUrls, close } = await poll({ minutesToStart: 15 });
  assert.equal(summary.status, 'succeeded');
  assert.equal(propUrls.length, 1);
  assert.equal(
    propUrls[0]!.searchParams.get('oddID'),
    `receiving_yards-${GIBBS}-game-ou-over,receiving_yards-${GIBBS}-game-ou-under`,
  );
  assert.equal(propUrls[0]!.searchParams.get('eventIDs'), EVENT);
  const saved = await close(GIBBS);
  assert.equal(Number(saved?.line), 29.5);
  assert.equal(saved?.snapshot_at, SNAPSHOT);
  assert.equal(await close(LIKELY), null, 'an unpicked player in a game-lines-only league is not saved');
});

test('nothing is read or asked for until the start is near, or once the game has started', async () => {
  for (const minutesToStart of [46, 600, 0, -5]) {
    const { propUrls, reads } = await poll({ minutesToStart });
    assert.equal(reads(), 0, String(minutesToStart));
    assert.equal(propUrls.length, 0, String(minutesToStart));
  }
});

test('a failed read or request is logged and does not fail the league', async () => {
  const unread = await poll({ minutesToStart: 15, read: () => Promise.reject(new Error('database is slow')) });
  assert.equal(unread.summary.status, 'succeeded');
  assert.match(unread.warnings.join('\n'), /no closing price from this poll: database is slow/);

  const refused = await poll({ minutesToStart: 15, failProps: true });
  assert.equal(refused.summary.status, 'succeeded');
  assert.match(refused.warnings.join('\n'), /no closing price from this poll/);
});

test('picks become the ids SGO uses, and anything that is not one player over/under is left out', async () => {
  const row = (market: string, ids = {}, market_type_id: string | null = null) => ({
    market,
    market_type_id,
    providerEventId: EVENT,
    providerParticipantId: GIBBS,
    ...ids,
  });
  const aliases: Record<string, string> = { player_receiving_yards_ou: YARDS };
  const props = await toPickedProps(
    [
      row(YARDS),
      row('Receiving Yards', {}, 'player_receiving_yards_ou'), // the same prop, by its own name
      row('rushing_attempts-all-1h-ou'),
      row('spread'),
      row(YARDS, { providerEventId: null }),
      row(YARDS, { providerParticipantId: null }),
    ],
    async (key) => aliases[key] ?? null,
  );
  assert.deepEqual(props, [PICKED, { ...PICKED, marketKey: 'rushing_attempts-all-1h-ou' }]);
  assert.deepEqual(pickedPropOddIds(props[1]!), [
    `rushing_attempts-${GIBBS}-1h-ou-over`,
    `rushing_attempts-${GIBBS}-1h-ou-under`,
  ]);
});

test('picks are found by their own game and player, with no edge details needed', async () => {
  const originalFetch = globalThis.fetch;
  const requests: URL[] = [];
  let events: unknown[] = [{ id: 'event-uuid', external_id: EVENT }];
  globalThis.fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);
    requests.push(url);
    return Response.json(
      url.pathname.endsWith('/events')
        ? events
        : [{ market: YARDS, market_type_id: null, event_id: 'event-uuid', participants: { external_id: GIBBS } }],
    );
  };
  try {
    const read = createPickedPropReader(
      { url: 'http://127.0.0.1:54321', key: 'loopback-key', role: 'service_role' },
      async () => null,
    );
    assert.deepEqual(await read([EVENT]), [PICKED]);
    assert.equal(requests[0]!.searchParams.get('external_id'), `in.(${EVENT})`);
    const picks = requests[1]!.searchParams;
    assert.equal(picks.get('metadata->>eventId'), 'in.(event-uuid)');
    assert.equal(picks.get('source'), 'eq.smart-form');
    assert.equal(picks.get('participant_id'), 'not.is.null');

    events = [];
    requests.length = 0;
    assert.deepEqual(await read([EVENT]), []);
    assert.equal(requests.length, 1, 'no unbounded read of picks when the games are unknown');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a stat whose alias is an old SGO name is asked for by the name SGO sends now', async () => {
  const aliases: Record<string, string> = {
    player_goals_against_ou: 'goalie_goals_against-all-game-ou',
    player_goals_ou: 'points-all-game-ou',
  };
  const keyFor = async (market: string, marketTypeId: string) => {
    const [prop] = await toPickedProps(
      [{ market, market_type_id: marketTypeId, providerEventId: EVENT, providerParticipantId: GIBBS }],
      async (key) => aliases[key] ?? null,
    );
    return prop?.marketKey;
  };
  const live = 'goalie_goalsAgainst-all-game-ou';
  assert.equal(await keyFor('player_goals_against_ou', 'player_goals_against_ou'), live);
  assert.equal(await keyFor('Goals Against', 'player_goals_against_ou'), live);
  // Closing-line value reads this name as hockey goals, whatever type the pick carries.
  assert.equal(await keyFor('goals-all-game-ou', 'another_type'), 'points-all-game-ou');
});

test('a prop the league already collects is not asked for twice', () => {
  const nba = (marketKey: string) =>
    isAlreadyCollected({ ...PICKED, marketKey }, SGO_PLAYER_PROP_ODD_ID_PATTERNS.NBA);
  assert.equal(nba('points-all-game-ou'), true);
  assert.equal(nba('steals-all-game-ou'), false);
  assert.equal(nba('points-all-1h-ou'), false);
});

test('an unknown start is never about to start', () => {
  assert.deepEqual(
    eventsAboutToStart(
      [
        { providerEventId: 'none', startsAt: null },
        { providerEventId: 'soon', startsAt: '2026-12-29T01:45:00.000Z' },
        { providerEventId: 'soon', startsAt: '2026-12-29T01:45:00.000Z' },
      ],
      SNAPSHOT,
    ),
    ['soon'],
  );
});
