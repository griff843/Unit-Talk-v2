import assert from 'node:assert/strict';
import { type APIRequestContext, type Page } from '@playwright/test';
import { chooseTrackOnly, expect, test, leaveTicket, openSetup, openTicket } from './form-test';

// Reference-data behavior remains fixture-backed. Connected submission cases below
// exercise the real local API and read back its isolated in-memory repository.

const apiBaseUrl = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://127.0.0.1:4000';

async function assertIsolatedApiReady(request: APIRequestContext) {
  const response = await request.get(`${apiBaseUrl}/api/health/runtime`);
  expect(response.status(), 'The local API runtime endpoint must be reachable').toBe(200);
  expect(await response.json()).toMatchObject({
    service: 'api',
    persistenceMode: 'in_memory',
    runtimeMode: 'fail_open',
  });
}

async function readPersistedPick(request: APIRequestContext, pickId: string) {
  const response = await request.get(`${apiBaseUrl}/api/picks?status=validated&limit=200`);
  expect(response.status(), 'Persisted-pick lookup must return HTTP 200').toBe(200);
  const payload = await response.json() as { picks?: Array<Record<string, unknown>> };
  const pick = payload.picks?.find((candidate) => candidate['id'] === pickId);
  expect(pick, `Pick ${pickId} must be readable from the API repository after submission`).toBeTruthy();
  return pick as Record<string, unknown>;
}

/**
 * UTV2-1864 -- resolves a canonical participant id from the SAME reference-data
 * endpoint the browser reads and the server validates against.
 *
 * The connected cases below must not mock `/api/reference-data/search/*`. The
 * server re-resolves every structured participant itself
 * (`smart-form-validation.ts:376` / `:406`, via `searchTeams` / `searchPlayers`),
 * so a mocked id the browser sends is refused with
 * `SMART_FORM_RELATIONSHIP_INVALID` no matter how well-formed it looks. The
 * in-memory QA seed mints fresh UUIDs on every server start, so the id also
 * cannot be hardcoded -- it has to be read at run time, from the one source both
 * sides agree on.
 */
async function canonicalParticipantId(
  request: APIRequestContext,
  kind: 'teams' | 'players',
  sportId: string,
  displayName: string,
) {
  const response = await request.get(
    `${apiBaseUrl}/api/reference-data/search/${kind}?sport=${sportId}&q=${encodeURIComponent(displayName)}`,
  );
  expect(response.status(), `canonical ${kind} search must return HTTP 200`).toBe(200);
  const payload = await response.json() as {
    data?: Array<{ participantId: string; displayName: string; teamId?: string | null }>;
  };
  const match = payload.data?.find((row) => row.displayName === displayName);
  expect(match, `${displayName} must exist in the canonical ${kind} catalog`).toBeTruthy();
  return match as { participantId: string; displayName: string; teamId?: string | null };
}

/**
 * Row-asserted identity for a persisted player prop: market, canonical player
 * (participant id and name), stat, line, odds, units and capper attribution.
 * Every value is read back from the persisted pick, not from the request.
 */
function assertPersistedPlayerProp(
  pick: Record<string, unknown>,
  expected: {
    market: string;
    statType: string;
    line: number;
    odds: number;
    units: number;
    sport: string;
    teamId: string;
    playerId: string;
    playerName: string;
  },
) {
  expect(pick['market']).toBe(expected.market);
  expect(pick['line']).toBe(expected.line);
  expect(pick['odds']).toBe(expected.odds);
  expect(pick['stake_units']).toBe(expected.units);
  expect(pick['capper_id'], 'capper attribution must persist on the row').toBe('griff843');
  expect(pick['source']).toBe('smart-form');
  expect(String(pick['selection'])).toContain(expected.playerName);
  expect(pick['metadata']).toMatchObject({
    capper: 'griff843',
    submittedBy: 'griff843',
    distributionMode: 'track-only',
    sport: expected.sport,
    marketType: 'player-prop',
    statType: expected.statType,
    eventId: null,
    teamId: expected.teamId,
    playerId: expected.playerId,
    participantResolution: {
      resolution: 'canonical',
      sportId: expected.sport,
      player: { participantId: expected.playerId, displayName: expected.playerName },
    },
  });
}

async function assertTrackOnlyHasNoOutbox(request: APIRequestContext, pickId: string) {
  const response = await request.get(`${apiBaseUrl}/api/qa/pick-status/${pickId}`);
  expect(response.status(), 'Track Only delivery-state lookup must return HTTP 200').toBe(200);
  expect(await response.json()).toMatchObject({
    pickId,
    status: 'validated',
    outboxId: null,
    outboxStatus: null,
  });
}

test.beforeEach(async ({ page }, testInfo) => {
  const anonymousQa = testInfo.title === 'anonymous QA cannot submit an unattributed pick';
  await page.route('**/api/auth/session', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(anonymousQa ? null : {
      user: { name: 'Griff Test' },
      capperId: 'griff843',
      expires: new Date(Date.now() + 3_600_000).toISOString(),
    }),
  }));
  await page.route('**/api/reference-data/availability?**', async (route) => {
    const sportId = new URL(route.request().url()).searchParams.get('sport') ?? '';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: { sportId, teamsAvailable: true, playersAvailable: true } }),
    });
  });
  if (anonymousQa) return;
  await page.addInitScript(() => {
    const encode = (value: Record<string, unknown>) => btoa(JSON.stringify(value))
      .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    localStorage.setItem('ut_capper_token', `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
      sub: 'griff843', capperId: 'griff843', displayName: 'Griff Test', role: 'capper',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}.test-signature`);
  });
});

const catalog = {
  data: {
    sports: [
      { id: 'NFL', name: 'NFL', marketTypes: ['player-prop', 'moneyline', 'spread', 'total', 'team-total'], statTypes: ['Passing Yards', 'Rushing Yards'], teams: [] },
      { id: 'NBA', name: 'NBA', marketTypes: ['player-prop', 'moneyline', 'spread', 'total', 'team-total'], statTypes: ['Points', 'Assists'], teams: [] },
      { id: 'NCAAF', name: 'NCAAF', marketTypes: ['player-prop', 'moneyline', 'spread', 'total', 'team-total'], statTypes: ['Passing Yards', 'Rushing Yards', 'Receiving Yards'], teams: [] },
      { id: 'MLB', name: 'MLB', marketTypes: ['player-prop', 'moneyline', 'spread', 'total', 'team-total'], statTypes: ['Hits', 'Total Bases', 'Pitching Strikeouts'], teams: [] },
    ],
    sportsbooks: [{ id: 'fanatics', name: 'Fanatics' }],
    ticketTypes: [],
    cappers: [],
  },
};

const ncaafMatchup = {
  eventId: 'event-ncaaf', externalId: 'ncaaf-1', eventName: 'TCU @ UNC',
  eventDate: '2026-09-01', startTime: '2026-09-01T23:00:00.000Z', status: 'scheduled',
  sportId: 'NCAAF', leagueId: 'ncaaf',
  teams: [
    { participantId: 'team-tcu', teamId: 'team-tcu', displayName: 'TCU', role: 'away' },
    { participantId: 'team-unc', teamId: 'team-unc', displayName: 'UNC', role: 'home' },
  ],
};

const ncaafBrowse = {
  ...ncaafMatchup,
  participants: [
    { participantId: 'team-tcu', canonicalId: 'team-tcu', participantType: 'team', displayName: 'TCU', role: 'away', teamId: 'team-tcu', teamName: 'TCU' },
    { participantId: 'team-unc', canonicalId: 'team-unc', participantType: 'team', displayName: 'UNC', role: 'home', teamId: 'team-unc', teamName: 'UNC' },
    { participantId: 'player-tcu-qb', canonicalId: 'player-tcu-qb', participantType: 'player', displayName: 'TCU Quarterback', role: 'away', teamId: 'team-tcu', teamName: 'TCU' },
    { participantId: 'player-unc-qb', canonicalId: 'player-unc-qb', participantType: 'player', displayName: 'UNC Quarterback', role: 'home', teamId: 'team-unc', teamName: 'UNC' },
  ],
  offers: [
    { sportsbookId: 'fanatics', sportsbookName: 'Fanatics', marketTypeId: 'moneyline', marketDisplayName: 'Moneyline', participantId: 'team-tcu', participantName: 'TCU', line: null, overOdds: 125, underOdds: null, snapshotAt: '2026-09-01T22:55:00.000Z', providerKey: 'fixture', providerMarketKey: 'ncaaf-ml-tcu', providerParticipantId: 'team-tcu' },
    { sportsbookId: 'fanatics', sportsbookName: 'Fanatics', marketTypeId: 'moneyline', marketDisplayName: 'Moneyline', participantId: 'team-unc', participantName: 'UNC', line: null, overOdds: -145, underOdds: null, snapshotAt: '2026-09-01T22:55:00.000Z', providerKey: 'fixture', providerMarketKey: 'ncaaf-ml-unc', providerParticipantId: 'team-unc' },
    { sportsbookId: 'fanatics', sportsbookName: 'Fanatics', marketTypeId: 'player.passing_yards', marketDisplayName: 'Passing Yards', participantId: 'player-tcu-qb', participantName: 'TCU Quarterback', line: 245.5, overOdds: -110, underOdds: -110, snapshotAt: '2026-09-01T22:55:00.000Z', providerKey: 'fixture', providerMarketKey: 'ncaaf-pass', providerParticipantId: 'player-tcu-qb' },
  ],
};

