import { type Page } from '@playwright/test';
import { chooseTrackOnly, expect, test, leaveTicket, openSetup, openTicket } from './form-test';

// SYNTHETIC OFFLINE UI PROOF ONLY: every /api call is answered here. No SGO request,
// database or delivery is involved, and no name below is a real team.
test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });

const EVENT_ID = 'FIXTURE-LIMIT-EVENT';
const teams = [
  { participantId: 'FIXTURE-AWAY', teamId: 'FIXTURE-AWAY', displayName: 'Fixture Away', role: 'away' },
  { participantId: 'FIXTURE-HOME', teamId: 'FIXTURE-HOME', displayName: 'Fixture Home', role: 'home' },
];
const event = {
  eventId: EVENT_ID, externalId: 'FIXTURE-LIMIT-PROVIDER-EVENT', eventName: 'Fixture Away @ Fixture Home',
  eventDate: '2030-01-01', startTime: '2030-01-01T20:25:00.000Z', status: 'scheduled', sportId: 'NFL', leagueId: 'nfl',
};
const spread = (teamIndex: 0 | 1, line: number) => ({
  sportsbookId: 'fanatics', sportsbookName: 'Fanatics', marketTypeId: 'spread', marketDisplayName: 'Spread',
  participantId: teams[teamIndex]!.teamId, participantName: teams[teamIndex]!.displayName, line, overOdds: -110, underOdds: null,
  snapshotAt: new Date(Date.now() - 60_000).toISOString(), providerKey: 'sgo', providerMarketKey: 'points-all-game-sp', providerParticipantId: null,
});

async function openSpread(page: Page) {
  const submitted: Array<{ line: number; odds: number; metadata: Record<string, unknown> }> = [];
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
      return reply({ data: { ...event, offers: [spread(0, -3.5), spread(1, 3.5)], participants: teams.map((team) => ({ ...team, canonicalId: team.teamId, participantType: 'team', teamName: team.displayName })) } });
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
  await page.getByRole('button', { name: /Spread/ }).first().click();
  return submitted;
}

const price = (page: Page, team: string) => page.getByRole('button', { name: new RegExp(`^${team} Fanatics`) });
const limitLine = (page: Page) => page.getByLabel('Worst number', { exact: true });
const limitOdds = (page: Page) => page.getByLabel('Worst price', { exact: true });
const openLimit = (page: Page) => page.getByText('Good down to (optional)').click();
async function submit(page: Page) {
  await openTicket(page);
  await page.getByRole('button', { name: '8', exact: true }).click();
  await chooseTrackOnly(page);
  await page.locator('[data-testid="smart-form-submit-button"]:visible').click();
}

test('a limit is saved with the pick and shown on the receipt', async ({ page }) => {
  const submitted = await openSpread(page);
  await price(page, 'Fixture Away').click();
  await openLimit(page);
  await limitLine(page).pressSequentially('-4.5');
  await limitOdds(page).pressSequentially('-115');
  await submit(page);
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]).toMatchObject({ line: -3.5, odds: -110, metadata: { manualEntry: false, goodDownTo: { line: -4.5, odds: -115 } } });
  await expect(page.getByText('-4.5 at -115')).toBeVisible();
});

test('a pick without a limit is saved without one', async ({ page }) => {
  const submitted = await openSpread(page);
  await price(page, 'Fixture Away').click();
  await submit(page);
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]!.metadata).not.toHaveProperty('goodDownTo');
});

test('a limit better than the pick blocks the submission and says why', async ({ page }) => {
  const submitted = await openSpread(page);
  await price(page, 'Fixture Away').click();
  await openLimit(page);
  await limitLine(page).pressSequentially('4.5');
  await submit(page);
  await expect(page.getByText(/This line is better than your pick/)).toBeVisible();
  expect(submitted).toHaveLength(0);
});

test('an official 3 unit pick sends without a breakdown, and one typed for another pick is not carried over', async ({ page }) => {
  const submitted = await openSpread(page);
  await price(page, 'Fixture Away').click();
  await openTicket(page);
  await page.getByRole('button', { name: '8', exact: true }).click();
  await page.getByRole('button', { name: '3u', exact: true }).click();
  const why = page.getByLabel('Why we like it', { exact: true });
  await page.getByRole('radio', { name: /^Official pick/ }).check();
  const send = page.locator('[data-testid="smart-form-submit-button"]:visible');
  await expect(send).toHaveText('Post Official Pick');
  await expect(why).toBeHidden();
  await page.getByText('Breakdown (optional)').click();
  await why.fill('The away line starts two new guards this week.');
  await leaveTicket(page);
  await price(page, 'Fixture Home').click();
  await openTicket(page);
  await expect(why).toHaveValue('');
  await send.click();
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]!.metadata).not.toHaveProperty('breakdown');
});

