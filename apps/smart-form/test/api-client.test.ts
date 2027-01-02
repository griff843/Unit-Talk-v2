import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  askForEvent,
  askForOpeningScreen,
  getCatalog,
  getEventBrowse,
  getMatchups,
  getReferenceDataAvailability,
  searchBrowse,
  resolveSubmitAuthorization,
  describeSubmitFailure,
  submitFailureTitle,
  submitPick,
  SubmitPickError,
  SubmitUnconfirmedError,
} from '../lib/api-client.ts';
import {
  buildManualEnteredParticipants,
  evaluateSubmissionGuards,
  participantAliasKey,
  CLIENT_ONE_PERSON_SIDE_SPORT_IDS,
  CLIENT_TEAM_SPORT_IDS,
} from '../lib/form-utils.ts';
import { resolveDeliveryDisposition } from '../lib/delivery-disposition.ts';
import {
  buildParticipantSearchUrl,
  buildParticipantSearchEmptyMessage,
  normalizeParticipantSearchResults,
} from '../lib/participant-search.ts';

type FetchFn = typeof globalThis.fetch;

function installFetchMock(
  implementation: (url: string, options?: RequestInit) => Promise<Response>,
) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = implementation as FetchFn;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

test('buildParticipantSearchUrl targets canonical player search endpoint', () => {
  const url = buildParticipantSearchUrl('  Jalen Brunson  ', 'player', 'NBA');
  assert.equal(
    url,
    'http://127.0.0.1:4000/api/reference-data/search/players?q=Jalen+Brunson&sport=NBA',
  );
});

test('buildParticipantSearchUrl targets canonical team search endpoint without sport when blank', () => {
  const url = buildParticipantSearchUrl('Knicks', 'team', '');
  assert.equal(
    url,
    'http://127.0.0.1:4000/api/reference-data/search/teams?q=Knicks',
  );
});

test('buildParticipantSearchUrl keeps event-aware search on canonical endpoints', () => {
  const playerUrl = buildParticipantSearchUrl('Shai', 'player', {
    sport: 'NBA',
    eventId: 'evt-thunder',
  });
  const teamUrl = buildParticipantSearchUrl('Thunder', 'team', {
    sport: 'NBA',
    eventId: 'evt-thunder',
  });

  assert.equal(
    playerUrl,
    'http://127.0.0.1:4000/api/reference-data/search/players?q=Shai&sport=NBA&eventId=evt-thunder',
  );
  assert.equal(
    teamUrl,
    'http://127.0.0.1:4000/api/reference-data/search/teams?q=Thunder&sport=NBA&eventId=evt-thunder',
  );
});

test('buildParticipantSearchUrl constrains player search to the selected team', () => {
  const url = buildParticipantSearchUrl('LeBron', 'player', {
    sport: 'NBA',
    teamId: 'team-lakers',
  });
  assert.equal(
    url,
    'http://127.0.0.1:4000/api/reference-data/search/players?q=LeBron&sport=NBA&teamId=team-lakers',
  );
});

test('participant empty states distinguish an empty dataset from a query miss', () => {
  assert.equal(
    buildParticipantSearchEmptyMessage('team', 'NBA', 'Lakers', false),
    'Canonical NBA team data is not available in this environment yet.',
  );
  assert.equal(
    buildParticipantSearchEmptyMessage('player', 'NBA', 'LeBron', true),
    'No canonical player found for “LeBron”.',
  );
});

test('normalizeParticipantSearchResults preserves participant ids, de-dupes, and sorts', () => {
  const results = normalizeParticipantSearchResults(
    {
      data: [
        { participantId: 'team-2', displayName: 'New York Knicks' },
        { participantId: 'team-1', displayName: 'Boston Celtics' },
        { participantId: 'team-3', displayName: ' new york knicks ' },
        { participantId: 'team-4', displayName: '' },
      ],
    },
    'team',
  );

  assert.deepEqual(results, [
    { participantId: 'team-1', displayName: 'Boston Celtics', participantType: 'team', teamId: null },
    { participantId: 'team-2', displayName: 'New York Knicks', participantType: 'team', teamId: null },
  ]);
});