async function routeNcaaf(page: Page, submitted: { value: Record<string, unknown> | null }) {
  await page.route('**/api/reference-data/catalog', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalog) }));
  await page.route('**/api/reference-data/matchups?**', (route) => {
    const sport = new URL(route.request().url()).searchParams.get('sport');
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: sport === 'NCAAF' ? [ncaafMatchup] : [] }),
    });
  });
  await page.route('**/api/reference-data/events/event-ncaaf/browse*', (route) => {
    expect(
      new URL(route.request().url()).searchParams.get('recentSince'),
      'A past-start scheduled event must request only recent offers instead of silently using stale prices',
    ).toBeTruthy();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: ncaafBrowse }) });
  });
  await page.route('**/api/submissions', async (route) => {
    submitted.value = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: { submissionId: 'sub-ncaaf', pickId: 'pick-ncaaf', lifecycleState: 'validated' } }) });
  });
}

test('mobile NCAAF moneyline preserves canonical IDs and Track Only', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const submitted: { value: Record<string, unknown> | null } = { value: null };
  await routeNcaaf(page, submitted);
  await page.goto('/submit');
  await openSetup(page);
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();
  await page.getByRole('button', { name: 'NCAAF' }).click();
  await openSetup(page);
  await page.getByLabel('Date').fill('2026-09-01');
  await page.getByRole('button', { name: /TCU @ UNC/i }).click();
  await page.screenshot({ path: '../../.out/smart-form-preview/regression/02-authenticated-smart-form-shell.png', fullPage: true });
  await page.screenshot({ path: '../../.out/smart-form-preview/regression/03-ncaaf-structured-matchup.png', fullPage: true });
  await page.getByRole('button', { name: /Moneyline/i }).first().click();
  await page.getByRole('button', { name: /TCU Fanatics \+125/i }).click();
  await openTicket(page);
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  await page.screenshot({ path: '../../.out/smart-form-preview/regression/04-ncaaf-moneyline-mobile.png', fullPage: true });
  await page.locator('[data-testid="smart-form-submit-button"]:visible').click();
  await expect(page.getByRole('heading', { name: 'Pick saved', exact: true })).toBeVisible();
  const metadata = submitted.value?.['metadata'] as Record<string, unknown>;
  expect(metadata['distributionMode']).toBe('track-only');
  expect(metadata['eventId']).toBe('event-ncaaf');
  expect(metadata['teamId']).toBe('team-tcu');
  expect(metadata['participantResolution']).toMatchObject({ resolution: 'canonical', sportId: 'NCAAF', eventId: 'event-ncaaf' });
});

test('mobile NCAAF player prop submits canonical event, team, and player IDs', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const submitted: { value: Record<string, unknown> | null } = { value: null };
  await routeNcaaf(page, submitted);
  await page.goto('/submit');
  await openSetup(page);
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();
  await page.getByRole('button', { name: 'NCAAF' }).click();
  await openSetup(page);
  await page.getByLabel('Date').fill('2026-09-01');
  await page.getByRole('button', { name: /TCU @ UNC/i }).click();
  await page.getByRole('button', { name: /Player Prop/i }).first().click();
  await page.getByRole('searchbox', { name: 'Find a player' }).fill('tcu');
  await expect(page.locator('.price-row')).toHaveCount(1);
  await page.getByRole('button', { name: 'Over -110', exact: true }).click();
  await openTicket(page);
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  await page.locator('[data-testid="smart-form-submit-button"]:visible').click();

  await expect(page.getByRole('heading', { name: 'Pick saved', exact: true })).toBeVisible();
  const metadata = submitted.value?.['metadata'] as Record<string, unknown>;
  expect(metadata).toMatchObject({
    distributionMode: 'track-only',
    eventId: 'event-ncaaf',
    teamId: 'team-tcu',
    playerId: 'player-tcu-qb',
    participantResolution: {
      resolution: 'canonical',
      sportId: 'NCAAF',
      eventId: 'event-ncaaf',
      team: { participantId: 'team-tcu' },
      player: { participantId: 'player-tcu-qb', teamId: 'team-tcu' },
    },
  });
});

test('NCAAF team selection filters incompatible players', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await routeNcaaf(page, { value: null });
  await page.goto('/submit');
  await openSetup(page);
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();
  await page.getByRole('button', { name: 'NCAAF' }).click();
  await openSetup(page);
  await page.getByLabel('Date').fill('2026-09-01');
  await page.getByRole('button', { name: /TCU @ UNC/i }).click();
  await page.getByRole('button', { name: /Player Prop/i }).first().click();
  await page.getByRole('button', { name: /TCU/i }).click();
  const offers = page.locator('.price-row');
  await expect(offers).toHaveCount(1);
  await expect(offers).toContainText('TCU Quarterback');
  await offers.getByRole('button', { name: /^Over/ }).click();
  await expect(page.getByPlaceholder('Type a player name')).toHaveValue('TCU Quarterback');
  await page.getByRole('button', { name: 'UNC', exact: true }).click();
  await expect(page.getByPlaceholder('Type a player name')).toHaveValue('');
  await expect(offers).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'TCU Quarterback' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'UNC Quarterback' })).toBeVisible();
  await page.screenshot({ path: '../../.out/smart-form-preview/regression/05-ncaaf-team-player-filter.png', fullPage: true });
});

