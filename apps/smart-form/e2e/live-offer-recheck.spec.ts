import { type Page } from '@playwright/test';
import { chooseTrackOnly, expect, test, leaveTicket, openSetup, openTicket } from './form-test';

// SYNTHETIC OFFLINE UI PROOF ONLY: every /api call is answered here. No SGO request,
// database or delivery is involved, and no name below is a real team.
test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });

const EVENT_ID = 'FIXTURE-RECHECK-EVENT';
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const teams = [
  { participantId: 'FIXTURE-AWAY', teamId: 'FIXTURE-AWAY', displayName: 'Fixture Away', role: 'away' },
  { participantId: 'FIXTURE-HOME', teamId: 'FIXTURE-HOME', displayName: 'Fixture Home', role: 'home' },
];
const event = {
  eventId: EVENT_ID, externalId: 'FIXTURE-RECHECK-PROVIDER-EVENT', eventName: 'Fixture Away @ Fixture Home',
  eventDate: '2030-01-01', startTime: '2030-01-01T20:25:00.000Z', status: 'scheduled', sportId: 'NFL', leagueId: 'nfl',
};
const spread = (line: number, odds: number, ageMinutes: number) => ({
  sportsbookId: 'fanatics', sportsbookName: 'Fanatics', marketTypeId: 'spread', marketDisplayName: 'Spread',
  participantId: 'FIXTURE-AWAY', participantName: 'Fixture Away', line, overOdds: odds, underOdds: null,
  snapshotAt: minutesAgo(ageMinutes), providerKey: 'sgo', providerMarketKey: 'points-all-game-sp', providerParticipantId: null,
});
type Offer = Omit<ReturnType<typeof spread>, 'participantId' | 'participantName' | 'underOdds'> & {
  participantId: string | null; participantName: string | null; underOdds: number | null;
};

async function openSpread(page: Page, replies: Array<Offer[] | 'error'>, market = /Spread/) {
  const submitted: Array<{ odds: number; line: number; metadata: Record<string, unknown> }> = [];
  await page.addInitScript(() => {
    const encode = (value: Record<string, unknown>) => btoa(JSON.stringify(value)).replace(/=/g, '');
    localStorage.setItem('ut_capper_token', `${encode({ alg: 'HS256' })}.${encode({ sub: 'griff843', capperId: 'griff843', displayName: 'Griff Test', role: 'capper', exp: Math.floor(Date.now() / 1000) + 3600 })}.test`);
  });
  await page.route('**/api/**', async (route) => {
    const { pathname } = new URL(route.request().url());
    const reply = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (pathname === '/api/auth/session') return reply({ user: { name: 'Griff Test' }, capperId: 'griff843', expires: '2030-01-01T00:00:00.000Z' });
    if (pathname === '/api/reference-data/catalog') return reply({ data: {
      sports: [{ id: 'NFL', name: 'NFL', marketTypes: ['moneyline', 'spread', 'total'], statTypes: [], teams: [] }],
      sportsbooks: [{ id: 'fanatics', name: 'Fanatics' }], ticketTypes: [], cappers: [{ id: 'griff843', displayName: 'Griff Test' }],
    } });
    if (pathname === '/api/reference-data/availability') return reply({ data: { sportId: 'NFL', teamsAvailable: true, playersAvailable: true } });
    if (pathname === '/api/reference-data/matchups') return reply({ data: [{ ...event, teams }] });
    if (pathname === `/api/reference-data/events/${EVENT_ID}/browse`) {
      const offers = replies.length > 1 ? replies.shift()! : replies[0]!;
      if (offers === 'error') return reply({ error: { message: 'boom' } }, 500);
      return reply({ data: { ...event, offers, participants: teams.map((team) => ({ ...team, canonicalId: team.teamId, participantType: 'team', teamName: team.displayName })) } });
    }
    if (pathname.startsWith('/api/reference-data/')) return reply({ data: [] });
    if (pathname === '/api/submissions') {
      submitted.push(route.request().postDataJSON());
      return reply({ data: { submissionId: 'FIXTURE-SUBMISSION', pickId: 'FIXTURE-PICK', lifecycleState: 'validated' } });
    }
    return reply({ error: { message: 'Offline fixture endpoint unavailable' } }, 501);
  });
  await page.goto('/submit');
  await openSetup(page);
  await page.getByRole('button', { name: 'Browse offers', exact: true }).click();
  await page.getByRole('button', { name: 'NFL', exact: true }).click();
  await page.getByRole('button', { name: /Fixture Away @ Fixture Home/ }).click();
  await page.getByRole('button', { name: market }).first().click();
  return submitted;
}

