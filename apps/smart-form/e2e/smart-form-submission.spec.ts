import { chooseTrackOnly, expect, openSetup, test } from './form-test';

// Fixture-backed UI behavior tests. Route interception is intentional here and
// must not be cited as proof of connected canonical-reference data.

test.beforeEach(async ({ page }) => {
  await page.route('**/api/auth/session', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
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
  await page.addInitScript(() => {
    const encode = (value: Record<string, unknown>) => btoa(JSON.stringify(value))
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    const token = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
      sub: 'griff843',
      capperId: 'griff843',
      displayName: 'Griff Test',
      role: 'capper',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}.test-signature`;
    localStorage.setItem('ut_capper_token', token);
  });
});

const catalogResponse = {
  data: {
    sports: [
      {
        id: 'NBA',
        name: 'NBA',
        marketTypes: ['player-prop', 'moneyline', 'spread', 'total', 'team-total'],
        statTypes: ['Points', 'Assists', 'Points + Assists'],
        teams: [],
      },
      {
        id: 'NFL',
        name: 'NFL',
        marketTypes: ['player-prop', 'moneyline', 'spread', 'total', 'team-total'],
        statTypes: ['Passing Yards', 'Rushing Yards', 'Receiving Yards'],
        teams: [],
      },
      {
        id: 'MLB',
        name: 'MLB',
        marketTypes: ['player-prop', 'moneyline', 'spread', 'total', 'team-total'],
        statTypes: ['Hits', 'Total Bases', 'Pitching Strikeouts'],
        teams: [],
      },
      {
        id: 'NHL',
        name: 'NHL',
        marketTypes: ['player-prop', 'moneyline', 'spread', 'total', 'team-total'],
        statTypes: ['Shots on Goal', 'Points', 'Assists'],
        teams: [],
      },
      {
        id: 'NCAAB',
        name: 'NCAAB',
        marketTypes: ['player-prop', 'moneyline', 'spread', 'total', 'team-total'],
        statTypes: ['Points', 'Rebounds', 'Assists'],
        teams: [],
      },
      {
        id: 'NCAAF',
        name: 'NCAAF',
        marketTypes: ['player-prop', 'moneyline', 'spread', 'total', 'team-total'],
        statTypes: ['Passing Yards', 'Rushing Yards', 'Receiving Yards'],
        teams: [],
      },
    ],
    sportsbooks: [
      { id: 'fanatics', name: 'Fanatics' },
      { id: 'draftkings', name: 'DraftKings' },
      { id: 'williamhill', name: 'William Hill' },
      { id: 'sgo', name: 'SGO' },
    ],
    ticketTypes: [],
    cappers: [
      { id: 'griff843', displayName: 'griff843' },
      { id: 'unittalkbot', displayName: 'Unit Talk Bot' },
    ],
  },
};

const matchupResponse = {
  data: [
    {
      eventId: 'evt-1',
      externalId: 'nba-evt-1',
      eventName: 'Nuggets vs Jazz',
      eventDate: '2026-04-02T23:00:00.000Z',
      status: 'scheduled',
      sportId: 'NBA',
      leagueId: 'nba',
      teams: [
        { participantId: 'team-jazz', teamId: 'team-jazz', displayName: 'Jazz', role: 'away' },
        { participantId: 'team-nuggets', teamId: 'team-nuggets', displayName: 'Nuggets', role: 'home' },
      ],
    },
  ],
};

const eventBrowseResponse = {
  data: {
    eventId: 'evt-1',
    externalId: 'nba-evt-1',
    eventName: 'Nuggets vs Jazz',
    eventDate: '2026-04-02T23:00:00.000Z',
    status: 'scheduled',
    sportId: 'NBA',
    leagueId: 'nba',
    participants: [
      {
        participantId: 'team-nuggets',
        canonicalId: 'team-nuggets',
        participantType: 'team',
        displayName: 'Nuggets',
        role: 'home',
        teamId: 'team-nuggets',
        teamName: 'Nuggets',
      },
      {
        participantId: 'team-jazz',
        canonicalId: 'team-jazz',
        participantType: 'team',
        displayName: 'Jazz',
        role: 'away',
        teamId: 'team-jazz',
        teamName: 'Jazz',
      },
      {
        participantId: 'player-jamal',
        canonicalId: 'player-jamal',
        participantType: 'player',
        displayName: 'Jamal Murray',
        role: 'home',
        teamId: 'team-nuggets',
        teamName: 'Nuggets',
      },
    ],
    offers: [
      {
        sportsbookId: 'fanatics',
        sportsbookName: 'Fanatics',
        marketTypeId: 'player.assists',
        marketDisplayName: 'Player Assists',
        participantId: 'player-jamal',
        participantName: 'Jamal Murray',
        line: 7,
        overOdds: -140,
        underOdds: 115,
        snapshotAt: '2026-04-02T22:55:00.000Z',
        providerKey: 'sgo',
        providerMarketKey: 'nba-player-assists',
        providerParticipantId: 'provider-jamal',
      },
    ],
  },
};

const nbaLookupMatchupsResponse = {
  data: [
    {
      eventId: 'evt-celtics',
      externalId: 'nba-evt-celtics',
      eventName: 'Celtics vs Knicks',
      eventDate: '2026-04-02',
      status: 'scheduled',
      sportId: 'NBA',
      leagueId: 'nba',
      teams: [
        { participantId: 'team-celtics-participant', teamId: 'team-celtics', displayName: 'Celtics', role: 'home' },
        { participantId: 'team-knicks-participant', teamId: 'team-knicks', displayName: 'Knicks', role: 'away' },
      ],
    },
    {
      eventId: 'evt-lakers',
      externalId: 'nba-evt-lakers',
      eventName: 'Lakers vs Bulls',
      eventDate: '2026-04-02',
      status: 'scheduled',
      sportId: 'NBA',
      leagueId: 'nba',
      teams: [
        { participantId: 'team-lakers-participant', teamId: 'team-lakers', displayName: 'Lakers', role: 'home' },
        { participantId: 'team-bulls-participant', teamId: 'team-bulls', displayName: 'Bulls', role: 'away' },
      ],
    },
  ],
};

const nbaLookupEventBrowseResponse = {
  data: {
    eventId: 'evt-celtics',
    externalId: 'nba-evt-celtics',
    eventName: 'Celtics vs Knicks',
    eventDate: '2026-04-02',
    status: 'scheduled',
    sportId: 'NBA',
    leagueId: 'nba',
    participants: [
      {
        participantId: 'team-celtics-participant',
        canonicalId: 'team-celtics',
        participantType: 'team',
        displayName: 'Celtics',
        role: 'home',
        teamId: 'team-celtics',
        teamName: 'Celtics',
      },
      {
        participantId: 'team-knicks-participant',
        canonicalId: 'team-knicks',
        participantType: 'team',
        displayName: 'Knicks',
        role: 'away',
        teamId: 'team-knicks',
        teamName: 'Knicks',
      },
      {
        participantId: 'player-tatum',
        canonicalId: 'player-tatum',
        participantType: 'player',
        displayName: 'Jayson Tatum',
        role: 'home',
        teamId: 'team-celtics',
        teamName: 'Celtics',
      },
      {
        participantId: 'player-brown',
        canonicalId: 'player-brown',
        participantType: 'player',
        displayName: 'Jaylen Brown',
        role: 'home',
        teamId: 'team-celtics',
        teamName: 'Celtics',
      },
      {
        participantId: 'player-brunson',
        canonicalId: 'player-brunson',
        participantType: 'player',
        displayName: 'Jalen Brunson',
        role: 'away',
        teamId: 'team-knicks',
        teamName: 'Knicks',
      },
    ],
    offers: [
      {
        sportsbookId: 'fanatics',
        sportsbookName: 'Fanatics',
        marketTypeId: 'moneyline',
        marketDisplayName: 'Moneyline',
        participantId: 'team-celtics-participant',
        participantName: 'Celtics',
        line: null,
        overOdds: -135,
        underOdds: null,
        snapshotAt: '2026-04-02T22:55:00.000Z',
        providerKey: 'sgo',
        providerMarketKey: 'nba-moneyline-celtics',
        providerParticipantId: 'team-celtics',
      },
      {
        sportsbookId: 'fanatics',
        sportsbookName: 'Fanatics',
        marketTypeId: 'moneyline',
        marketDisplayName: 'Moneyline',
        participantId: 'team-knicks-participant',
        participantName: 'Knicks',
        line: null,
        overOdds: 115,
        underOdds: null,
        snapshotAt: '2026-04-02T22:55:00.000Z',
        providerKey: 'sgo',
        providerMarketKey: 'nba-moneyline-knicks',
        providerParticipantId: 'team-knicks',
      },
      {
        sportsbookId: 'fanatics',
        sportsbookName: 'Fanatics',
        marketTypeId: 'game_spread',
        marketDisplayName: 'Spread',
        participantId: 'team-celtics-participant',
        participantName: 'Celtics',
        line: -4.5,
        overOdds: -110,
        underOdds: null,
        snapshotAt: '2026-04-02T22:55:00.000Z',
        providerKey: 'sgo',
        providerMarketKey: 'nba-spread-celtics',
        providerParticipantId: 'team-celtics',
      },
      {
        sportsbookId: 'fanatics',
        sportsbookName: 'Fanatics',
        marketTypeId: 'game_spread',
        marketDisplayName: 'Spread',
        participantId: 'team-knicks-participant',
        participantName: 'Knicks',
        line: 4.5,
        overOdds: -110,
        underOdds: null,
        snapshotAt: '2026-04-02T22:55:00.000Z',
        providerKey: 'sgo',
        providerMarketKey: 'nba-spread-knicks',
        providerParticipantId: 'team-knicks',
      },
      {
        sportsbookId: 'fanatics',
        sportsbookName: 'Fanatics',
        marketTypeId: 'game_total',
        marketDisplayName: 'Total',
        participantId: null,
        participantName: null,
        line: 227.5,
        overOdds: -108,
        underOdds: -112,
        snapshotAt: '2026-04-02T22:55:00.000Z',
        providerKey: 'sgo',
        providerMarketKey: 'nba-total',
        providerParticipantId: null,
      },
      {
        sportsbookId: 'fanatics',
        sportsbookName: 'Fanatics',
        marketTypeId: 'player.points',
        marketDisplayName: 'Player Points',
        participantId: 'player-tatum',
        participantName: 'Jayson Tatum',
        line: 29.5,
        overOdds: -110,
        underOdds: -110,
        snapshotAt: '2026-04-02T22:55:00.000Z',
        providerKey: 'sgo',
        providerMarketKey: 'nba-player-points',
        providerParticipantId: 'provider-tatum',
      },
    ],
  },
};

const nbaLookupBrowseSearchResponse = {
  data: [
    {
      resultType: 'player',
      participantId: 'player-tatum',
      displayName: 'Jayson Tatum',
      contextLabel: 'Celtics · Knicks @ Celtics · Apr 2',
      teamId: 'team-celtics',
      teamName: 'Celtics',
      matchup: nbaLookupMatchupsResponse.data[0],
    },
    {
      resultType: 'team',
      participantId: 'team-celtics',
      displayName: 'Celtics',
      contextLabel: 'NBA · Apr 2',
      teamId: 'team-celtics',
      teamName: 'Celtics',
      matchup: nbaLookupMatchupsResponse.data[0],
    },
  ],
};

const nhlLookupMatchupsResponse = {
  data: [
    {
      eventId: 'evt-kraken',
      externalId: 'nhl-evt-kraken',
      eventName: 'Kraken vs Blackhawks',
      eventDate: '2026-04-02',
      status: 'scheduled',
      sportId: 'NHL',
      leagueId: 'nhl',
      teams: [
        { participantId: 'team-kraken-participant', teamId: 'team-kraken', displayName: 'Kraken', role: 'home' },
        { participantId: 'team-blackhawks-participant', teamId: 'team-blackhawks', displayName: 'Blackhawks', role: 'away' },
      ],
    },
  ],
};

const nhlLookupEventBrowseResponse = {
  data: {
    eventId: 'evt-kraken',
    externalId: 'nhl-evt-kraken',
    eventName: 'Kraken vs Blackhawks',
    eventDate: '2026-04-02',
    status: 'scheduled',
    sportId: 'NHL',
    leagueId: 'nhl',
    participants: [
      {
        participantId: 'team-kraken-participant',
        canonicalId: 'team-kraken',
        participantType: 'team',
        displayName: 'Kraken',
        role: 'home',
        teamId: 'team-kraken',
        teamName: 'Kraken',
      },
      {
        participantId: 'team-blackhawks-participant',
        canonicalId: 'team-blackhawks',
        participantType: 'team',
        displayName: 'Blackhawks',
        role: 'away',
        teamId: 'team-blackhawks',
        teamName: 'Blackhawks',
      },
    ],
    offers: [
      {
        sportsbookId: 'fanatics',
        sportsbookName: 'Fanatics',
        marketTypeId: 'moneyline',
        marketDisplayName: 'Moneyline',
        participantId: 'team-kraken-participant',
        participantName: 'Kraken',
        line: null,
        overOdds: -125,
        underOdds: null,
        snapshotAt: '2026-04-02T22:55:00.000Z',
        providerKey: 'sgo',
        providerMarketKey: 'nhl-moneyline-kraken',
        providerParticipantId: 'team-kraken',
      },
      {
        sportsbookId: 'fanatics',
        sportsbookName: 'Fanatics',
        marketTypeId: 'moneyline',
        marketDisplayName: 'Moneyline',
        participantId: 'team-blackhawks-participant',
        participantName: 'Blackhawks',
        line: null,
        overOdds: 105,
        underOdds: null,
        snapshotAt: '2026-04-02T22:55:00.000Z',
        providerKey: 'sgo',
        providerMarketKey: 'nhl-moneyline-blackhawks',
        providerParticipantId: 'team-blackhawks',
      },
    ],
  },
};

const browseSearchResponse = {
  data: [
    {
      resultType: 'player',
      participantId: 'player-jamal',
      displayName: 'Jamal Murray',
      contextLabel: 'Nuggets · Jazz @ Nuggets · Apr 2, 11:00 PM',
      teamId: 'team-nuggets',
      teamName: 'Nuggets',
      matchup: matchupResponse.data[0],
    },
    {
      resultType: 'matchup',
      participantId: null,
      displayName: 'Jazz @ Nuggets',
      contextLabel: 'NBA · Apr 2, 11:00 PM',
      teamId: null,
      teamName: null,
      matchup: matchupResponse.data[0],
    },
  ],
};

test('live-offer search flow supports canonical entity selection and successful submission', async ({ page }) => {
  let submittedPayload: Record<string, unknown> | null = null;

  await page.route('**/api/reference-data/catalog', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(catalogResponse),
    });
  });

  await page.route('**/api/reference-data/matchups?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(matchupResponse),
    });
  });

  await page.route('**/api/reference-data/events/evt-1/browse*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(eventBrowseResponse),
    });
  });

  await page.route('**/api/reference-data/search?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(browseSearchResponse),
    });
  });

  await page.route('**/api/reference-data/search/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: [] }),
    });
  });

  await page.route('**/api/submissions', async (route) => {
    submittedPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: {
          submissionId: 'sub_test_123',
          pickId: 'pick_test_123',
          lifecycleState: 'validated',
        },
      }),
    });
  });

  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();

  await page.getByRole('button', { name: 'NBA' }).click();
  await page.getByLabel('Date').fill('2026-04-02');
  await expect(page.getByText('Griff Test', { exact: true })).toBeVisible();
  await expect(page.getByText('griff843', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Search' }).click();
  await expect(page.getByText('Search players, teams, and matchups for NBA on 2026-04-02.')).toBeVisible();

  await page.getByPlaceholder('Type a player, team, or matchup').fill('Jam');
  await expect(page.getByRole('button', { name: /Jamal Murray/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /Jamal Murray/i })).toContainText('Jazz @ Nuggets');
  await page.getByRole('button', { name: /Jamal Murray/i }).click();

  await expect(page.getByRole('button', { name: /Player Prop/i }).first()).toBeVisible();
  await expect(page.locator('form h2', { hasText: 'Jazz @ Nuggets' })).toBeVisible();
  await page.getByRole('button', { name: 'Over -140' }).click();

  await expect(page.getByRole('button', { name: 'Fanatics', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /William Hill/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /SGO/i })).toHaveCount(0);

  await chooseTrackOnly(page);

  // Without a conviction nothing is sent, and the form says so instead of looking submitted.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator('[data-testid="smart-form-submit-button"]:visible').click();
  await expect(page.getByText('Pick not submitted', { exact: true })).toBeVisible();
  await expect(page.getByText('Missing or not valid: Conviction.', { exact: true })).toBeVisible();
  await expect(page.getByText('Choose a conviction from 1 to 10')).toBeInViewport();
  await expect(page.getByRole('button', { name: '6', exact: true })).toBeFocused();
  expect(submittedPayload).toBeNull();

  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  await page.getByRole('button', { name: '1u', exact: true }).click();

  await page.locator('[data-testid="smart-form-submit-button"]:visible').click();

  await expect(page.getByText('Pick Saved')).toBeVisible();
  await expect(page.getByText('Pick not submitted', { exact: true })).toHaveCount(0);
  await page.getByText('Full record').click();
  await expect(page.getByText('pick_test_123')).toBeVisible();
  await expect(page.getByText('Conviction').first()).toBeVisible();
  await expect(page.getByText('8/10').first()).toBeVisible();

  expect(submittedPayload).not.toBeNull();
  expect(submittedPayload?.market).toBe('player.assists');
  expect(submittedPayload?.confidence).toBe(0.8);
  expect(submittedPayload?.metadata).toMatchObject({
    eventId: 'evt-1',
    submissionMode: 'live-offer',
    distributionMode: 'track-only',
    playerId: 'player-jamal',
    capperConviction: 8,
    promotionScores: {
      trust: 80,
    },
    selectedOffer: {
      providerKey: 'sgo',
      providerMarketKey: 'nba-player-assists',
      providerParticipantId: 'provider-jamal',
    },
    manualEntry: false,
    manualOverrideFields: [],
  });
  expect(submittedPayload?.metadata).toMatchObject({
    sportsbook: 'fanatics',
    sportsbookId: 'fanatics',
  });
});

test('manual fallback surfaces structured canonical participant selection', async ({ page }) => {
  await page.route('**/api/reference-data/catalog', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(catalogResponse),
    });
  });

  await page.route('**/api/reference-data/matchups?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: [] }),
    });
  });

  await page.route('**/api/reference-data/search?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: [] }),
    });
  });

  await page.route('**/api/reference-data/search/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: [] }),
    });
  });

  await page.goto('/submit');

  await page.getByRole('button', { name: 'NBA' }).click();
  await page.getByLabel('Date').fill('2026-04-02');
  await page.getByRole('button', { name: 'Manual entry' }).click();

  await expect(page.getByText('Build matchup from teams', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Away Team')).toBeVisible();
  await expect(page.getByLabel('Home Team')).toBeVisible();
  await expect(page.locator('[data-testid="smart-form-submit-button"]:visible')).toBeEnabled();
});

test('selected matchup constrains player props to matchup teams and valid stat types', async ({ page }) => {
  await page.route('**/api/reference-data/catalog', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(catalogResponse),
    });
  });

  await page.route('**/api/reference-data/matchups?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(matchupResponse),
    });
  });

  await page.route('**/api/reference-data/events/evt-1/browse*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(eventBrowseResponse),
    });
  });

  await page.route('**/api/reference-data/search/players?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: [
          {
            participantId: 'player-jamal',
            displayName: 'Jamal Murray',
            participantType: 'player',
            teamId: 'team-nuggets',
          },
          {
            participantId: 'player-lebron',
            displayName: 'LeBron James',
            participantType: 'player',
            teamId: 'team-lakers',
          },
        ],
      }),
    });
  });

  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();

  await expect(page.getByTestId('incomplete-slip')).toBeVisible();

  await page.getByRole('button', { name: 'NBA' }).click();
  await page.getByLabel('Date').fill('2026-04-02');
  await page.getByRole('button', { name: /Jazz @ Nuggets/i }).click();
  await page.getByRole('button', { name: /Player Prop/i }).first().click();
  await page.getByRole('button', { name: /Nuggets/i }).click();

  await page.getByRole('combobox', { name: 'Stat Type' }).click();
  await expect(page.getByRole('option', { name: 'Assists', exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: 'Points' })).toHaveCount(0);
  await expect(page.getByRole('option', { name: 'Passing Yards' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page.getByPlaceholder('Type a player name').fill('Ja');
  await expect(page.getByRole('button', { name: /Jamal Murray/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /LeBron James/i })).toHaveCount(0);

  await page.getByRole('button', { name: 'NFL' }).click();
  await page.getByRole('button', { name: 'Manual entry' }).click();
  await page.getByRole('button', { name: /Player Prop/i }).first().click();
  await page.getByRole('combobox', { name: 'Stat Type' }).click();
  await expect(page.getByRole('option', { name: 'Passing Yards' })).toBeVisible();
  await expect(page.getByRole('option', { name: 'Assists' })).toHaveCount(0);
});

test('player-prop flow binds matchup and narrows players once a matchup team is selected', async ({ page }) => {
  await page.route('**/api/reference-data/catalog', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(catalogResponse),
    });
  });

  await page.route('**/api/reference-data/matchups?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(nbaLookupMatchupsResponse),
    });
  });

  await page.route('**/api/reference-data/events/evt-celtics/browse*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(nbaLookupEventBrowseResponse),
    });
  });

  await page.route('**/api/reference-data/search?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(nbaLookupBrowseSearchResponse),
    });
  });

  await page.route('**/api/reference-data/search/players?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: [
          {
            participantId: 'player-tatum',
            displayName: 'Jayson Tatum',
            participantType: 'player',
            teamId: 'team-celtics',
          },
        ],
      }),
    });
  });

  await page.route('**/api/reference-data/search/teams?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: [
          {
            participantId: 'team-celtics',
            displayName: 'Celtics',
            participantType: 'team',
          },
        ],
      }),
    });
  });

  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();

  await page.getByRole('button', { name: 'NBA' }).click();
  await page.getByLabel('Date').fill('2026-04-02');
  await expect(page.getByRole('button', { name: 'Fanatics', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Browse slate' }).click();
  await page.getByRole('button', { name: /Knicks @ Celtics/i }).click();
  await expect(page.getByRole('button', { name: /Moneyline/i }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /Spread/i }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /Total/i }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /Team Total/i }).first()).toBeVisible();
  await page.getByRole('button', { name: /Player Prop/i }).first().click();
  await page.getByRole('button', { name: /Celtics/i }).click();

  await page.getByPlaceholder('Type a player name').fill('Jays');
  await page.getByRole('button', { name: /Jayson Tatum/i }).click();

  await expect(page.getByText('Pick Details')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Celtics/i })).toHaveCount(1);
  await expect(page.getByPlaceholder('Type a player name')).toHaveValue('Jayson Tatum');
  await expect(page.locator('form h2', { hasText: 'Knicks @ Celtics' })).toBeVisible();
  await expect(page.getByText('Apr 2', { exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Stat Type' })).toBeVisible();
  await expect(page.locator('.price-row', { hasText: 'Jalen Brunson' })).toHaveCount(0);

});

test('player-prop fallback keeps the selected matchup compact when live offers are missing', async ({ page }) => {
  const noPlayerPropEventBrowseResponse = {
    data: {
      ...nbaLookupEventBrowseResponse.data,
      offers: nbaLookupEventBrowseResponse.data.offers.filter((offer) => !offer.marketTypeId.startsWith('player.')),
    },
  };

  await page.route('**/api/reference-data/catalog', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(catalogResponse),
    });
  });

  await page.route('**/api/reference-data/matchups?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(nbaLookupMatchupsResponse),
    });
  });

  await page.route('**/api/reference-data/events/evt-celtics/browse*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(noPlayerPropEventBrowseResponse),
    });
  });

  await page.route('**/api/reference-data/search?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(nbaLookupBrowseSearchResponse),
    });
  });

  await page.route('**/api/reference-data/search/players?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: [
          {
            participantId: 'player-tatum',
            displayName: 'Jayson Tatum',
            participantType: 'player',
          },
        ],
      }),
    });
  });

  await page.route('**/api/reference-data/search/teams?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: [
          {
            participantId: 'team-celtics',
            displayName: 'Celtics',
            participantType: 'team',
          },
        ],
      }),
    });
  });

  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();

  await page.getByRole('button', { name: 'NBA' }).click();
  await page.getByLabel('Date').fill('2026-04-02');
  await page.getByRole('button', { name: /Knicks @ Celtics/i }).click();
  await page.getByRole('button', { name: /Player Prop/i }).first().click();
  await page.getByRole('button', { name: /Celtics/i }).click();
  await page.getByPlaceholder('Type a player name').fill('Jays');
  await page.getByRole('button', { name: /Jayson Tatum/i }).click();
  await page.getByRole('combobox', { name: 'Stat Type' }).click();
  await page.getByRole('option', { name: 'Points', exact: true }).click();

  await expect(page.getByText('No offers are listed for this market. Your matchup is selected; enter the line and odds below.')).toBeVisible();
  await expect(page.getByText('Pick Details')).toHaveCount(0);
  await expect(page.getByText('Player Prop Ticket')).toBeVisible();
  await expect(page.locator('input[name="eventName"]')).toHaveCount(0);
  await expect(page.locator('input[name="team"]')).toHaveCount(0);
  await expect(page.locator('input[name="playerName"]')).toHaveCount(1);
  await expect(page.getByRole('button', { name: /^Over/i }).last()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Under/i }).last()).toBeVisible();
  await expect(page.locator('input[name="line"]')).toBeVisible();
});

test.describe('search results in Eastern time', () => {
  test.use({ timezoneId: 'America/New_York' });

  test('show the start time once and never the date read as midnight', async ({ page }) => {
    const matchup = {
      ...nbaLookupMatchupsResponse.data[0]!,
      eventDate: '2026-04-02',
      startTime: '2026-04-02T23:30:00.000Z',
    };
    const label = 'Apr 2, 12:00 AM';
    await page.route('**/api/reference-data/catalog', (route) => route.fulfill({ json: catalogResponse }));
    await page.route('**/api/reference-data/matchups?**', (route) => route.fulfill({ json: { data: [matchup] } }));
    await page.route('**/api/reference-data/search?**', (route) => route.fulfill({ json: { data: [
      { resultType: 'matchup', participantId: null, displayName: 'Knicks @ Celtics', contextLabel: label, teamId: null, teamName: null, matchup },
      { resultType: 'team', participantId: 'team-celtics', displayName: 'Celtics', contextLabel: `vs Knicks · ${label}`, teamId: 'team-celtics', teamName: 'Celtics', matchup },
      { resultType: 'player', participantId: 'player-tatum', displayName: 'Jayson Tatum', contextLabel: `Celtics · Knicks @ Celtics · ${label}`, teamId: 'team-celtics', teamName: 'Celtics', matchup },
    ] } }));

    await page.goto('/submit');
    await page.getByRole('button', { name: 'Browse offers', exact: true }).click();
    await page.getByRole('button', { name: 'NBA' }).click();
    await page.getByLabel('Date').fill('2026-04-02');
    await page.getByRole('button', { name: 'Search' }).click();
    await page.getByPlaceholder('Type a player, team, or matchup').fill('Celtics');

    await expect(page.getByText(/^Knicks @ Celtics · 7:30\sPM/)).toHaveCount(3);
    await expect(page.getByText('vs Knicks', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Jayson Tatum/ }).getByText('Celtics', { exact: true })).toBeVisible();
    await expect(page.getByText(/12:00\sAM/)).toHaveCount(0);
  });
});

test.describe('live prices outside Eastern time', () => {
  test.use({ timezoneId: 'America/Los_Angeles' });

  test('the price status waits for a game, game times are Eastern and labeled, and the slip names the player\'s own team', async ({ page }) => {
    const snapshotAt = new Date(Date.now() - 60_000).toISOString();
    let releasePrices = () => {};
    const pricesHeld = new Promise<void>((resolve) => { releasePrices = resolve; });
    await page.route('**/api/reference-data/catalog', (route) => route.fulfill({ json: catalogResponse }));
    await page.route('**/api/reference-data/matchups?**', (route) => route.fulfill({ json: { data: [
      { ...matchupResponse.data[0]!, eventDate: '2026-04-02', startTime: '2026-04-03T01:00:00.000Z' },
    ] } }));
    await page.route('**/api/reference-data/events/evt-1/browse*', async (route) => {
      await pricesHeld;
      await route.fulfill({ json: { data: {
        ...eventBrowseResponse.data,
        offers: eventBrowseResponse.data.offers.map((offer) => ({ ...offer, snapshotAt })),
      } } });
    });

    await page.goto('/submit');
    await page.getByRole('button', { name: 'Browse offers', exact: true }).click();
    await page.getByRole('button', { name: 'NBA' }).click();
    await page.getByLabel('Date').fill('2026-04-02');

    const game = page.getByRole('button', { name: /Jazz @ Nuggets/ });
    const status = page.getByTestId('offer-status');
    await expect(game).toContainText(/9:00\sPM ET/);
    await expect(status).toHaveText('Choose a game for live offers');

    await game.click();
    await expect(status).toHaveText('Loading offers');
    releasePrices();
    await expect(status).toHaveText('Live offers available');

    await page.getByRole('button', { name: /Player Prop/i }).first().click();
    await page.locator('.price-row', { hasText: 'Jamal Murray' }).getByRole('button', { name: /^Over/ }).click();
    const artwork = page.getByTestId('participant-artwork');
    await expect(artwork).toContainText('Jamal Murray');
    await expect(artwork).toContainText('Nuggets · NBA');
    await expect(artwork).not.toContainText('Jazz');
  });

  test('prices that fail to load are not reported as no live offers', async ({ page }) => {
    await page.route('**/api/reference-data/catalog', (route) => route.fulfill({ json: catalogResponse }));
    await page.route('**/api/reference-data/matchups?**', (route) => route.fulfill({ json: matchupResponse }));
    await page.route('**/api/reference-data/events/evt-1/browse*', (route) => route.fulfill({
      status: 500, json: { error: { code: 'INTERNAL', message: 'Unable to load offers' } },
    }));

    await page.goto('/submit');
    await page.getByRole('button', { name: 'Browse offers', exact: true }).click();
    await page.getByRole('button', { name: 'NBA' }).click();
    await page.getByLabel('Date').fill('2026-04-02');
    await page.getByRole('button', { name: /Jazz @ Nuggets/ }).click();
    await expect(page.getByTestId('offer-status')).toHaveText('Offers didn’t load');
  });

  test('old prices show the Eastern time they were seen', async ({ page }) => {
    await page.route('**/api/reference-data/catalog', (route) => route.fulfill({ json: catalogResponse }));
    await page.route('**/api/reference-data/matchups?**', (route) => route.fulfill({ json: matchupResponse }));
    await page.route('**/api/reference-data/events/evt-1/browse*', (route) => route.fulfill({ json: eventBrowseResponse }));

    await page.goto('/submit');
    await page.getByRole('button', { name: 'Browse offers', exact: true }).click();
    await page.getByRole('button', { name: 'NBA' }).click();
    await page.getByLabel('Date').fill('2026-04-02');
    await page.getByRole('button', { name: /Jazz @ Nuggets/ }).click();
    await expect(page.getByText(/^Odds as of Apr 2, 6:55\sPM ET$/)).toBeVisible();
  });
});

test('units and conviction expose operator-safe bounded controls', async ({ page }) => {
  await page.route('**/api/reference-data/catalog', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(catalogResponse),
    });
  });

  await page.goto('/submit');
  await page.getByRole('button', { name: 'NFL', exact: true }).click();

  await expect(page.getByRole('button', { name: '0.5u', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '1u', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '3u', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '6', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '10', exact: true })).toBeVisible();
});

test('moneyline flow uses sportsbook-first filtering and matchup teams instead of free-text winner entry', async ({ page }) => {
  let submittedPayload: Record<string, unknown> | null = null;

  await page.route('**/api/reference-data/catalog', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(catalogResponse),
    });
  });

  await page.route('**/api/reference-data/matchups?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(nbaLookupMatchupsResponse),
    });
  });

  await page.route('**/api/reference-data/events/evt-celtics/browse*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(nbaLookupEventBrowseResponse),
    });
  });

  await page.route('**/api/submissions', async (route) => {
    submittedPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: {
          submissionId: 'sub_moneyline_123',
          pickId: 'pick_moneyline_123',
          lifecycleState: 'validated',
        },
      }),
    });
  });

  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();

  await page.getByRole('button', { name: 'NBA' }).click();
  await page.getByLabel('Date').fill('2026-04-02');
  await expect(page.getByRole('button', { name: 'Fanatics', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Knicks @ Celtics/i }).click();
  await expect(page.getByRole('button', { name: /Bulls @ Lakers/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Change game' })).toBeVisible();
  await page.getByRole('button', { name: /Moneyline/i }).first().click();

  await expect(page.getByText('Pick Details')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Celtics Fanatics -135/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /Knicks Fanatics \+115/i })).toBeVisible();
  await expect(page.getByText('-135')).toBeVisible();
  await expect(page.getByText('+115')).toBeVisible();
  await expect(page.getByLabel('Team to Win')).toHaveCount(0);

  await page.getByRole('button', { name: /Celtics Fanatics -135/i }).click();
  await expect(page.locator('input[name="odds"]')).toHaveValue('-135');
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  await page.getByRole('button', { name: '1u', exact: true }).click();
  await page.locator('[data-testid="smart-form-submit-button"]:visible').click();

  await expect(page.getByText('Pick Saved')).toBeVisible();
  expect(submittedPayload).not.toBeNull();
  expect(submittedPayload?.market).toBe('moneyline');
  expect(submittedPayload?.selection).toContain('Celtics');
});

test('spread flow collapses the slate and preloads side, line, and odds from live offers', async ({ page }) => {
  let submittedPayload: Record<string, unknown> | null = null;

  await page.route('**/api/reference-data/catalog', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(catalogResponse),
    });
  });

  await page.route('**/api/reference-data/matchups?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(nbaLookupMatchupsResponse),
    });
  });

  await page.route('**/api/reference-data/events/evt-celtics/browse*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(nbaLookupEventBrowseResponse),
    });
  });

  await page.route('**/api/submissions', async (route) => {
    submittedPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: {
          submissionId: 'sub_spread_123',
          pickId: 'pick_spread_123',
          lifecycleState: 'validated',
        },
      }),
    });
  });

  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();

  await page.getByRole('button', { name: 'NBA' }).click();
  await page.getByLabel('Date').fill('2026-04-02');
  await expect(page.getByRole('button', { name: 'Fanatics', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Knicks @ Celtics/i }).click();

  await expect(page.getByRole('button', { name: /Bulls @ Lakers/i })).toHaveCount(0);
  await page.getByRole('button', { name: /Spread/i }).first().click();

  await expect(page.getByText('Pick Details')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Celtics.*-4.5.*-110/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /Knicks.*\+4.5.*-110/i })).toBeVisible();

  await page.getByRole('button', { name: /Celtics.*-4.5.*-110/i }).click();
  await expect(page.locator('input[name="odds"]')).toHaveValue('-110');
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  await page.getByRole('button', { name: '1u', exact: true }).click();
  await page.locator('[data-testid="smart-form-submit-button"]:visible').click();

  await expect(page.getByText('Pick Saved')).toBeVisible();
  expect(submittedPayload).not.toBeNull();
  expect(submittedPayload?.market).toBe('game_spread');
  expect(submittedPayload?.selection).toContain('Celtics -4.5');
});

test('spread fallback keeps the selected matchup compact when live offers are missing', async ({ page }) => {
  const spreadlessEventBrowseResponse = {
    data: {
      ...nbaLookupEventBrowseResponse.data,
      offers: nbaLookupEventBrowseResponse.data.offers.filter((offer) => offer.marketTypeId !== 'game_spread'),
    },
  };

  await page.route('**/api/reference-data/catalog', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(catalogResponse),
    });
  });

  await page.route('**/api/reference-data/matchups?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(nbaLookupMatchupsResponse),
    });
  });

  await page.route('**/api/reference-data/events/evt-celtics/browse*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(spreadlessEventBrowseResponse),
    });
  });

  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();

  await page.getByRole('button', { name: 'NBA' }).click();
  await page.getByLabel('Date').fill('2026-04-02');
  await page.getByRole('button', { name: /Knicks @ Celtics/i }).click();
  await page.getByRole('button', { name: /Spread/i }).first().click();

  await expect(page.getByText('No offers are listed for this market. Your matchup is selected; enter the line and odds below.')).toBeVisible();
  await expect(page.locator('form').getByText('Market family', { exact: true })).toHaveCount(1);
  await expect(page.getByText('Matchup locked from Browse Setup: Knicks @ Celtics')).toBeVisible();
  await expect(page.getByRole('button', { name: /Celtics.*Enter line/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /Knicks.*Enter line/i })).toBeVisible();
  await expect(page.getByLabel('Matchup')).toHaveCount(0);
  await expect(page.getByLabel('Team')).toHaveCount(0);
});

test('total fallback keeps the selected matchup compact when live offers are missing', async ({ page }) => {
  const totallessEventBrowseResponse = {
    data: {
      ...nbaLookupEventBrowseResponse.data,
      offers: nbaLookupEventBrowseResponse.data.offers.filter((offer) => offer.marketTypeId !== 'game_total'),
    },
  };

  await page.route('**/api/reference-data/catalog', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(catalogResponse),
    });
  });

  await page.route('**/api/reference-data/matchups?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(nbaLookupMatchupsResponse),
    });
  });

  await page.route('**/api/reference-data/events/evt-celtics/browse*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(totallessEventBrowseResponse),
    });
  });

  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();

  await page.getByRole('button', { name: 'NBA' }).click();
  await page.getByLabel('Date').fill('2026-04-02');
  await page.getByRole('button', { name: /Knicks @ Celtics/i }).click();
  await page.getByRole('button', { name: /Total/i }).first().click();

  await expect(page.getByText('No offers are listed for this market. Your matchup is selected; enter the line and odds below.')).toBeVisible();
  await expect(page.locator('form').getByText('Market family', { exact: true })).toHaveCount(1);
  await expect(page.getByText('Matchup locked from Browse Setup: Knicks @ Celtics')).toBeVisible();
  await expect(page.getByRole('button', { name: /Over.*Enter total/i })).toBeVisible();
  await expect(page.locator('.live-card [data-slip-label="Pick"]')).toContainText('Knicks @ Celtics');
  await expect(page.getByRole('button', { name: /Under.*Enter total/i })).toBeVisible();
  await expect(page.getByLabel('Matchup')).toHaveCount(0);
  await expect(page.getByLabel('Over / Under')).toHaveCount(0);
});

test('team total fallback keeps the selected matchup compact when live offers are missing', async ({ page }) => {
  const teamTotallessEventBrowseResponse = {
    data: {
      ...nbaLookupEventBrowseResponse.data,
      offers: nbaLookupEventBrowseResponse.data.offers.filter((offer) => offer.marketTypeId !== 'team_total'),
    },
  };

  await page.route('**/api/reference-data/catalog', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(catalogResponse),
    });
  });

  await page.route('**/api/reference-data/matchups?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(nbaLookupMatchupsResponse),
    });
  });

  await page.route('**/api/reference-data/events/evt-celtics/browse*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(teamTotallessEventBrowseResponse),
    });
  });

  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();

  await page.getByRole('button', { name: 'NBA' }).click();
  await page.getByLabel('Date').fill('2026-04-02');
  await page.getByRole('button', { name: /Knicks @ Celtics/i }).click();
  await page.getByRole('button', { name: /Team Total/i }).first().click();

  await expect(page.getByText('No offers are listed for this market. Your matchup is selected; enter the line and odds below.')).toBeVisible();
  await expect(page.locator('form').getByText('Market family', { exact: true })).toHaveCount(1);
  await expect(page.getByText('Matchup locked from Browse Setup: Knicks @ Celtics')).toBeVisible();
  await expect(page.getByRole('button', { name: /Celtics.*Pick team/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /Knicks.*Pick team/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /Over.*Enter total/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /Under.*Enter total/i })).toBeVisible();
  await expect(page.locator('input[name="eventName"]')).toHaveCount(0);
  await expect(page.locator('input[name="team"]')).toHaveCount(0);
  await expect(page.getByText('Over or Under', { exact: true })).toHaveCount(0);
});

test('alternate live books surface when selected sportsbook has no coverage for a market', async ({ page }) => {
  // Event browse returns player-prop offers only from DraftKings and BetMGM — no Fanatics props.
  // The form should detect this mismatch and render "Live books available now" with the alternate books.
  const noFanaticsPropsResponse = {
    data: {
      ...nbaLookupEventBrowseResponse.data,
      offers: [
        {
          sportsbookId: 'draftkings',
          sportsbookName: 'DraftKings',
          marketTypeId: 'player.points',
          marketDisplayName: 'Player Points',
          participantId: 'player-tatum',
          participantName: 'Jayson Tatum',
          line: 28.5,
          overOdds: -115,
          underOdds: -105,
          snapshotAt: '2026-04-02T22:55:00.000Z',
          providerKey: 'sgo',
          providerMarketKey: 'nba-player-points-dk',
          providerParticipantId: 'provider-tatum',
        },
        {
          sportsbookId: 'betmgm',
          sportsbookName: 'BetMGM',
          marketTypeId: 'player.points',
          marketDisplayName: 'Player Points',
          participantId: 'player-tatum',
          participantName: 'Jayson Tatum',
          line: 28.5,
          overOdds: -112,
          underOdds: -108,
          snapshotAt: '2026-04-02T22:55:00.000Z',
          providerKey: 'sgo',
          providerMarketKey: 'nba-player-points-mgm',
          providerParticipantId: 'provider-tatum',
        },
      ],
    },
  };

  await page.route('**/api/reference-data/catalog', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalogResponse) });
  });
  await page.route('**/api/reference-data/matchups?**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(nbaLookupMatchupsResponse) });
  });
  await page.route('**/api/reference-data/events/evt-celtics/browse*', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(noFanaticsPropsResponse) });
  });
  await page.route('**/api/reference-data/search?**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(nbaLookupBrowseSearchResponse) });
  });
  await page.route('**/api/reference-data/search/players?**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [{ participantId: 'player-tatum', displayName: 'Jayson Tatum', participantType: 'player' }] }) });
  });

  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();

  await page.getByRole('button', { name: 'NBA' }).click();
  await page.getByLabel('Date').fill('2026-04-02');
  await page.getByRole('button', { name: /Knicks @ Celtics/i }).click();
  await page.getByRole('button', { name: /Player Prop/i }).first().click();
  await page.getByRole('button', { name: /Celtics/i }).click();
  await page.getByPlaceholder('Type a player name').fill('Jays');
  await page.getByRole('button', { name: /Jayson Tatum/i }).click();
  await page.getByRole('combobox', { name: 'Stat Type' }).click();
  await page.getByRole('option', { name: 'Points', exact: true }).click();

  // Fanatics has no coverage — alternate live books remain immediately selectable.
  await expect(page.getByText('Available on:', { exact: true })).toBeVisible();
  const draftKingsButtons = page.getByRole('button', { name: 'DraftKings' });
  await expect(draftKingsButtons).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'BetMGM' }).last()).toBeVisible();

  // Clicking DraftKings should switch context and show live offers
  await draftKingsButtons.last().click();
  await expect(page.getByText('No live fanatics offers for this market right now.')).toHaveCount(0);
});

test('nhl moneyline uses the same guided game-market flow as nba', async ({ page }) => {
  let submittedPayload: Record<string, unknown> | null = null;

  await page.route('**/api/reference-data/catalog', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(catalogResponse),
    });
  });

  await page.route('**/api/reference-data/matchups?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(nhlLookupMatchupsResponse),
    });
  });

  await page.route('**/api/reference-data/events/evt-kraken/browse*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(nhlLookupEventBrowseResponse),
    });
  });

  await page.route('**/api/submissions', async (route) => {
    submittedPayload = route.request().postDataJSON() as Record<string, unknown>;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: {
          submissionId: 'sub_nhl_ml_123',
          pickId: 'pick_nhl_ml_123',
          lifecycleState: 'validated',
        },
      }),
    });
  });

  await page.goto('/submit');
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();

  await page.getByRole('button', { name: 'NHL' }).click();
  await page.getByLabel('Date').fill('2026-04-02');
  await expect(page.getByRole('button', { name: 'Fanatics', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Blackhawks @ Kraken/i }).click();
  await page.getByRole('button', { name: /Moneyline/i }).first().click();

  await expect(page.getByRole('button', { name: /Kraken/i })).toBeVisible();
  await expect(page.getByRole('button', { name: /Blackhawks/i })).toBeVisible();
  await expect(page.getByText('Pick Details')).toHaveCount(0);
  await page.getByRole('button', { name: /Kraken.*-125/i }).click();
  await expect(page.locator('input[name="odds"]')).toHaveValue('-125');
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  await page.getByRole('button', { name: '1u', exact: true }).click();
  await page.locator('[data-testid="smart-form-submit-button"]:visible').click();

  await expect(page.getByText('Pick Saved')).toBeVisible();
  expect(submittedPayload).not.toBeNull();
  expect(submittedPayload?.market).toBe('moneyline');
  expect(submittedPayload?.selection).toContain('Kraken');
});

// UTV2-1859 — the Milestone 1 step-4 path, driven end to end in a browser.
//
// This is the case Griff found refused: a player prop on a sport with no
// scheduled event, resolved through the structured canonical fallback. Before
// this lane the browser refused it locally with "Select a canonical matchup" and
// issued no POST at all, so no server-side evidence could see the defect. The
// assertion that matters is therefore that the request is *sent*, and sent with
// truthful structured provenance and Track Only distribution.
test('a structured-fallback player prop with no scheduled event submits', async ({ page }) => {
  let submittedPayload: Record<string, unknown> | null = null;
  let submissionRequests = 0;

  await page.route('**/api/reference-data/catalog', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(catalogResponse),
    });
  });

  // No scheduled events for this sport and date — the containment condition the
  // pilot actually runs under, with provider ingestion parked.
  await page.route('**/api/reference-data/matchups?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: [] }),
    });
  });

  await page.route('**/api/reference-data/search?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: [] }),
    });
  });

  await page.route('**/api/reference-data/search/teams?**', async (route) => {
    const query = new URL(route.request().url()).searchParams.get('query')?.toLowerCase() ?? '';
    const teams = [
      { participantId: 'team-celtics', displayName: 'Celtics', participantType: 'team' },
      { participantId: 'team-knicks', displayName: 'Knicks', participantType: 'team' },
    ].filter((team) => team.displayName.toLowerCase().includes(query));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: teams }),
    });
  });

  // teamId is the provider observation edge UTV2-1856 taught the server to read.
  // It is what makes membership verifiable with no event row involved.
  await page.route('**/api/reference-data/search/players?**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: [
          {
            participantId: 'player-tatum',
            displayName: 'Jayson Tatum',
            participantType: 'player',
            teamId: 'team-celtics',
          },
        ],
      }),
    });
  });

  await page.route('**/api/submissions', async (route) => {
    submissionRequests += 1;
    submittedPayload = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({ data: { id: 'sub-utv2-1859', status: 'accepted' } }),
    });
  });

  await page.goto('/submit');

  await page.getByRole('button', { name: 'NBA' }).click();
  await page.getByLabel('Date').fill('2026-04-02');
  await page.getByRole('button', { name: 'Manual entry' }).click();

  await page.getByLabel('Away Team').fill('Knicks');
  await page.getByRole('button', { name: /Knicks/i }).first().click();
  await page.getByLabel('Home Team').fill('Celtics');
  await page.getByRole('button', { name: /Celtics/i }).first().click();

  await page.getByRole('button', { name: /Player Prop/i }).first().click();

  await page.getByTestId('manual-matchup-team-choices').getByRole('button', { name: 'Celtics', exact: true }).click();

  await page.getByLabel('Player', { exact: true }).fill('Jays');
  await page.getByRole('button', { name: /^Jayson Tatum/ }).click();

  await page.getByRole('combobox', { name: 'Stat Type' }).click();
  await page.getByRole('option', { name: 'Points', exact: true }).click();
  await page.getByRole('button', { name: 'Over', exact: true }).click();
  await page.getByLabel('Line', { exact: true }).fill('27.5');
  await page.getByLabel('Odds', { exact: true }).fill('-110');
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);

  await page.locator('[data-testid="smart-form-submit-button"]:visible').click();

  await expect.poll(() => submissionRequests).toBe(1);

  const payload = submittedPayload as unknown as Record<string, unknown> & {
    metadata?: Record<string, unknown> & {
      distributionMode?: string;
      eventId?: string | null;
      participantResolution?: {
        resolution?: string;
        eventId?: string | null;
        away?: { participantId?: string };
        home?: { participantId?: string };
        player?: { participantId?: string; teamId?: string | null };
      };
    };
  };
  // Track Only: the pilot must not be able to create member delivery.
  expect(payload.metadata?.distributionMode).toBe('track-only');

  // Truthful provenance: canonical participants, and no canonical event claimed.
  const resolution = payload.metadata?.participantResolution;
  expect(resolution?.resolution).toBe('canonical');
  expect(resolution?.eventId ?? null).toBeNull();
  expect(resolution?.away?.participantId).toBe('team-knicks');
  expect(resolution?.home?.participantId).toBe('team-celtics');
  expect(resolution?.player?.participantId).toBe('player-tatum');
  // The provider observation edge UTV2-1856 reads instead of an event browse.
  // Without it the server refuses, and refusing here would be the same defect
  // this lane repaired, one rule later.
  expect(resolution?.player?.teamId).toBe('team-celtics');
  expect(payload.metadata?.eventId ?? null).toBeNull();
});

for (const { screen, viewport, submitLabel } of [
  { screen: 'phone', viewport: { width: 390, height: 844 }, submitLabel: 'Add: Odds' },
  { screen: 'desktop', viewport: { width: 1280, height: 720 }, submitLabel: 'Add: Odds' },
]) {
  test(`${screen}: a pick missing odds and conviction says so, keeps what was entered, and sends once when corrected`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const sent: Array<Record<string, unknown>> = [];
    for (const [url, body] of [
      ['**/api/reference-data/catalog', catalogResponse],
      ['**/api/reference-data/matchups?**', nbaLookupMatchupsResponse],
      ['**/api/reference-data/events/evt-celtics/browse*', nbaLookupEventBrowseResponse],
    ] as const) {
      await page.route(url, (route) => route.fulfill({ json: body }));
    }
    await page.route('**/api/submissions', async (route) => {
      sent.push(route.request().postDataJSON() as Record<string, unknown>);
      // Slow enough for a second tap to land while the first is still saving.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await route.fulfill({
        json: { data: { submissionId: 'sub_once', pickId: 'pick_once', lifecycleState: 'validated' } },
      });
    });
    const submit = page.getByTestId('smart-form-submit-button').filter({ visible: true });
    const odds = page.locator('input[name="odds"]');
    const requestDelivery = page.getByRole('radio', { name: /^Official pick/ });
    const chosenUnits = page.getByRole('button', { name: 'Decrease units' }).locator('xpath=following-sibling::span');

    await page.goto('/submit');
    await openSetup(page);
    await page.getByRole('button', { name: 'Browse offers', exact: true }).click();
    await page.getByRole('button', { name: 'NBA' }).click();
    await page.getByLabel('Date').fill('2026-04-02');
    await page.getByRole('button', { name: /Knicks @ Celtics/i }).click();
    await page.getByRole('button', { name: /Spread/i }).first().click();
    await page.getByRole('button', { name: /Celtics.*-4.5.*-110/i }).click();
    await page.getByRole('button', { name: '2u', exact: true }).click();
    await requestDelivery.check();
    await odds.fill('');

    await expect(submit).toHaveText(submitLabel);
    await submit.click();

    await expect(page.getByText('Pick not submitted', { exact: true })).toBeInViewport();
    await expect(page.getByText('Missing or not valid: Odds, Conviction.', { exact: true })).toBeInViewport();
    await expect(odds).toBeInViewport();
    await expect(odds).toBeFocused();
    // The phone's button sits in the bar fixed to the bottom of the screen.
    if (screen === 'phone') await expect(submit).toBeInViewport();
    await expect(submit).toBeEnabled();
    expect(sent).toHaveLength(0);

    await expect(page.getByLabel('Date')).toHaveValue('2026-04-02');
    await expect(chosenUnits).toHaveText('2u');
    await expect(requestDelivery).toBeChecked();

    // Only the two missing answers are given. Everything else is sent as first entered.
    await odds.fill('-115');
    await page.getByRole('button', { name: '8', exact: true }).click();
    await submit.dblclick();

    await expect(page.getByText('Pick Saved')).toBeVisible();
    await expect(page.getByText('Pick not submitted', { exact: true })).toHaveCount(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      selection: expect.stringContaining('Celtics -4.5'),
      line: -4.5,
      odds: -115,
      stakeUnits: 2,
      metadata: { eventId: 'evt-celtics', capperConviction: 8, sportsbook: 'fanatics', distributionMode: 'delivery-eligible' },
    });
  });
}