test('switching sports clears the selected canonical matchup', async ({ page }) => {
  await routeNcaaf(page, { value: null });
  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();
  await page.getByRole('button', { name: 'NCAAF' }).click();
  await page.getByLabel('Date').fill('2026-09-01');
  await page.getByRole('button', { name: /TCU @ UNC/i }).click();
  await expect(page.getByRole('button', { name: 'Change game' })).toBeVisible();

  await page.getByRole('button', { name: 'MLB', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Change game' })).toHaveCount(0);
  await expect(page.getByText('TCU @ UNC', { exact: true })).toHaveCount(0);
  await expect(page.getByText('No games are listed here for 2026-09-01. Build your matchup with the team fields below.')).toBeVisible();
});

test('desktop MLB structured canonical event entry remains available', async ({ page }) => {
  const submittedPayloads: Record<string, unknown>[] = [];
  const mlbMatchup = {
    eventId: 'event-mlb', externalId: 'mlb-1', eventName: 'Yankees @ Red Sox', eventDate: '2026-09-01',
    startTime: '2026-09-01T23:10:00.000Z', status: 'scheduled', sportId: 'MLB', leagueId: 'mlb',
    teams: [
      { participantId: 'team-yankees', teamId: 'team-yankees', displayName: 'Yankees', role: 'away' },
      { participantId: 'team-red-sox', teamId: 'team-red-sox', displayName: 'Red Sox', role: 'home' },
    ],
  };
  await page.route('**/api/reference-data/catalog', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalog) }));
  await page.route('**/api/reference-data/matchups?**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [mlbMatchup] }) }));
  await page.route('**/api/reference-data/events/event-mlb/browse*', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: { ...mlbMatchup, participants: [
    { participantId: 'team-yankees', canonicalId: 'team-yankees', participantType: 'team', displayName: 'Yankees', role: 'away', teamId: 'team-yankees', teamName: 'Yankees' },
    { participantId: 'team-red-sox', canonicalId: 'team-red-sox', participantType: 'team', displayName: 'Red Sox', role: 'home', teamId: 'team-red-sox', teamName: 'Red Sox' },
  ], offers: [] } }) }));
  await page.route('**/api/submissions', async (route) => {
    submittedPayloads.push(route.request().postDataJSON() as Record<string, unknown>);
    const isDeliveryRequest = submittedPayloads.length === 1;
    await route.fulfill({
      status: 200,
      json: {
        ok: true,
        data: {
          submissionId: `sub-mlb-${submittedPayloads.length}`,
          pickId: `pick-mlb-${submittedPayloads.length}`,
          lifecycleState: 'validated',
          outboxEnqueued: false,
          deliveryPosture: isDeliveryRequest ? 'delivery-refused' : 'track-only',
          ...(isDeliveryRequest ? { deliveryRefusedReason: 'target-killed' } : {}),
        },
      },
    });
  });
  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();
  await page.getByRole('button', { name: 'MLB', exact: true }).click();
  await page.getByLabel('Date').fill('2026-09-01');
  await page.getByRole('button', { name: /Yankees @ Red Sox/i }).click();
  await expect(page.locator('.live-card .pick-who').getByText('Yankees @ Red Sox', { exact: true })).toBeVisible();
  await page.screenshot({ path: '../../.out/smart-form-preview/regression/06-mlb-structured-desktop.png', fullPage: true });
  await page.getByRole('button', { name: /Moneyline/i }).first().click();
  await page.getByRole('button', { name: /Yankees.*fanatics.*Manual odds/i }).click();
  // Neither is chosen for the capper, on the first pick or the next one.
  assert.equal(await page.getByRole('radio', { name: /^Track Only/ }).isChecked(), false);
  assert.equal(await page.getByRole('radio', { name: /^Official pick/ }).isChecked(), false);
  await page.locator('input[name="odds"]').fill('-110');
  await page.getByRole('button', { name: '8', exact: true }).click();
  await page.getByRole('radio', { name: /^Official pick/ }).check();
  assert.equal(await page.getByRole('radio', { name: /^Official pick/ }).isChecked(), true);
  await page.locator('[data-testid="smart-form-submit-button"]:visible').first().click();
  await expect(page.getByTestId('delivery-disposition')).toBeVisible();
  const deliveryDisposition = page.getByTestId('delivery-disposition');
  assert.equal(await deliveryDisposition.isVisible(), true);
  assert.equal(await deliveryDisposition.getAttribute('data-disposition'), 'delivery-refused');
  assert.equal(await page.getByRole('heading', { name: 'Saved, delivery refused' }).isVisible(), true);
  assert.match((await deliveryDisposition.textContent()) ?? '', /target-killed/);

  const firstMetadata = submittedPayloads[0]?.['metadata'] as Record<string, unknown>;
  assert.equal(firstMetadata?.['distributionMode'], 'delivery-eligible');

  await page.getByRole('button', { name: 'Submit Another Pick' }).click();
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();
  await page.getByRole('button', { name: 'MLB', exact: true }).click();
  await page.getByLabel('Date').fill('2026-09-01');
  await page.getByRole('button', { name: /Yankees @ Red Sox/i }).click();
  await page.getByRole('button', { name: /Moneyline/i }).first().click();
  await page.getByRole('button', { name: /Yankees.*fanatics.*Manual odds/i }).click();
  // Neither is chosen for the capper, on the first pick or the next one.
  assert.equal(await page.getByRole('radio', { name: /^Track Only/ }).isChecked(), false);
  assert.equal(await page.getByRole('radio', { name: /^Official pick/ }).isChecked(), false);
  await page.locator('input[name="odds"]').fill('-110');
  await page.getByRole('button', { name: '8', exact: true }).click();
  await page.getByRole('radio', { name: /^Official pick/ }).check();
  assert.equal(await page.getByRole('radio', { name: /^Official pick/ }).isChecked(), true);
  await chooseTrackOnly(page);
  assert.equal(await page.getByRole('radio', { name: /^Track Only/ }).isChecked(), true);
  await page.locator('[data-testid="smart-form-submit-button"]:visible').first().click();
  await expect(page.getByTestId('delivery-disposition')).toBeVisible();
  assert.equal(await page.getByRole('heading', { name: 'Saved as Track Only' }).isVisible(), true);

  const metadata = submittedPayloads[1]?.['metadata'] as Record<string, unknown>;
  expect(metadata).toMatchObject({
    distributionMode: 'track-only',
    eventId: 'event-mlb',
    teamId: 'team-yankees',
    participantResolution: {
      resolution: 'canonical',
      sportId: 'MLB',
      eventId: 'event-mlb',
      team: { participantId: 'team-yankees' },
    },
  });
});

test('structured fallback persists canonical side IDs with signed spread values and no delivery', async ({ page, request }) => {
  await assertIsolatedApiReady(request);
  await page.route('**/api/reference-data/catalog', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(catalog),
  }));
  await page.route('**/api/reference-data/matchups?**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ data: [] }),
  }));
  // UTV2-1864: deliberately NOT mocked. This case asserts a persisted row, and the
  // server re-resolves both sides against its own reference data, so a mocked
  // participant id is refused with SMART_FORM_RELATIONSHIP_INVALID. Before this
  // lane the two ids below were mocked as `team:NBA:Celtics` / `team:NBA:Knicks`
  // and the submission returned 422 -- invisible because the e2e gate defaults off.
  const celtics = await canonicalParticipantId(request, 'teams', 'NBA', 'Celtics');
  const knicks = await canonicalParticipantId(request, 'teams', 'NBA', 'Knicks');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/submit');
  await page.getByRole('button', { name: 'NBA' }).click();
  await openSetup(page);
  await page.getByRole('button', { name: 'Manual entry' }).click();
  await expect(page.getByLabel('Away Team')).toBeVisible();
  await page.getByLabel('Away Team').fill('Celtics');
  await page.getByRole('button', { name: /Celtics\s+team/i }).click();
  await page.getByLabel('Home Team').fill('Knicks');
  await page.getByRole('button', { name: /Knicks\s+team/i }).click();
  await expect(page.getByTestId('canonical-matchup-builder').getByText('Celtics @ Knicks', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: /Spread/i }).first().click();
  await expect(page.getByLabel('Matchup')).toHaveValue('Celtics @ Knicks');
  await expect(page.getByLabel('Matchup')).toHaveAttribute('readonly', '');
  await page.getByTestId('manual-matchup-team-choices').getByRole('button', { name: 'Celtics', exact: true }).click();

  const lineInput = page.locator('input[name="line"]');
  const oddsInput = page.locator('input[name="odds"]');
  await expect(lineInput).toHaveAttribute('inputmode', 'decimal');
  await expect(lineInput).toHaveAttribute('pattern');
  await expect(oddsInput).toHaveAttribute('inputmode', 'decimal');
  await expect(oddsInput).toHaveAttribute('pattern');
  await lineInput.fill('-3.5');
  await openTicket(page);
  await oddsInput.fill('+105');
  await openTicket(page);
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  const submissionResponsePromise = page.waitForResponse((response) =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/submissions');
  await page.locator('[data-testid="smart-form-submit-button"]:visible').click();
  const submissionResponse = await submissionResponsePromise;
  expect(submissionResponse.status(), 'Browser submission must reach the real local API').toBe(201);
  const submission = await submissionResponse.json() as {
    data: { pickId: string; lifecycleState: string; outboxEnqueued: boolean };
  };
  await expect(page.getByRole('heading', { name: 'Saved as Track Only', exact: true })).toBeVisible();

  expect(submission.data).toMatchObject({ lifecycleState: 'validated', outboxEnqueued: false });
  const persistedPick = await readPersistedPick(request, submission.data.pickId);
  expect(persistedPick['line']).toBe(-3.5);
  expect(persistedPick['odds']).toBe(105);
  const metadata = persistedPick['metadata'] as Record<string, unknown>;
  expect(metadata).toMatchObject({
    distributionMode: 'track-only',
    eventId: null,
    teamId: celtics.participantId,
    playerId: null,
    participantResolution: {
      resolution: 'canonical',
      sportId: 'NBA',
      eventId: null,
      eventName: 'Celtics @ Knicks',
      away: { participantId: celtics.participantId, displayName: 'Celtics' },
      home: { participantId: knicks.participantId, displayName: 'Knicks' },
      team: { participantId: celtics.participantId, displayName: 'Celtics' },
      player: null,
    },
  });
  await assertTrackOnlyHasNoOutbox(request, submission.data.pickId);
});