test('getReferenceDataAvailability reports whether canonical sport datasets are populated', async () => {
  let capturedUrl = '';
  const restoreFetch = installFetchMock(async (url) => {
    capturedUrl = url;
    return new Response(
      JSON.stringify({
        data: { sportId: 'NBA', teamsAvailable: false, playersAvailable: false },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  const availability = await getReferenceDataAvailability('NBA');
  assert.equal(availability.teamsAvailable, false);
  assert.equal(
    capturedUrl,
    'http://127.0.0.1:4000/api/reference-data/availability?sport=NBA',
  );
  restoreFetch();
});

test('normalizeParticipantSearchResults returns an empty array for invalid payloads', () => {
  assert.deepEqual(normalizeParticipantSearchResults(null, 'player'), []);
  assert.deepEqual(normalizeParticipantSearchResults('bad', 'player'), []);
  assert.deepEqual(normalizeParticipantSearchResults({ data: 'not-array' }, 'player'), []);
});

test('getCatalog returns catalog data on a successful response', async () => {
  const restoreFetch = installFetchMock(async () =>
    new Response(
      JSON.stringify({
        data: {
          sports: [{
            id: 'NBA',
            name: 'NBA',
            marketTypes: ['player-prop'],
            statTypes: ['Points', 'Points + Rebounds + Assists'],
            teams: [],
          }],
          sportsbooks: [{ id: 'fanatics', name: 'Fanatics' }],
          ticketTypes: [],
          cappers: [{ id: 'griff843', displayName: 'griff843' }],
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );

  await assert.doesNotReject(async () => {
    const catalog = await getCatalog();
    assert.equal(catalog.sports[0]?.id, 'NBA');
    assert.equal(catalog.sportsbooks[0]?.name, 'Fanatics');
    assert.equal(catalog.cappers[0]?.id, 'griff843');
    assert.ok(catalog.sports[0]?.statTypes.includes('Points + Rebounds + Assists'));
  });

  restoreFetch();
});

test('getCatalog filters provider-only books and backfills Fanatics for operator entry', async () => {
  const restoreFetch = installFetchMock(async () =>
    new Response(
      JSON.stringify({
        data: {
          sports: [],
          sportsbooks: [
            { id: 'draftkings', name: 'DraftKings' },
            { id: 'williamhill', name: 'William Hill' },
            { id: 'sgo', name: 'SGO' },
          ],
          ticketTypes: [],
          cappers: [],
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );

  const catalog = await getCatalog();
  assert.deepEqual(catalog.sportsbooks, [
    { id: 'draftkings', name: 'DraftKings' },
    { id: 'fanatics', name: 'Fanatics' },
  ]);

  restoreFetch();
});

test('getCatalog normalizes legacy string capper entries', async () => {
  const restoreFetch = installFetchMock(async () =>
    new Response(
      JSON.stringify({
        data: {
          sports: [],
          sportsbooks: [],
          ticketTypes: [],
          cappers: ['griff843'],
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );

  const catalog = await getCatalog();
  assert.deepEqual(catalog.cappers, [{ id: 'griff843', displayName: 'griff843' }]);

  restoreFetch();
});

test('getMatchups calls the canonical matchup browse endpoint', async () => {
  let capturedUrl = '';
  const restoreFetch = installFetchMock(async (url) => {
    capturedUrl = url;
    return new Response(
      JSON.stringify({
        data: [
          {
            eventId: 'evt-1',
            externalId: 'nba-1',
            eventName: 'Nuggets vs Jazz',
            eventDate: '2026-04-02T19:00:00.000Z',
            status: 'scheduled',
            sportId: 'NBA',
            leagueId: 'nba',
            teams: [],
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  const results = await getMatchups('NBA', '2026-04-02');
  assert.equal(results[0]?.eventId, 'evt-1');
  assert.equal(
    capturedUrl,
    'http://127.0.0.1:4000/api/reference-data/matchups?sport=NBA&date=2026-04-02',
  );

  restoreFetch();
});

test('getEventBrowse calls the canonical event browse endpoint', async () => {
  let capturedUrl = '';
  const restoreFetch = installFetchMock(async (url) => {
    capturedUrl = url;
    return new Response(
      JSON.stringify({
        data: {
          eventId: 'evt-1',
          externalId: 'nba-1',
          eventName: 'Nuggets vs Jazz',
          eventDate: '2026-04-02T19:00:00.000Z',
          status: 'scheduled',
          sportId: 'NBA',
          leagueId: 'nba',
          participants: [],
          offers: [],
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  const result = await getEventBrowse('evt-1');
  assert.equal(result.eventName, 'Nuggets vs Jazz');
  assert.equal(
    capturedUrl,
    'http://127.0.0.1:4000/api/reference-data/events/evt-1/browse',
  );

  restoreFetch();
});

test('searchBrowse calls the canonical browse search endpoint', async () => {
  let capturedUrl = '';
  const restoreFetch = installFetchMock(async (url) => {
    capturedUrl = url;
    return new Response(
      JSON.stringify({
        data: [
          {
            resultType: 'player',
            participantId: 'player-jamal',
            displayName: 'Jamal Murray',
            contextLabel: 'Nuggets · Jazz @ Nuggets · Apr 2, 11:00 PM',
            teamId: 'team-nuggets',
            teamName: 'Nuggets',
            matchup: {
              eventId: 'evt-1',
              externalId: 'nba-evt-1',
              eventName: 'Nuggets vs Jazz',
              eventDate: '2026-04-02T23:00:00.000Z',
              status: 'scheduled',
              sportId: 'NBA',
              leagueId: 'nba',
              teams: [],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  const result = await searchBrowse('NBA', '2026-04-02', 'Jam');
  assert.equal(result[0]?.displayName, 'Jamal Murray');
  assert.equal(
    capturedUrl,
    'http://127.0.0.1:4000/api/reference-data/search?sport=NBA&date=2026-04-02&q=Jam',
  );

  restoreFetch();
});

test('submitPick posts to the submissions endpoint and returns the result payload', async () => {
  let capturedUrl = '';
  let capturedMethod = '';
  let capturedBody: Record<string, unknown> | null = null;
  const restoreFetch = installFetchMock(async (url, options) => {
    capturedUrl = url;
    capturedMethod = options?.method ?? 'GET';
    capturedBody = JSON.parse(String(options?.body)) as Record<string, unknown>;

    return new Response(
      JSON.stringify({
        data: {
          submissionId: 'sub-123',
          pickId: 'pick-456',
          lifecycleState: 'validated',
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });

  const result = await submitPick({
    source: 'smart-form',
    market: 'nba.points',
    selection: 'Cody Williams Points O 14',
  });

  assert.equal(capturedUrl, 'http://127.0.0.1:4000/api/submissions');
  assert.equal(capturedMethod, 'POST');
  assert.equal(capturedBody?.source, 'smart-form');
  assert.equal(result.pickId, 'pick-456');

  restoreFetch();
});

test('api-client surfaces error messages from failed responses', async () => {
  const restoreFetch = installFetchMock(async () =>
    new Response(
      JSON.stringify({ error: { message: 'Reference data unavailable' } }),
      { status: 503, headers: { 'Content-Type': 'application/json' } },
    ),
  );

  await assert.rejects(() => getCatalog(), /Reference data unavailable/);
  restoreFetch();
});

test('WORK-2026110802: a refused submission keeps its message and carries the code and details', async () => {
  const candidates = [{ participantId: 'p-1', displayName: 'Tyler Adams', teamId: null, teamName: null }];
  for (const [status, error, code, details] of [
    [409, { code: 'SMART_FORM_MANUAL_PLAYER_CONFIRMATION_REQUIRED', message: 'confirm', details: { candidates } }, 'SMART_FORM_MANUAL_PLAYER_CONFIRMATION_REQUIRED', { candidates }],
    [422, { code: 'SMART_FORM_RELATIONSHIP_INVALID', message: 'refused' }, 'SMART_FORM_RELATIONSHIP_INVALID', undefined],
    [429, {}, null, undefined],
  ] as const) {
    const restoreFetch = installFetchMock(async () =>
      new Response(JSON.stringify({ ok: false, error }), { status, headers: { 'Content-Type': 'application/json' } }),
    );
    try {
      await assert.rejects(
        () => submitPick({ source: 'smart-form', market: 'player.threes', selection: 'X' }),
        (thrown: unknown) => {
          assert.ok(thrown instanceof SubmitPickError);
          assert.ok(thrown instanceof Error);
          // The message is exactly what the client surfaced before.
          assert.equal(thrown.message, 'message' in error ? error.message : `Submit failed: ${status}`);
          assert.equal(thrown.status, status);
          assert.equal(thrown.code, code);
          assert.deepEqual(thrown.details, details);
          return true;
        },
      );
    } finally {
      restoreFetch();
    }
  }
});

test('an answer that never arrives is "not confirmed", because the pick may already be saved', async () => {
  const slip = { source: 'smart-form' as const, market: '1h_spread', selection: 'Fixture Home -5.5' };
  for (const answer of [
    async () => { throw new TypeError('Load failed'); },
    async () => new Response('<html>Bad gateway</html>', { status: 502 }),
    async () => new Response('{"ok":tr', { status: 201 }),
    async () => new Response(JSON.stringify({ error: { message: 'Internal error' } }), { status: 500 }),
  ]) {
    let sent = 0;
    const restoreFetch = installFetchMock(async () => { sent += 1; return answer(); });
    try {
      const thrown = await submitPick(slip).then(() => null, (error: unknown) => error);
      assert.ok(thrown instanceof SubmitUnconfirmedError);
      assert.equal(submitFailureTitle(thrown), 'Not confirmed');
      assert.match(describeSubmitFailure(thrown), /may already be in.*can't be saved twice/);
      assert.equal(sent, 1, 'the form never sends it again by itself');
    } finally {
      restoreFetch();
    }
  }
  assert.equal(submitFailureTitle(new SubmitPickError('refused', 422, null, undefined)), 'Submission failed');
});

// UTV2-1786 — regression coverage for the five review findings on PR #1469.
//
// Each block asserts the corrected behaviour and then inverts it: the second
// assertion is the case that must still be allowed, so a guard that simply
// refuses everything fails here rather than passing.

test('manual team-sport submission is refused until both sides are entered', () => {
  const oneSide = evaluateSubmissionGuards({
    sportId: 'NBA',
    identityMode: 'manual',
    awayParticipantName: 'Sioux Falls Skyforce',
    homeParticipantName: '',
    team: 'Sioux Falls Skyforce',
  });
  assert.equal(oneSide?.code, 'manual-team-sport-requires-both-sides');

  // Inversion: both distinct sides present is accepted.
  assert.equal(
    evaluateSubmissionGuards({
      sportId: 'NBA',
      identityMode: 'manual',
      awayParticipantName: 'Sioux Falls Skyforce',
      homeParticipantName: 'Osceola Magic',
      team: 'Osceola Magic',
    }),
    null,
  );

  // Inversion: an individual sport legitimately has one-participant markets.
  assert.equal(
    evaluateSubmissionGuards({
      sportId: 'GOLF',
      identityMode: 'manual',
      playerName: 'Unlisted Qualifier',
    }),
    null,
  );
});

test('WNBA manual submission requires two distinct entered participants', () => {
  const oneSide = evaluateSubmissionGuards({
    sportId: 'WNBA',
    identityMode: 'manual',
    awayParticipantName: 'Minnesota Lynx',
    homeParticipantName: '',
    team: 'Minnesota Lynx',
  });
  assert.equal(oneSide?.code, 'manual-team-sport-requires-both-sides');

  assert.equal(
    evaluateSubmissionGuards({
      sportId: 'WNBA',
      identityMode: 'manual',
      awayParticipantName: 'Minnesota Lynx',
      homeParticipantName: 'New York Liberty',
      team: 'Minnesota Lynx',
    }),
    null,
  );
});

test('manual team-sport submission is refused when both sides name the same participant', () => {
  // Two entered names that collapse to one alias key are one participant, not
  // two — the server counts them the same way and would reject the duplicate.
  const duplicateSides = evaluateSubmissionGuards({
    sportId: 'NBA',
    identityMode: 'manual',
    awayParticipantName: 'Osceola Magic',
    homeParticipantName: 'osceola  magic',
  });
  assert.equal(duplicateSides?.code, 'manual-team-sport-requires-both-sides');
});

test('manual provenance never repeats the selected side under a second role', () => {
  const participants = buildManualEnteredParticipants({
    awayParticipantName: 'Sioux Falls Skyforce',
    homeParticipantName: 'Osceola Magic',
    team: 'Osceola Magic',
  });

  assert.deepEqual(
    participants.map((participant) => [participant.role, participant.displayName]),
    [
      ['away', 'Sioux Falls Skyforce'],
      ['home', 'Osceola Magic'],
    ],
  );
  assert.equal(
    new Set(participants.map((participant) => participantAliasKey(participant.displayName))).size,
    participants.length,
  );
  for (const participant of participants) {
    assert.equal(participant.canonicalParticipantId, null);
  }

  // Inversion: a team that is genuinely not one of the two sides is kept, and
  // so is a player, so real four-participant provenance still round-trips.
  assert.deepEqual(
    buildManualEnteredParticipants({
      awayParticipantName: 'Sioux Falls Skyforce',
      homeParticipantName: 'Osceola Magic',
      team: 'Rip City Remix',
      playerName: 'Unlisted Prospect',
    }).map((participant) => participant.role),
    ['away', 'home', 'team', 'player'],
  );
});

test('manual provenance treats punctuation and case differences as the same participant', () => {
  assert.deepEqual(
    buildManualEnteredParticipants({
      awayParticipantName: 'St. John’s Red Storm',
      homeParticipantName: 'st johns red storm',
    }).map((participant) => participant.role),
    ['away'],
  );
});

test('a canonical player prop is admitted without a canonical event', () => {
  // UTV2-1859. This asserted the opposite until UTV2-1856 taught the server to
  // resolve team membership from the provider observation edge instead of from an
  // event browse. The client guard outlived the server rule it mirrored, so the
  // browser refused a submission the server would have accepted and the request
  // was never sent. The refusal that remains is the server's, and it is narrower:
  // only a player whose team relationship the database cannot establish.
  const noEvent = evaluateSubmissionGuards({
    sportId: 'NBA',
    identityMode: 'structured-fallback',
    canonicalEventId: null,
    selectedPlayerId: 'player-123',
  });
  assert.equal(noEvent, null);

  // Inversion: the same player prop with its matchup selected is accepted.
  assert.equal(
    evaluateSubmissionGuards({
      sportId: 'NBA',
      identityMode: 'canonical',
      canonicalEventId: 'evt-abc',
      selectedPlayerId: 'player-123',
    }),
    null,
  );

  // Inversion: a team-sport market with no player still uses the structured
  // fallback and does not need an event.
  assert.equal(
    evaluateSubmissionGuards({
      sportId: 'NBA',
      identityMode: 'structured-fallback',
      canonicalEventId: null,
      team: 'Osceola Magic',
    }),
    null,
  );
});

test('a canonical submission outside team sports is refused without an event', () => {
  const guard = evaluateSubmissionGuards({
    sportId: 'GOLF',
    identityMode: 'structured-fallback',
    canonicalEventId: null,
  });
  assert.equal(guard?.code, 'canonical-without-event-requires-team-sport');
});

test('the client team-sport list matches the API contract it mirrors', async () => {
  // A file read, not an import: apps never import from apps. If the server list
  // changes, this pin fails here instead of the two silently diverging.
  const source = await readFile(
    new URL('../../api/src/smart-form-validation.ts', import.meta.url),
    'utf8',
  );
  const declaration = /const TEAM_SPORTS = new Set\(\[([^\]]*)\]\)/u.exec(source);
  assert.ok(declaration, 'TEAM_SPORTS declaration not found in smart-form-validation.ts');
  const serverSports = [...declaration[1].matchAll(/'([^']+)'/gu)].map((match) => match[1]);
  assert.ok(serverSports.length > 0, 'TEAM_SPORTS parsed as empty');
  assert.deepEqual([...CLIENT_TEAM_SPORT_IDS].sort(), [...serverSports].sort());
  const fights = /const ONE_PERSON_SIDE_SPORTS = new Set\(\[([^\]]*)\]\)/u.exec(source);
  assert.ok(fights, 'ONE_PERSON_SIDE_SPORTS declaration not found in smart-form-validation.ts');
  assert.deepEqual(
    [...CLIENT_ONE_PERSON_SIDE_SPORT_IDS],
    [...fights[1].matchAll(/'([^']+)'/gu)].map((match) => match[1]),
  );
});

test('submitPick prefers the authoritative session bearer over a stored recovery token', () => {
  assert.equal(
    resolveSubmitAuthorization({
      sessionToken: 'session-jwt',
      storedRecoveryToken: 'stale-recovery-jwt',
    }),
    'Bearer session-jwt',
  );

  // Inversion: with no session, the operator-recovery path still works.
  assert.equal(
    resolveSubmitAuthorization({
      sessionToken: null,
      storedRecoveryToken: 'recovery-jwt',
    }),
    'Bearer recovery-jwt',
  );

  // A blank or whitespace-only session token is not a session.
  assert.equal(
    resolveSubmitAuthorization({ sessionToken: '   ', storedRecoveryToken: 'recovery-jwt' }),
    'Bearer recovery-jwt',
  );

  // Neither present: no header at all, rather than a `Bearer ` with nothing.
  assert.equal(
    resolveSubmitAuthorization({ sessionToken: null, storedRecoveryToken: null }),
    null,
  );
});

test('the QA auth bypass is documented under the name the browser bundle can see', async () => {
  const template = await readFile(
    new URL('../.env.example', import.meta.url),
    'utf8',
  );
  // The gate runs in a client component, so only the NEXT_PUBLIC_ name reaches
  // it. Documenting the unprefixed name alone left the bypass silently off.
  assert.match(template, /^NEXT_PUBLIC_SMART_FORM_QA_AUTH_BYPASS=/mu);

  const appManifest = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { scripts: Record<string, string> };
  assert.match(
    appManifest.scripts['test:e2e:fixture'] ?? '',
    /NEXT_PUBLIC_SMART_FORM_QA_AUTH_BYPASS=/u,
  );
});

// ─────────────────────────────────────────────────────────────
// UTV2-1925 — the receipt states server truth, never client form state
// ─────────────────────────────────────────────────────────────

/**
 * Strip comments before a structural assertion.
 *
 * These modules' documentation deliberately *names* the client value they exist
 * to stop reading. A control that could not tell an explanation apart from a
 * dependency would force the explanation out of the code, which is the wrong
 * direction — the comment is the most useful thing in the file. What is
 * asserted is the executable code.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
}

/**
 * The defect these tests pin: `SuccessReceipt` rendered "Track Only — no member
 * delivery" from `submittedValues.trackOnly`, a client form value defaulting to
 * `true`. A server-authorized capper entering the approval-for-delivery path was
 * told, by the UI, that their pick could not be delivered.
 *
 * The assertions are on the DECISION, not on rendered markup, because the
 * decision is where a claim about containment is either earned or invented. A
 * snapshot of the rendered string would pass just as happily against a receipt
 * that read the wrong input and happened to produce the same words.
 */

test('a submission the server enqueued is reported as queued, not as Track Only', () => {
  const d = resolveDeliveryDisposition({
    outboxEnqueued: true,
    lifecycleState: 'queued',
    promotionStatus: 'promoted',
    promotionTarget: 'official-picks',
  });
  assert.equal(d.kind, 'queued');
  assert.match(d.detail, /official-picks/);
  assert.doesNotMatch(d.detail, /no member delivery/i);
});

test('awaiting_approval is reported as awaiting approval, which is the whole defect', () => {
  // This is the exact case the old receipt got wrong. A server-authorized
  // capper's pick lands here, and the UI used to say "no member delivery".
  const d = resolveDeliveryDisposition({
    outboxEnqueued: false,
    lifecycleState: 'awaiting_approval',
    promotionStatus: 'pending',
    promotionTarget: null,
  });
  assert.equal(d.kind, 'awaiting-approval');
  assert.match(d.detail, /operator approves/i);
  assert.doesNotMatch(d.detail, /no member delivery/i);
});

test('a pick with no delivery record reports the observation, not a containment claim', () => {
  // "no delivery record was created" is a fact about THIS submission.
  // "no member delivery" is a claim about a permanent property of the pick.
  // The response carries no distributionMode, so only the first is earned.
  const d = resolveDeliveryDisposition({
    outboxEnqueued: false,
    lifecycleState: 'validated',
    promotionStatus: 'not_eligible',
    promotionTarget: null,
  });
  assert.equal(d.kind, 'not-enqueued');
  assert.match(d.detail, /no delivery record/i);
  assert.doesNotMatch(d.detail, /track only/i);
});

test('a server that said nothing is undetermined, never a reassuring default', () => {
  // An older API build, a trimmed response, a proxy that dropped fields. None
  // of these is evidence that delivery did not happen.
  for (const input of [
    {},
    { lifecycleState: 'validated' },
    { outboxEnqueued: 'false' },
    { outboxEnqueued: null },
    null,
    undefined,
  ]) {
    const d = resolveDeliveryDisposition(input as never);
    assert.equal(d.kind, 'undetermined', `expected undetermined for ${JSON.stringify(input)}`);
    assert.doesNotMatch(d.detail, /no member delivery/i);
    assert.doesNotMatch(d.detail, /Track Only/i);
  }
});

test('a queued delivery is reported even when the server named no target', () => {
  const d = resolveDeliveryDisposition({ outboxEnqueued: true, promotionTarget: null });
  assert.equal(d.kind, 'queued');
  assert.match(d.detail, /queued to post to members/i);
});

test('enqueued wins over awaiting_approval, because a created record is the stronger fact', () => {
  const d = resolveDeliveryDisposition({
    outboxEnqueued: true,
    lifecycleState: 'awaiting_approval',
    promotionTarget: 'official-picks',
  });
  assert.equal(d.kind, 'queued');
});

test('a server-declared track-only posture is reported as Track Only', () => {
  // The exact response production returned for pick 92789b58 after the Track
  // Only intent guard was deployed. Only the server's posture earns the
  // stronger sentence; the same response without it stays `not-enqueued`.
  const response = {
    outboxEnqueued: false,
    lifecycleState: 'validated',
    promotionStatus: 'suppressed',
    promotionTarget: null,
  };
  const d = resolveDeliveryDisposition({ ...response, deliveryPosture: 'track-only' });
  assert.equal(d.kind, 'track-only');
  assert.match(d.headline, /Track Only/);
  assert.match(d.detail, /never be posted to members/i);

  const withoutPosture = resolveDeliveryDisposition(response);
  assert.equal(withoutPosture.kind, 'not-enqueued');
  assert.doesNotMatch(withoutPosture.detail, /track only/i);
});

test('a refused delivery request is reported with the server reason, never as Track Only', () => {
  const d = resolveDeliveryDisposition({
    outboxEnqueued: false,
    lifecycleState: 'validated',
    deliveryPosture: 'delivery-refused',
    deliveryRefusedReason: 'target-killed',
  });
  assert.equal(d.kind, 'delivery-refused');
  assert.ok(d.kind === 'delivery-refused' && d.reason === 'target-killed');
  assert.match(d.detail, /refused/i);
  assert.match(d.detail, /target-killed/);
  assert.doesNotMatch(d.detail, /track only/i);

  const noReason = resolveDeliveryDisposition({ deliveryPosture: 'delivery-refused' });
  assert.equal(noReason.kind, 'delivery-refused');
  assert.ok(noReason.kind === 'delivery-refused' && noReason.reason === null);
});

test('a created delivery record outranks any posture claim', () => {
  // A response that claimed Track Only while reporting an enqueued row is
  // contradictory; the receipt reports the positive fact, not the reassuring one.
  const d = resolveDeliveryDisposition({
    outboxEnqueued: true,
    deliveryPosture: 'track-only',
    promotionTarget: 'official-picks',
  });
  assert.equal(d.kind, 'queued');
});

test('an unrecognised posture falls back to the response fields', () => {
  const d = resolveDeliveryDisposition({ outboxEnqueued: false, deliveryPosture: 'widened' });
  assert.equal(d.kind, 'not-enqueued');
  const u = resolveDeliveryDisposition({ deliveryPosture: 42 });
  assert.equal(u.kind, 'undetermined');
});

test('the disposition is a function of the server response alone', async () => {
  // A structural control: the module must not import client form state, and the
  // receipt must not reach for `trackOnly` again. The unit assertions above
  // cannot see a second code path added later; this can.
  const module = await readFile(
    new URL('../lib/delivery-disposition.ts', import.meta.url),
    'utf8',
  );
  // Comments are stripped first, on purpose. The module's documentation *names*
  // the client value it exists to stop reading, and a test that could not tell
  // an explanation apart from a dependency would force the explanation out --
  // which is the wrong direction. What is asserted is the executable code.
  const code = stripComments(module);
  for (const forbidden of ['form-schema', 'BetFormValues', 'trackOnly', 'submittedValues']) {
    assert.ok(
      !code.includes(forbidden),
      `delivery-disposition.ts must not reference \`${forbidden}\` in code — it reads the server response only`,
    );
  }
  assert.ok(!/^\s*import\b/m.test(code), 'delivery-disposition.ts must stay dependency-free');

  const receipt = stripComments(
    await readFile(new URL('../app/submit/components/SuccessReceipt.tsx', import.meta.url), 'utf8'),
  );
  assert.ok(
    !/\bv\.trackOnly\b/.test(receipt),
    'SuccessReceipt must not read the client trackOnly value — that is the defect',
  );
  assert.ok(
    receipt.includes('resolveDeliveryDisposition(result)'),
    'SuccessReceipt must derive its delivery statement from the server result',
  );
});

test('the UI never claims a containment property it was not told', async () => {
  // The literal sentence that caused this issue must not reappear anywhere in
  // the submit surface. It asserts a permanent property from a transient one.
  for (const file of [
    '../app/submit/components/SuccessReceipt.tsx',
    '../app/submit/components/BetSlipPanel.tsx',
    '../app/submit/components/BetForm.tsx',
  ]) {
    const source = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.ok(
      !/No member delivery\./i.test(source),
      `${file} must not state "No member delivery." — the server determines delivery, and the receipt reports what it did`,
    );
  }
});

test('describeSubmitFailure says a moved player in words, never by ids', async () => {
  const { describeSubmitFailure, SubmitPickError } = await import('../lib/api-client.ts');
  const moved = new SubmitPickError(
    'player 0eb85b72-6b3b-4e00-959c-6fdf5a45b410 is not assigned to team ae17a8c7-7555-4410-8a44-cff733edae17',
    422, 'SMART_FORM_RELATIONSHIP_INVALID', undefined);
  const text = describeSubmitFailure(moved, { player: 'River Tradewell', team: 'Celtics' });
  assert.match(text, /^River Tradewell is no longer on the Celtics in the current roster\./);
  assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}/);
  assert.match(describeSubmitFailure(moved), /^This player is no longer on that team/);
  // Other refusals, including other relationship ones, keep the API's own words.
  const other = new SubmitPickError('event is not in sport NBA', 422, 'SMART_FORM_RELATIONSHIP_INVALID', undefined);
  assert.equal(describeSubmitFailure(other, { player: 'X', team: 'Y' }), 'event is not in sport NBA');
  assert.equal(describeSubmitFailure(new Error('Submit failed: 500')), 'Submit failed: 500');
  assert.equal(describeSubmitFailure('nope'), 'Unknown error');
});

test('a repeated pick says it was already in, whatever it was saved as', () => {
  const repeat = { duplicate: true, outboxEnqueued: false, lifecycleState: 'validated' };
  for (const [deliveryPosture, words] of [
    ['track-only', /as Track Only/],
    ['delivered', /official pick before.*or posted/],
    ['delivery-refused', /has not been posted/],
    [undefined, /Nothing new was saved/],
  ] as const) {
    const d = resolveDeliveryDisposition({ ...repeat, deliveryPosture });
    assert.equal(d.kind, 'already-saved');
    assert.match(d.detail, words);
  }
});

test('a repeated pick that was posted this time is reported as queued', () => {
  assert.equal(resolveDeliveryDisposition({ duplicate: true, outboxEnqueued: true }).kind, 'queued');
});

test('what the opening screen needs is asked for at once and used once', async () => {
  const asked: string[] = [];
  const restore = installFetchMock(async (url) => {
    asked.push(new URL(url).pathname);
    return Response.json({ data: [] });
  });
  try {
    askForOpeningScreen('NBA', '2027-01-02');
    askForOpeningScreen('NBA', '2027-01-02');
    assert.equal(asked.length, 3);
    await getCatalog();
    await getMatchups('NBA', '2027-01-02');
    await getReferenceDataAvailability('NBA');
    assert.equal(asked.length, 3);
    // Another day, or the same one again, is read new.
    await getMatchups('NBA', '2027-01-03');
    await getMatchups('NBA', '2027-01-02');
    assert.equal(asked.length, 5);
  } finally { restore(); }
});

test('an early read that failed is asked again, and a game asked for early is read once', async () => {
  let failing = true;
  let asked = 0;
  const restore = installFetchMock(async () => {
    asked += 1;
    if (failing) throw new Error('offline');
    return Response.json({ data: { eventId: 'e' } });
  });
  try {
    askForEvent('e');
    failing = false;
    assert.equal((await getEventBrowse('e')).eventId, 'e');
    assert.equal(asked, 2);
    // A live game's address holds the time of asking, so the game is the key.
    askForEvent('e', { recentSince: '2027-01-02T01:00:00Z' });
    await getEventBrowse('e', { recentSince: '2027-01-02T01:00:01Z' });
    assert.equal(asked, 3);
    await getEventBrowse('e');
    assert.equal(asked, 4);
  } finally { restore(); }
});