const priceButton = (page: Page) => page.getByRole('button', { name: /^Fixture Away Fanatics/ });
const odds = (page: Page) => page.getByLabel('Odds', { exact: true });
async function recheck(page: Page) {
  await leaveTicket(page);
  await page.getByRole('button', { name: 'Re-check offers' }).click();
}
async function submit(page: Page) {
  await openTicket(page);
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  await page.locator('[data-testid="smart-form-submit-button"]:visible').click();
}

test('a moved price leaves the ticket until the capper taps the new one, which is then saved', async ({ page }) => {
  const submitted = await openSpread(page, [[spread(-3.5, -110, 20)], [spread(-4.5, -105, 1)]]);
  await priceButton(page).click();
  await expect(odds(page)).toHaveValue('-110');
  await recheck(page);
  await expect(page.getByText(/That price has changed/)).toBeVisible();
  await expect(odds(page)).toHaveValue('');
  await priceButton(page).click();
  await expect(odds(page)).toHaveValue('-105');
  await submit(page);
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]).toMatchObject({
    line: -4.5, odds: -105,
    metadata: { submissionMode: 'live-offer', manualEntry: false, selectedOffer: { sportsbookId: 'fanatics', side: 'side', line: -4.5, odds: -105 } },
  });
});

test('an unchanged price survives a re-check and is saved with the newer observation time', async ({ page }) => {
  const fresh = spread(-3.5, -110, 1);
  const submitted = await openSpread(page, [[spread(-3.5, -110, 20)], [fresh]]);
  await priceButton(page).click();
  await recheck(page);
  await expect(page.getByText('Offers re-checked. Your price has not changed.')).toBeVisible();
  await submit(page);
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]!.metadata).toMatchObject({ submissionMode: 'live-offer', selectedOffer: { snapshotAt: fresh.snapshotAt } });
});

test('a failed re-check says so and keeps the last known prices', async ({ page }) => {
  await openSpread(page, [[spread(-3.5, -110, 5)], 'error']);
  await priceButton(page).click();
  await recheck(page);
  await expect(page.getByText(/Could not re-check offers/)).toBeVisible();
  await expect(odds(page)).toHaveValue('-110');
});

test('a price older than 30 minutes is labelled stale, and an edited price is saved as edited', async ({ page }) => {
  const submitted = await openSpread(page, [[spread(-3.5, -110, 45)]]);
  await expect(page.getByTestId('offer-age')).toHaveText('Stale · 45m ago');
  await priceButton(page).click();
  await odds(page).fill('-120');
  await submit(page);
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]).toMatchObject({
    odds: -120,
    metadata: { manualEntry: true, manualOverrideFields: ['odds'], selectedOffer: { line: -3.5, odds: -110 } },
  });
});

test('a game total filed under player points is listed and saved as the game total', async ({ page }) => {
  const base = { ...spread(226.5, -112, 2), participantId: null, participantName: null, underOdds: -108 };
  const submitted = await openSpread(page, [[
    { ...base, marketTypeId: 'player_points_ou', marketDisplayName: 'Player Points O/U', providerMarketKey: 'points-all-game-ou' },
    { ...base, line: 210.5, marketTypeId: 'game_reg_total_ou', marketDisplayName: 'Regulation Total', providerMarketKey: 'points-all-reg-ou' },
  ]], /Total/);
  await expect(page.getByText('210.5')).toHaveCount(0);
  await page.getByRole('button', { name: /^Under -108$/ }).click();
  await submit(page);
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]).toMatchObject({
    market: 'game_total_ou', selection: 'U 226.5', line: 226.5, odds: -108,
    metadata: { marketType: 'total', selectedOffer: { marketTypeId: 'game_total_ou', side: 'under', line: 226.5, odds: -108 } },
  });
});