test('manual participant override persists honest unresolved provenance without canonical IDs', async ({ page, request }) => {
  await assertIsolatedApiReady(request);
  await page.route('**/api/reference-data/catalog', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalog) }));
  await page.route('**/api/reference-data/matchups?**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [] }) }));
  await page.route('**/api/reference-data/search/teams?**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [] }) }));
  await page.goto('/submit');
  await page.getByRole('button', { name: 'NCAAF' }).click();
  await page.getByRole('button', { name: 'Manual entry' }).click();
  await expect(page.getByTestId('coverage-gap-manual-entry')).toHaveCount(0);
  await page.getByLabel('Away Team').fill('Temple');
  await expect(page.getByText('No canonical team found for “Temple”.', { exact: true })).toBeVisible();
  await page.getByLabel('Home Team').fill('Navy');
  await expect(page.getByText('No canonical team found for “Navy”.', { exact: true })).toBeVisible();
  await page.getByTestId('coverage-gap-manual-entry').click();
  await expect(page.getByText('Manual team entry', { exact: true })).toBeVisible();
  await expect(page.getByText('Unresolved team identities — saved as manual entries without canonical IDs. Check both names before submitting.')).toBeVisible();
  await page.screenshot({ path: '../../.out/smart-form-preview/regression/07-manual-participant-override.png', fullPage: true });
  await page.getByRole('button', { name: /Moneyline/i }).first().click();
  await expect(page.getByLabel('Matchup')).toHaveValue('Temple @ Navy');
  await page.getByTestId('manual-matchup-team-choices').getByRole('button', { name: 'Navy', exact: true }).click();
  await page.locator('input[name="odds"]').fill('-120');
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  const submissionResponsePromise = page.waitForResponse((response) =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/submissions');
  await page.locator('[data-testid="smart-form-submit-button"]:visible').first().click();
  const submissionResponse = await submissionResponsePromise;
  expect(submissionResponse.status(), 'Browser submission must reach the real local API').toBe(201);
  const submission = await submissionResponse.json() as {
    data: { pickId: string; lifecycleState: string; outboxEnqueued: boolean };
  };
  await expect(page.getByRole('heading', { name: 'Saved as Track Only', exact: true })).toBeVisible();

  expect(submission.data).toMatchObject({ lifecycleState: 'validated', outboxEnqueued: false });
  const persistedPick = await readPersistedPick(request, submission.data.pickId);
  const metadata = persistedPick['metadata'] as Record<string, unknown>;
  expect(metadata['distributionMode']).toBe('track-only');
  expect(metadata['eventId']).toBeNull();
  expect(metadata['teamId']).toBeNull();
  expect(metadata['playerId']).toBeNull();
  expect(metadata['participantResolution']).toMatchObject({
    resolution: 'manual',
    sportId: 'NCAAF',
    eventId: null,
    manualOverride: true,
    reason: 'canonical-coverage-gap',
    enteredEventName: 'Temple @ Navy',
  });
  // UTV2-1850: this test already typed `-120` into the odds control and then asserted
  // nothing about it. Filling a control proves the control accepts the keystrokes; it
  // does not prove the sign survived the schema, the request body, the API and the
  // repository. Assert the persisted value, and assert it is negative on its own so a
  // regression that drops the sign fails here rather than in a matchObject that would
  // still pass on `120`.
  expect(persistedPick['odds']).toBe(-120);
  await assertTrackOnlyHasNoOutbox(request, submission.data.pickId);
});

// UTV2-1850 -- UTV2-1842 acceptance 8: "Signed American odds (-110) are enterable on a
// mobile browser and persist as -110. Verified through the browser control and the
// persisted row."
//
// Neither half was asserted anywhere before this test. The structured-fallback case
// above asserts a *positive* value (`+105` -> `105`), which cannot fail on a dropped
// minus sign, and the manual case above filled `-120` without reading it back at all.
// The defect UTV2-1842 recorded is specifically mobile: `inputMode="numeric"` renders a
// digits-only keypad with no minus key, so `-110` is unenterable on a phone. The
// browser-control half of the assertion is therefore `inputmode="text"` plus a pattern
// that admits a sign, measured on a phone-sized viewport; the persisted half is the row
// read back out of the API's own repository.
test('mobile manual coverage-gap submission persists signed negative odds and creates no delivery', async ({ page, request }) => {
  await assertIsolatedApiReady(request);
  await page.route('**/api/reference-data/catalog', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalog) }));
  await page.route('**/api/reference-data/matchups?**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [] }) }));
  await page.route('**/api/reference-data/search/teams?**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [] }) }));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/submit');
  await page.getByRole('button', { name: 'NCAAF' }).click();
  await openSetup(page);
  await page.getByRole('button', { name: 'Manual entry' }).click();
  await page.getByLabel('Away Team').fill('Temple');
  await expect(page.getByText('No canonical team found for \u201cTemple\u201d.', { exact: true })).toBeVisible();
  await page.getByLabel('Home Team').fill('Navy');
  await expect(page.getByText('No canonical team found for \u201cNavy\u201d.', { exact: true })).toBeVisible();
  await page.getByTestId('coverage-gap-manual-entry').click();

  await page.getByRole('button', { name: /Moneyline/i }).first().click();
  await expect(page.getByLabel('Matchup')).toHaveValue('Temple @ Navy');
  await page.getByTestId('manual-matchup-team-choices').getByRole('button', { name: 'Navy', exact: true }).click();

  // The browser-control half. `inputmode="numeric"` is the defect; anything that admits
  // a sign is the fix, so assert the attribute that governs the mobile keypad rather
  // than assuming the fill below could only have succeeded one way.
  const oddsInput = page.locator('input[name="odds"]');
  await expect(oddsInput, 'a numeric inputmode renders a keypad with no minus key on a phone').toHaveAttribute('inputmode', 'decimal');
  await expect(oddsInput).toHaveAttribute('pattern');
  await openTicket(page);
  await oddsInput.fill('-110');
  await expect(oddsInput, 'the control must retain the sign it was given').toHaveValue('-110');

  await openTicket(page);
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  const submissionResponsePromise = page.waitForResponse((response) =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/submissions');
  // The phone viewport renders the mobile submit control, not the desktop one carrying
  // `data-testid="smart-form-submit-button"`, so address it by role the way the other
  // mobile cases in this file do.
  await page.locator('[data-testid="smart-form-submit-button"]:visible').click();
  const submissionResponse = await submissionResponsePromise;
  expect(submissionResponse.status(), 'Browser submission must reach the real local API').toBe(201);
  const submission = await submissionResponse.json() as {
    data: { pickId: string; lifecycleState: string; outboxEnqueued: boolean };
  };
  await expect(page.getByRole('heading', { name: 'Saved as Track Only', exact: true })).toBeVisible();
  expect(submission.data).toMatchObject({ lifecycleState: 'validated', outboxEnqueued: false });

  // The persisted half.
  const persistedPick = await readPersistedPick(request, submission.data.pickId);
  expect(persistedPick['odds'], 'the minus sign must survive schema, request, API and repository').toBe(-110);
  const metadata = persistedPick['metadata'] as Record<string, unknown>;
  expect(metadata['distributionMode']).toBe('track-only');
  expect(metadata['participantResolution']).toMatchObject({
    resolution: 'manual',
    manualOverride: true,
    reason: 'canonical-coverage-gap',
  });
  await assertTrackOnlyHasNoOutbox(request, submission.data.pickId);
});

test('failed participant search is retryable and never offers coverage-gap entry', async ({ page }) => {
  await page.route('**/api/reference-data/catalog', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalog) }));
  await page.route('**/api/reference-data/matchups?**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [] }) }));
  await page.route('**/api/reference-data/search/teams?**', (route) => route.fulfill({
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ error: { message: 'Canonical participant search is temporarily unavailable' } }),
  }));

  await page.goto('/submit');
  await page.getByRole('button', { name: 'NCAAF' }).click();
  await page.getByRole('button', { name: 'Manual entry' }).click();
  await page.getByLabel('Away Team').fill('TCU');
  await expect(page.getByText('Search failed: Canonical participant search is temporarily unavailable.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again', exact: true })).toBeVisible();
  await expect(page.getByTestId('coverage-gap-manual-entry')).toHaveCount(0);
  await expect(page.getByText('Manual team entry', { exact: true })).toHaveCount(0);
});

test('structured manual entry rejects the same canonical participant on both sides', async ({ page }) => {
  await page.route('**/api/reference-data/catalog', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalog) }));
  await page.route('**/api/reference-data/matchups?**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [] }) }));
  await page.route('**/api/reference-data/search/teams?**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ data: [
      { participantId: 'team-tcu', displayName: 'TCU', participantType: 'team' },
      { participantId: 'team-unc', displayName: 'UNC', participantType: 'team' },
    ] }),
  }));

  await page.goto('/submit');
  await page.getByRole('button', { name: 'NCAAF' }).click();
  await page.getByRole('button', { name: 'Manual entry' }).click();
  await page.getByLabel('Away Team').fill('TCU');
  await page.getByRole('button', { name: /TCU\s+team/i }).click();
  await page.getByLabel('Home Team').fill('TCU');
  await page.getByRole('button', { name: /TCU\s+team/i }).click();

  await expect(page.getByText('Choose a different participant', { exact: true })).toBeVisible();
  await expect(page.getByText('Choose different teams for the away and home sides.', { exact: true })).toBeVisible();
  await expect(page.getByText('Derived matchup', { exact: true })).toHaveCount(0);
});

const mmaCatalog = {
  data: {
    ...catalog.data,
    sports: [
      ...catalog.data.sports,
      { id: 'MMA', name: 'MMA', marketTypes: ['moneyline'], statTypes: [], teams: [] },
    ],
  },
};

const fighters = [
  { participantId: 'fighter-a', displayName: 'Fighter A', participantType: 'player', teamId: null },
  { participantId: 'fighter-b', displayName: 'Fighter B', participantType: 'player', teamId: null },
];