test('choosing the other team clears the limit', async ({ page }) => {
  await openSpread(page);
  await price(page, 'Fixture Away').click();
  await openLimit(page);
  await limitLine(page).pressSequentially('-4.5');
  await limitOdds(page).pressSequentially('-115');
  await leaveTicket(page);
  await price(page, 'Fixture Home').click();
  await expect(limitLine(page)).toHaveValue('');
  await expect(limitOdds(page)).toHaveValue('');
});

test('the ruler steps the odds, and scrolling past it never changes them', async ({ page }) => {
  await openSpread(page);
  await price(page, 'Fixture Away').click();
  const odds = page.getByLabel('Odds', { exact: true });
  const track = page.getByRole('slider', { name: 'Slide odds' });
  await expect(odds).toHaveValue('-110');
  await page.getByRole('button', { name: 'Raise odds' }).click();
  await expect(odds).toHaveValue('-105');
  await page.getByRole('button', { name: 'Raise odds' }).click();
  await expect(odds).toHaveValue('+100');
  await track.press('ArrowLeft');
  await expect(odds).toHaveValue('-105');

  await track.scrollIntoViewIfNeeded();
  const box = (await track.boundingBox())!;
  const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(middle.x, middle.y);
  await page.mouse.down();
  await page.mouse.move(middle.x + 4, middle.y - 60, { steps: 6 });
  await page.mouse.up();
  await expect(odds).toHaveValue('-105');

  // A press near the edge that is let go outside is over: hovering back changes nothing.
  await page.mouse.move(middle.x, box.y + 2);
  await page.mouse.down();
  await page.mouse.move(middle.x, box.y - 20);
  await page.mouse.up();
  await page.mouse.move(middle.x, middle.y);
  await page.mouse.move(middle.x - 80, middle.y, { steps: 8 });
  await expect(odds).toHaveValue('-105');

  await page.mouse.move(middle.x, middle.y);
  await page.mouse.down();
  await page.mouse.move(middle.x - 80, middle.y, { steps: 8 });
  await page.mouse.up();
  await expect(odds).toHaveValue(/^\+1\d\d$/);

  // A slide the browser takes over puts back what was there, also when that was nothing.
  await odds.fill('');
  await odds.blur();
  const moved = (await track.boundingBox())!;
  const start = { x: moved.x + moved.width / 2, y: moved.y + moved.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x - 80, start.y, { steps: 8 });
  await expect(odds).not.toHaveValue('');
  await track.dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse', isPrimary: true });
  await page.mouse.up();
  await expect(odds).toHaveValue('');
});

test('a first half spread with no listed price is typed in, and is not sent as the full game', async ({ page }) => {
  const submitted = await openSpread(page);
  await page.getByRole('button', { name: '1H - 1st Half Spread', exact: true }).click();
  await page.getByRole('button', { name: /^Fixture Home/ }).click();
  await page.getByLabel('1H - 1st Half Spread', { exact: true }).pressSequentially('+3');
  await openTicket(page);
  await page.getByLabel('Odds', { exact: true }).fill('-115');
  await submit(page);
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]).toMatchObject({ market: '1h_spread', selection: 'Fixture Home +3', line: 3, odds: -115, metadata: { marketType: '1h_spread', submissionMode: 'manual' } });
  await expect(page.getByText('1st Half Spread').first()).toBeVisible();
  await expect(page.locator('[data-testid="smart-form-submit-button"]:visible')).toHaveCount(0);
  await expect(page.getByText('Submission failed')).toHaveCount(0);
});

test('a lost answer is called not confirmed, and the same slip can be sent again', async ({ page }) => {
  const submitted = await openSpread(page);
  let lost = true;
  await page.route('**/api/submissions', (route) => (lost ? route.abort('connectionreset') : route.fallback()));
  await price(page, 'Fixture Away').click();
  await submit(page);
  await expect(page.getByText('Not confirmed', { exact: true })).toBeVisible();
  await expect(page.getByText('Submission failed')).toHaveCount(0);
  lost = false;
  await page.locator('[data-testid="smart-form-submit-button"]:visible').click();
  await expect.poll(() => submitted.length).toBe(1);
  await expect(page.locator('[data-testid="smart-form-submit-button"]:visible')).toHaveCount(0);
});