async function openMma(page: Page, matchups: unknown[] = []) {
  const json = (data: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(data) });
  const submitted: Array<Record<string, unknown>> = [];
  await page.route('**/api/reference-data/catalog', (route) => route.fulfill(json(mmaCatalog)));
  await page.route('**/api/reference-data/matchups?**', (route) => route.fulfill(json({ data: matchups })));
  await page.route('**/api/reference-data/search/players?**', (route) => {
    const query = new URL(route.request().url()).searchParams.get('q')?.toLowerCase() ?? '';
    return route.fulfill(json({ data: fighters.filter((fighter) => fighter.displayName.toLowerCase().includes(query)) }));
  });
  await page.route('**/api/submissions', (route) => {
    submitted.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill(json({ data: { submissionId: 'sub-mma', pickId: 'pick-mma', lifecycleState: 'validated' } }));
  });
  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();
  await page.getByRole('button', { name: 'MMA', exact: true }).click();
  return submitted;
}

async function submitFight(page: Page) {
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  await page.locator('[data-testid="smart-form-submit-button"]:visible').first().click();
  await expect(page.getByRole('heading', { name: 'Pick saved', exact: true })).toBeVisible();
}

const fighterIdentity = (id: string, displayName: string) => ({ participantId: id, displayName, participantType: 'player', teamId: null });

test('two known fighters are searched and sent as players, without a listed fight', async ({ page }) => {
  const submitted = await openMma(page);
  await expect(page.getByText('Build matchup from fighters', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Away Team')).toHaveCount(0);
  await page.getByLabel('Away Fighter').fill('Fighter A');
  await page.getByRole('button', { name: /Fighter A\s+player/i }).click();
  await page.getByLabel('Home Fighter').fill('Fighter Z');
  await expect(page.getByTestId('one-fighter-missing')).toBeVisible();
  await page.getByLabel('Home Fighter').fill('Fighter B');
  await page.getByRole('button', { name: /Fighter B\s+player/i }).click();
  await expect(page.getByTestId('one-fighter-missing')).toHaveCount(0);
  await page.getByRole('button', { name: /Moneyline/i }).first().click();
  await page.getByRole('group', { name: 'Fighter to Win' }).getByRole('button', { name: 'Fighter B' }).click();
  await page.locator('input[name="odds"]').fill('-115');
  await submitFight(page);

  expect(submitted).toHaveLength(1);
  expect(submitted[0]).toMatchObject({ market: 'moneyline', selection: 'Fighter B', eventName: 'Fighter A @ Fighter B' });
  const metadata = submitted[0]!['metadata'] as Record<string, unknown>;
  expect(metadata).toMatchObject({ player: 'Fighter B', playerId: 'fighter-b', teamId: null });
  expect(metadata['team']).toBeUndefined();
  expect(metadata['participantResolution']).toMatchObject({
    resolution: 'canonical', sportId: 'MMA', eventId: null, team: null,
    away: fighterIdentity('fighter-a', 'Fighter A'),
    home: fighterIdentity('fighter-b', 'Fighter B'),
    player: fighterIdentity('fighter-b', 'Fighter B'),
  });
});

test('two unknown fighters can still be entered by hand', async ({ page }) => {
  const submitted = await openMma(page);
  await page.getByLabel('Away Fighter').fill('Unknown One');
  await page.getByLabel('Home Fighter').fill('Unknown Two');
  await page.getByTestId('coverage-gap-manual-entry').click();
  await page.getByRole('button', { name: /Moneyline/i }).first().click();
  await page.getByRole('group', { name: 'Fighter to Win' }).getByRole('button', { name: 'Unknown Two' }).click();
  await page.locator('input[name="odds"]').fill('140');
  await submitFight(page);

  const metadata = submitted[0]!['metadata'] as Record<string, unknown>;
  expect(metadata['participantResolution']).toMatchObject({
    resolution: 'manual', sportId: 'MMA', enteredEventName: 'Unknown One @ Unknown Two',
    enteredParticipants: [{ role: 'away', displayName: 'Unknown One' }, { role: 'home', displayName: 'Unknown Two' }],
  });
});

test('a listed fight shows a price for each fighter and saves the picked one', async ({ page }) => {
  const matchup = {
    eventId: 'event-ufc', externalId: 'ufc-1', eventName: 'Fighter A vs. Fighter B',
    eventDate: '2026-12-26', startTime: null, status: 'scheduled', sportId: 'MMA', leagueId: null,
    teams: [
      { participantId: 'fighter-a', teamId: null, displayName: 'Fighter A', role: 'away' },
      { participantId: 'fighter-b', teamId: null, displayName: 'Fighter B', role: 'home' },
    ],
  };
  const offer = (participantId: string, participantName: string, overOdds: number) => ({
    sportsbookId: 'fanatics', sportsbookName: 'Fanatics', marketTypeId: 'moneyline', marketDisplayName: 'Moneyline',
    participantId, participantName, line: null, overOdds, underOdds: null, snapshotAt: new Date().toISOString(),
    providerKey: 'sgo', providerMarketKey: 'points-all-game-ml', providerParticipantId: null,
  });
  await page.route('**/api/reference-data/events/event-ufc/browse**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ data: {
      ...matchup,
      participants: matchup.teams.map((side) => ({ ...side, canonicalId: side.participantId, participantType: 'player', teamName: null })),
      offers: [offer('fighter-a', 'Fighter A', -150), offer('fighter-b', 'Fighter B', 130)],
      offersState: { status: 'live', lastObservedAt: new Date().toISOString() },
    } }),
  }));
  const submitted = await openMma(page, [matchup]);
  await page.getByRole('button', { name: /Fighter A.*Fighter B/i }).first().click();
  await page.getByRole('button', { name: /Moneyline/i }).first().click();
  await page.getByRole('button', { name: /Fighter B[\s\S]*\+130/ }).first().click();
  await expect(page.locator('input[name="odds"]')).toHaveValue(/130/);
  await submitFight(page);

  expect(submitted[0]).toMatchObject({ market: 'moneyline', selection: 'Fighter B', odds: 130 });
  expect((submitted[0]!['metadata'] as Record<string, unknown>)['participantResolution']).toMatchObject({
    eventId: 'event-ufc', team: null,
    away: fighterIdentity('fighter-a', 'Fighter A'),
    home: fighterIdentity('fighter-b', 'Fighter B'),
    player: fighterIdentity('fighter-b', 'Fighter B'),
  });
});

test('non-team sport without a slate remains reachable through explicit manual provenance', async ({ page }) => {
  await page.route('**/api/reference-data/availability?**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ data: { sportId: 'MMA', teamsAvailable: false, playersAvailable: false } }),
  }));
  let submittedPayload: Record<string, unknown> | null = null;
  await page.route('**/api/reference-data/catalog', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(mmaCatalog),
  }));
  await page.route('**/api/reference-data/matchups?**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ data: [] }),
  }));
  await page.route('**/api/submissions', async (route) => {
    submittedPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: { submissionId: 'sub-mma', pickId: 'pick-mma', lifecycleState: 'validated' } }),
    });
  });

  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();
  await page.getByRole('button', { name: 'MMA', exact: true }).click();
  await expect(page.getByText('Event details', { exact: true })).toBeVisible();
  await expect(page.getByText(/Enter the MMA event and competitors exactly/i)).toBeVisible();
  await expect(page.getByText(/enter your event and competitors below/i).first()).toBeVisible();
  await expect(page.getByLabel('Away Team')).toHaveCount(0);
  await expect(page.getByLabel('Home Team')).toHaveCount(0);
  await page.getByRole('button', { name: /Moneyline/i }).first().click();
  await page.getByLabel('Matchup').fill('Fighter A vs Fighter B');
  await page.getByLabel('Fighter to Win').fill('Fighter A');
  await page.locator('input[name="odds"]').fill('-115');
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  await page.locator('[data-testid="smart-form-submit-button"]:visible').first().click();
  await expect(page.getByRole('heading', { name: 'Pick saved', exact: true })).toBeVisible();

  const metadata = submittedPayload?.['metadata'] as Record<string, unknown>;
  expect(metadata['participantResolution']).toMatchObject({
    resolution: 'manual',
    sportId: 'MMA',
    eventId: null,
    manualOverride: true,
    enteredEventName: 'Fighter A vs Fighter B',
  });
});

test('changing the selected team clears the dependent canonical player', async ({ page }) => {
  await page.route('**/api/reference-data/catalog', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(catalog),
  }));
  await page.route('**/api/reference-data/matchups?**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ data: [] }),
  }));
  await page.route('**/api/reference-data/search/teams?**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ data: [
      { participantId: 'team-tcu', displayName: 'TCU', participantType: 'team' },
      { participantId: 'team-unc', displayName: 'UNC', participantType: 'team' },
    ] }),
  }));
  await page.route('**/api/reference-data/search/players?**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ data: [
      { participantId: 'player-tcu-qb', displayName: 'TCU Quarterback', participantType: 'player', teamId: 'team-tcu' },
    ] }),
  }));

  await page.goto('/submit');
  await page.getByRole('button', { name: 'NCAAF', exact: true }).click();
  await page.getByLabel('Away Team').fill('TCU');
  await page.getByRole('button', { name: /TCU\s+team/i }).first().click();
  await page.getByLabel('Home Team').fill('UNC');
  await page.getByRole('button', { name: /UNC\s+team/i }).first().click();
  await page.getByRole('button', { name: /Player Prop/i }).first().click();
  await page.getByTestId('manual-matchup-team-choices').getByRole('button', { name: 'TCU', exact: true }).click();
  await page.getByLabel('Player', { exact: true }).fill('TCU');
  await page.getByRole('button', { name: /TCU Quarterback/i }).click();
  await expect(page.getByLabel('Player', { exact: true })).toHaveValue('TCU Quarterback');

  // Since UTV2-1895 the Team field is the matchup's two-team button group, so a team
  // can no longer be edited into an unresolved free-text value. Switching to the
  // other canonical team must still drop the player bound to the previous team.
  const teamChoices = page.getByTestId('manual-matchup-team-choices');
  await teamChoices.getByRole('button', { name: 'UNC', exact: true }).click();
  await expect(teamChoices.getByRole('button', { name: 'UNC', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(teamChoices.getByRole('button', { name: 'TCU', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByLabel('Player', { exact: true })).toHaveValue('');
});

// ---------------------------------------------------------------------------
// UTV2-1864 -- persistence coverage for the three supported market families that
// had none.
//
// Before this lane the suite had 30 tests and exactly three of them read a
// persisted row back out of the API: two moneylines and one spread. `player-prop`,
// `total` and `team-total` were asserted only through the browser, or at best
// through a captured request payload -- and those three are precisely the families
// that persist a real `line`, which is the field a mocked route can never prove
// survived the schema, the request, the API and the repository.
//
// Milestone 1 was performed with a single MLB moneyline. Milestone 2 condition 2
// is a claim about EVERY submitted pick persisting with truthful provenance, so
// the families that carry a line have to be exercised the same way the moneyline
// was, not argued from it.
//
// Each case below is connected: real catalog, real participant search, real API,
// row read back, and delivery records asserted absent.
// ---------------------------------------------------------------------------

async function openManualNbaMatchup(page: Page) {
  await page.goto('/submit');
  await page.getByRole('button', { name: 'NBA', exact: true }).click();
  await page.getByRole('button', { name: 'Manual entry' }).click();
  await page.getByLabel('Away Team').fill('Celtics');
  await page.getByRole('button', { name: /Celtics\s+team/i }).first().click();
  await page.getByLabel('Home Team').fill('Knicks');
  await page.getByRole('button', { name: /Knicks\s+team/i }).first().click();
  await expect(page.getByTestId('canonical-matchup-builder').getByText('Celtics @ Knicks', { exact: true })).toBeVisible();
}

async function submitAndReadPersistedPick(page: Page, request: APIRequestContext) {
  const submissionResponsePromise = page.waitForResponse((response) =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/submissions');
  await page.locator('[data-testid="smart-form-submit-button"]:visible').first().click();
  const submissionResponse = await submissionResponsePromise;
  expect(
    submissionResponse.status(),
    `Browser submission must reach the real local API: ${await submissionResponse.text()}`,
  ).toBe(201);
  const submission = await submissionResponse.json() as {
    data: { pickId: string; lifecycleState: string; outboxEnqueued: boolean };
  };
  await expect(page.getByRole('heading', { name: 'Saved as Track Only' })).toBeVisible();
  expect(submission.data).toMatchObject({ lifecycleState: 'validated', outboxEnqueued: false });
  const persistedPick = await readPersistedPick(request, submission.data.pickId);
  return { pickId: submission.data.pickId, persistedPick };
}

test('structured player prop persists its line, stat and canonical player with no delivery', async ({ page, request }) => {
  await assertIsolatedApiReady(request);
  const celtics = await canonicalParticipantId(request, 'teams', 'NBA', 'Celtics');
  const starter = await canonicalParticipantId(request, 'players', 'NBA', 'Celtics Starter');
  expect(
    starter.teamId,
    'the seeded player must resolve to exactly the team id searchTeams returns -- the equality validateSearchBackedPlayer requires',
  ).toBe(celtics.participantId);

  await openManualNbaMatchup(page);
  await page.getByRole('button', { name: /Player Prop/i }).first().click();
  await page.getByTestId('manual-matchup-team-choices').getByRole('button', { name: 'Celtics', exact: true }).click();
  await page.getByLabel('Player', { exact: true }).fill('Celtics Starter');
  await page.getByRole('button', { name: /^Celtics Starter/ }).click();
  await page.getByRole('combobox', { name: 'Stat Type' }).click();
  await page.getByRole('option', { name: 'Points', exact: true }).click();
  await page.getByRole('button', { name: 'Over', exact: true }).click();
  await page.locator('input[name="line"]').fill('27.5');
  await page.locator('input[name="odds"]').fill('-115');
  await page.getByRole('button', { name: '2u', exact: true }).first().click();
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);

  const { pickId, persistedPick } = await submitAndReadPersistedPick(page, request);
  expect(persistedPick['line'], 'a player prop line must persist as the number that was typed').toBe(27.5);
  expect(persistedPick['odds']).toBe(-115);
  const metadata = persistedPick['metadata'] as Record<string, unknown>;
  expect(metadata).toMatchObject({
    distributionMode: 'track-only',
    eventId: null,
    teamId: celtics.participantId,
    playerId: starter.participantId,
    participantResolution: {
      resolution: 'canonical',
      sportId: 'NBA',
      eventId: null,
      eventName: 'Celtics @ Knicks',
      player: { participantId: starter.participantId, displayName: 'Celtics Starter' },
    },
  });
  assertPersistedPlayerProp(persistedPick, {
    market: 'points-all-game-ou',
    statType: 'Points',
    line: 27.5,
    odds: -115,
    units: 2,
    sport: 'NBA',
    teamId: celtics.participantId,
    playerId: starter.participantId,
    playerName: 'Celtics Starter',
  });
  await assertTrackOnlyHasNoOutbox(request, pickId);
});

test('structured NHL Shots on Goal player prop persists a hockey market and no delivery', async ({ page, request }) => {
  await assertIsolatedApiReady(request);
  const bruins = await canonicalParticipantId(request, 'teams', 'NHL', 'Bruins');
  await canonicalParticipantId(request, 'teams', 'NHL', 'Maple Leafs');
  const starter = await canonicalParticipantId(request, 'players', 'NHL', 'Bruins Starter');
  expect(starter.teamId, 'the seeded NHL player must resolve to exactly the team id searchTeams returns').toBe(bruins.participantId);

  await page.goto('/submit');
  await page.getByRole('button', { name: 'NHL', exact: true }).click();
  await page.getByRole('button', { name: 'Manual entry' }).click();
  await page.getByLabel('Away Team').fill('Bruins');
  await page.getByRole('button', { name: /Bruins\s+team/i }).first().click();
  await page.getByLabel('Home Team').fill('Maple Leafs');
  await page.getByRole('button', { name: /Maple Leafs\s+team/i }).first().click();
  await expect(page.getByTestId('canonical-matchup-builder').getByText('Bruins @ Maple Leafs', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Player Prop/i }).first().click();
  await page.getByTestId('manual-matchup-team-choices').getByRole('button', { name: 'Bruins', exact: true }).click();
  await page.getByLabel('Player', { exact: true }).fill('Bruins Starter');
  await page.getByRole('button', { name: /^Bruins Starter/ }).click();
  await page.getByRole('combobox', { name: 'Stat Type' }).click();
  await page.getByRole('option', { name: 'Shots on Goal', exact: true }).click();
  await page.getByRole('button', { name: 'Over', exact: true }).click();
  await page.locator('input[name="line"]').fill('3.5');
  await page.locator('input[name="odds"]').fill('-120');
  await page.getByRole('button', { name: '3u', exact: true }).first().click();
  await page.getByRole('button', { name: '7', exact: true }).click();
  await chooseTrackOnly(page);

  const { pickId, persistedPick } = await submitAndReadPersistedPick(page, request);
  expect(persistedPick['line']).toBe(3.5);
  expect(persistedPick['odds']).toBe(-120);
  // The API translates the canonical key `player.shots` to the provider-native NHL market.
  expect(persistedPick['market'], 'an NHL Shots on Goal prop must persist the hockey shots market').toBe('shots_onGoal-all-game-ou');
  const metadata = persistedPick['metadata'] as Record<string, unknown>;
  expect(metadata).toMatchObject({ distributionMode: 'track-only', sport: 'NHL' });
  assertPersistedPlayerProp(persistedPick, {
    market: 'shots_onGoal-all-game-ou',
    statType: 'Shots on Goal',
    line: 3.5,
    odds: -120,
    units: 3,
    sport: 'NHL',
    teamId: bruins.participantId,
    playerId: starter.participantId,
    playerName: 'Bruins Starter',
  });
  await assertTrackOnlyHasNoOutbox(request, pickId);
});

test('structured game total persists its line and direction with no participant and no delivery', async ({ page, request }) => {
  await assertIsolatedApiReady(request);
  const celtics = await canonicalParticipantId(request, 'teams', 'NBA', 'Celtics');
  const knicks = await canonicalParticipantId(request, 'teams', 'NBA', 'Knicks');

  await openManualNbaMatchup(page);
  await page.getByRole('button', { name: /Total/i }).first().click();
  await page.getByRole('button', { name: 'Over', exact: true }).click();
  await page.locator('input[name="line"]').fill('220.5');
  await page.locator('input[name="odds"]').fill('-108');
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);

  const { pickId, persistedPick } = await submitAndReadPersistedPick(page, request);
  expect(persistedPick['line'], 'a game total is the family whose whole meaning is the line').toBe(220.5);
  expect(persistedPick['odds']).toBe(-108);
  const metadata = persistedPick['metadata'] as Record<string, unknown>;
  expect(metadata).toMatchObject({
    distributionMode: 'track-only',
    eventId: null,
    playerId: null,
    participantResolution: {
      resolution: 'canonical',
      sportId: 'NBA',
      eventId: null,
      eventName: 'Celtics @ Knicks',
      away: { participantId: celtics.participantId },
      home: { participantId: knicks.participantId },
    },
  });
  // A game total belongs to no side. `classifyMarketFamilyForGrading` forbids a
  // participant on `game_total_ou` outright, so a persisted team here would make
  // the pick ungradeable rather than merely untidy.
  expect(metadata['teamId'], 'a game total must not carry a side').toBeNull();
  await assertTrackOnlyHasNoOutbox(request, pickId);
});

test('structured team total persists its line against the selected canonical team with no delivery', async ({ page, request }) => {
  await assertIsolatedApiReady(request);
  const celtics = await canonicalParticipantId(request, 'teams', 'NBA', 'Celtics');

  await openManualNbaMatchup(page);
  await page.getByRole('button', { name: /Team Total/i }).first().click();
  await page.getByLabel('Team', { exact: true }).fill('Celtics');
  await page.getByRole('button', { name: /Celtics\s+team/i }).last().click();
  await page.getByRole('button', { name: 'Under', exact: true }).click();
  await page.locator('input[name="line"]').fill('112.5');
  await page.locator('input[name="odds"]').fill('+104');
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);

  const { pickId, persistedPick } = await submitAndReadPersistedPick(page, request);
  expect(persistedPick['line']).toBe(112.5);
  expect(persistedPick['odds'], 'a positive American price must persist unsigned, not as a string').toBe(104);
  const metadata = persistedPick['metadata'] as Record<string, unknown>;
  expect(metadata).toMatchObject({
    distributionMode: 'track-only',
    eventId: null,
    teamId: celtics.participantId,
    playerId: null,
    participantResolution: {
      resolution: 'canonical',
      sportId: 'NBA',
      eventId: null,
      team: { participantId: celtics.participantId, displayName: 'Celtics' },
    },
  });
  await assertTrackOnlyHasNoOutbox(request, pickId);
});

test('mobile NFL retry preserves signed spread and prevents duplicate persistence', async ({ page, request }) => {
  await assertIsolatedApiReady(request);
  const chiefs = await canonicalParticipantId(request, 'teams', 'NFL', 'Chiefs');
  const bills = await canonicalParticipantId(request, 'teams', 'NFL', 'Bills');
  await page.route('**/api/reference-data/catalog', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalog) }));
  await page.route('**/api/reference-data/matchups?**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [] }) }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/submit');
  await expect(page.getByText('Local QA preview · test data')).toBeVisible();
  async function enterSpread() {
    await page.getByRole('button', { name: 'NFL', exact: true }).click();
    await openSetup(page);
    await page.getByRole('button', { name: 'Manual entry', exact: true }).click();
    await page.getByLabel('Away Team').fill('Chiefs');
    await page.getByRole('button', { name: /Chiefs\s+team/i }).first().click();
    await page.getByLabel('Home Team').fill('Bills');
    await page.getByRole('button', { name: /Bills\s+team/i }).first().click();
    await page.getByRole('button', { name: /Spread/i }).first().click();
    await page.getByTestId('manual-matchup-team-choices').getByRole('button', { name: 'Chiefs', exact: true }).click();
    await page.locator('input[name="line"]').fill('-3.5');
    await openTicket(page);
    await page.locator('input[name="odds"]').fill('+105');
    await page.getByRole('button', { name: '8', exact: true }).click();
    await chooseTrackOnly(page);
  }
  await enterSpread();
  const line = page.locator('input[name="line"]');
  const odds = page.locator('input[name="odds"]');
  await expect(line).toHaveAttribute('inputmode', 'decimal');
  await expect(odds).toHaveAttribute('inputmode', 'decimal');
  expect(await page.evaluate(() => ({ width: window.innerWidth, overflowing: Array.from(document.querySelectorAll("*" )).filter(el => el.getBoundingClientRect().right > window.innerWidth).slice(0, 12).map(el => ({ tag: el.tagName, cls: el.className, width: el.getBoundingClientRect().width })) })), "Viewport overflow").toMatchObject({ overflowing: [] });
  await page.screenshot({ path: '../../.out/smart-form-preview/mobile-nfl-slip.png', fullPage: true });
  let attempts = 0;
  let releaseRetry: () => void = () => {};
  const heldRetry = new Promise<void>(resolve => { releaseRetry = resolve; });
  await page.route('**/api/submissions', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    attempts += 1;
    if (attempts === 1) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Temporary local test failure. Retry your pick.' }) });
    await heldRetry;
    return route.continue();
  });
  const submit = page.locator('[data-testid="smart-form-submit-button"]:visible');
  const failed = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/submissions'));
  await submit.click();
  expect((await failed).status()).toBe(503);
  await expect(submit).toBeEnabled();
  await expect(line).toHaveValue('-3.5');
  await expect(odds).toHaveValue('+105');
  await expect(page.getByLabel('Matchup')).toHaveValue('Chiefs @ Bills');
  const success = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/submissions') && response.status() === 201);
  await submit.click();
  await expect.poll(() => attempts).toBe(2);
  await expect(submit).toBeDisabled();
  // Exercise a second form submit event while the real API attempt is held.
  await page.locator('form').evaluate((form) => (form as HTMLFormElement).requestSubmit());
  await expect(submit).toBeDisabled();
  expect(attempts).toBe(2);
  releaseRetry();
  const result = await (await success).json() as { data: { pickId: string; lifecycleState: string; outboxEnqueued: boolean } };
  expect(result.data).toMatchObject({ lifecycleState: 'validated', outboxEnqueued: false });
  await expect(page.getByRole('heading', { name: 'Saved as Track Only', exact: true })).toBeVisible();
  await expect(page.getByText('Saving your pick', { exact: true })).not.toBeVisible();
  await expect(page.getByText('Submission failed', { exact: true })).not.toBeVisible();
  const pick = await readPersistedPick(request, result.data.pickId);
  expect(pick).toMatchObject({ source: 'smart-form', capper_id: 'griff843', line: -3.5, odds: 105, stake_units: 1 });
  expect(pick['metadata']).toMatchObject({ capper: 'griff843', submittedBy: 'griff843', distributionMode: 'track-only', teamId: chiefs.participantId, participantResolution: { resolution: 'canonical', sportId: 'NFL', eventId: null, away: { participantId: chiefs.participantId }, home: { participantId: bills.participantId } } });
  await assertTrackOnlyHasNoOutbox(request, result.data.pickId);
  await page.screenshot({ path: '../../.out/smart-form-preview/mobile-nfl-receipt.png', fullPage: true });
  await page.getByRole('button', { name: 'Submit Another Pick' }).click();
  await enterSpread();
  await page.setViewportSize({ width: 1280, height: 900 });
  expect(await page.evaluate(() => ({ width: window.innerWidth, overflowing: Array.from(document.querySelectorAll("*" )).filter(el => el.getBoundingClientRect().right > window.innerWidth).slice(0, 12).map(el => ({ tag: el.tagName, cls: el.className, width: el.getBoundingClientRect().width })) })), "Viewport overflow").toMatchObject({ overflowing: [] });
  await page.screenshot({ path: '../../.out/smart-form-preview/desktop-nfl-slip.png', fullPage: true });
  const duplicateResponse = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/submissions'));
  await submit.click();
  const duplicate = await duplicateResponse;
  expect([200, 201]).toContain(duplicate.status());
  expect((await duplicate.json()).data.pickId).toBe(result.data.pickId);
  await expect(page.getByRole('heading', { name: 'Already in', exact: true })).toBeVisible();
  expect(attempts).toBe(3);
  await assertTrackOnlyHasNoOutbox(request, result.data.pickId);
});


test('the form opens on live offers and remembers a switch to manual entry', async ({ page }) => {
  const browseRequests: string[] = [];
  page.on('request', request => {
    if (/\/api\/reference-data\/(matchups|browse|events)/.test(request.url())) browseRequests.push(request.url());
  });
  const mode = (name: string) => page.getByRole('button', { name, exact: true });
  const noSidewaysScroll = async (label: string) => {
    for (const [name, width] of [['desktop', 1280], ['mobile', 390], ['narrow', 320]] as const) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: `../../.out/smart-form-preview/finishing/${label}-${name}.png`, fullPage: true });
    }
  };
  await page.goto('/submit');
  await expect(page.getByText('Local QA preview · test data')).toBeVisible();
  await expect(mode('Browse offers')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-testid=smart-form-submit-button]:visible')).toBeDisabled();
  await noSidewaysScroll('initial');
  await mode('NFL').click();
  await expect.poll(() => browseRequests.length).toBeGreaterThan(0);

  await openSetup(page);
  await mode('Manual entry').click();
  await page.reload();
  await openSetup(page);
  await expect(mode('Manual entry')).toHaveAttribute('aria-pressed', 'true');
  browseRequests.length = 0;
  await mode('NFL').click();
  await expect(page.getByLabel('Away Team')).toBeVisible();
  expect(browseRequests).toEqual([]);
  await noSidewaysScroll('manual');
});

// Follow-up UI regression: reference IDs are read from the isolated local API;
// the submission below is intercepted and is not durable persistence evidence.
test('manual NFL matchup offers only its two teams and preserves selected side identity', async ({ page, request }) => {
  await assertIsolatedApiReady(request);
  const chiefs = await canonicalParticipantId(request, 'teams', 'NFL', 'Chiefs');
  const bills = await canonicalParticipantId(request, 'teams', 'NFL', 'Bills');
  const submitted: Array<Record<string, unknown>> = [];
  await page.route('**/api/submissions', route => {
    submitted.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ data: { pickId: 'FIXTURE-INTERCEPTED-TEAM-CHOICE', submissionId: 'FIXTURE-INTERCEPTED-SUBMISSION', lifecycleState: 'validated' } }) });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/submit');
  await page.getByRole('button', { name: 'NFL', exact: true }).click();
  await openSetup(page);
  await page.getByRole('button', { name: 'Manual entry', exact: true }).click();
  await page.getByLabel('Away Team').fill('Chiefs');
  await page.getByRole('button', { name: /Chiefs\s+team/i }).first().click();
  await page.getByLabel('Home Team').fill('Bills');
  await page.getByRole('button', { name: /Bills\s+team/i }).first().click();
  await page.getByRole('button', { name: /Moneyline/i }).first().click();
  const choices = page.getByTestId('manual-matchup-team-choices');
  await expect(choices.getByRole('button')).toHaveText(['Chiefs', 'Bills']);
  await choices.getByRole('button', { name: 'Chiefs', exact: true }).click();
  await expect(choices.getByRole('button', { name: 'Chiefs', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: /Spread/i }).first().click();
  await expect(choices.getByRole('button')).toHaveText(['Chiefs', 'Bills']);
  await choices.getByRole('button', { name: 'Bills', exact: true }).click();
  await expect(choices.getByRole('button', { name: 'Bills', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.locator('input[name="line"]').fill('+3.5');
  await openTicket(page);
  await page.locator('input[name="odds"]').fill('-110');
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  await page.locator('[data-testid="smart-form-submit-button"]:visible').click();
  await expect(page.getByRole('heading', { name: 'Pick saved', exact: true })).toBeVisible();
  expect(submitted).toHaveLength(1);
  expect(submitted[0]).toMatchObject({ submittedBy: 'griff843', source: 'smart-form', market: 'spread', selection: 'Bills +3.5', line: 3.5, odds: -110, metadata: {
    teamId: bills.participantId, distributionMode: 'track-only', selectedOffer: null,
    participantResolution: { resolution: 'canonical', eventId: null, away: { participantId: chiefs.participantId }, home: { participantId: bills.participantId }, team: { participantId: bills.participantId } },
  } });
});

test('anonymous QA cannot submit an unattributed pick', async ({ page }) => {
  let attempts = 0;
  await page.route('**/api/submissions', route => {
    attempts += 1;
    return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: { message: 'Anonymous fixture must never reach submission' } }) });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/submit');
  await expect(page.getByTestId('missing-qa-identity')).toBeVisible();
  await page.getByRole('button', { name: 'NFL', exact: true }).click();
  // A phone can't send before the ticket: its button asks for what is missing.
  await expect(page.locator('[data-testid="smart-form-submit-button"]:visible')).toHaveText('Add: Market');
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.locator('[data-testid="smart-form-submit-button"]:visible')).toBeDisabled();
  expect(attempts).toBe(0);
  await expect(page.getByRole('heading', { name: 'Pick saved', exact: true })).toHaveCount(0);
});

async function openFixtureNflSpread(page: Page) {
  // Never send a submission from state-transition tests, even if a control regresses.
  await page.route('**/api/submissions', route => route.abort('blockedbyclient'));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/submit');
  await expect(page.getByText('Local QA preview · test data', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'NFL', exact: true }).click();
  await page.getByLabel('Away Team').fill('Chiefs');
  await page.getByRole('button', { name: /Chiefs\s+team/i }).first().click();
  await page.getByLabel('Home Team').fill('Bills');
  await page.getByRole('button', { name: /Bills\s+team/i }).first().click();
  await page.getByRole('button', { name: /Spread/i }).first().click();
  await page.getByTestId('manual-matchup-team-choices').getByRole('button', { name: 'Chiefs', exact: true }).click();
  await page.locator('input[name="line"]').fill('-3.5');
  await openTicket(page);
  await page.locator('input[name="odds"]').fill('-110');
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  await leaveTicket(page);
}

test('team-choice dropdown and opposite winner preserve explicit signed price without inversion', async ({ page }) => {
  await openFixtureNflSpread(page);
  const choices = page.getByTestId('manual-matchup-team-choices');
  await choices.getByRole('button', { name: 'Bills', exact: true }).click();
  await expect(choices.getByRole('button', { name: 'Bills', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('input[name="line"]')).toHaveValue('-3.5');
  await expect(page.locator('input[name="odds"]')).toHaveValue('-110');
  await page.getByText('Use team dropdown', { exact: true }).click();
  const dropdown = page.getByRole('combobox', { name: 'Team dropdown', exact: true });
  await expect(dropdown.locator('option')).toHaveText(['Choose team', 'Chiefs', 'Bills']);
  await dropdown.selectOption({ label: 'Chiefs' });
  await expect(choices.getByRole('button', { name: 'Chiefs', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('input[name="line"]')).toHaveValue('-3.5');
  await expect(page.locator('input[name="odds"]')).toHaveValue('-110');
  await page.getByText('Use team dropdown', { exact: true }).click();
  for (const [device, width] of [['mobile', 390], ['desktop', 1280]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByText('Local QA preview · test data', { exact: true })).toBeVisible();
    await page.screenshot({ path: `../../.out/smart-form-preview/finishing/team-choice-fixture-${device}.png`, fullPage: true });
  }
});

test('changing a valid matchup side clears selected winner and its entered price', async ({ page }) => {
  await openFixtureNflSpread(page);
  await page.getByLabel('Home Team').fill('Lions');
  await page.getByRole('button', { name: /Lions\s+team/i }).first().click();
  const choices = page.getByTestId('manual-matchup-team-choices');
  await expect(choices.getByRole('button')).toHaveText(['Chiefs', 'Lions']);
  await expect(choices.locator('button[aria-pressed="true"]')).toHaveCount(0);
  await expect(page.locator('input[name="line"]')).toHaveValue('');
  await expect(page.locator('input[name="odds"]')).toHaveValue('');
  await expect(page.getByLabel('Matchup')).toHaveValue('Chiefs @ Lions');
});

test('rejecting same-team matchup selection preserves price entered before the rejected click', async ({ page }) => {
  await openFixtureNflSpread(page);
  // A phone asks for the price after the matchup. A computer shows both, which this needs.
  await page.setViewportSize({ width: 1280, height: 900 });
  // Typing intentionally invalidates the old matchup. Enter a new price after
  // that invalidation to isolate the duplicate-option rejection boundary.
  await page.getByLabel('Home Team').fill('Chiefs');
  await page.locator('input[name="line"]').fill('-6.5');
  await page.locator('input[name="odds"]').fill('+115');
  // Autocomplete defers blur-close by 120 ms; finish that transition before refocusing.
  await page.waitForTimeout(150);
  await page.getByLabel('Home Team').focus();
  await page.getByRole('button', { name: /Chiefs\s+team/i }).last().click();
  await expect(page.getByText('Choose a different participant', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Home Team')).toHaveValue('');
  await expect(page.getByLabel('Matchup')).toHaveValue('');
  await expect(page.locator('input[name="line"]')).toHaveValue('-6.5');
  await expect(page.locator('input[name="odds"]')).toHaveValue('+115');
});
