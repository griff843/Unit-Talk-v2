import { type Page } from '@playwright/test';
import { chooseTrackOnly, expect, test, openSetup, openTicket } from './form-test';

// UTV2-1915 — browser proof for the multi-leg bet slip.
//
// SYNTHETIC OFFLINE UI PROOF ONLY, never staging/persistence evidence. Every
// fixture name and identity is fictional and every nonlocal request is refused,
// so nothing here can be mistaken for live odds, a real game, or a persisted
// pick. The harness follows offline-offer-slip.spec.ts.
//
// The unit suite (test/bet-slip.test.ts) owns the slip's rules. This spec owns the claim that a
// capper can reach them in a browser: add, reorder and remove legs, and send exactly one parlay.
test.use({ serviceWorkers: 'block' });

const fixture = {
  label: 'SYNTHETIC OFFLINE FIXTURE — NOT LIVE ODDS OR A REAL GAME',
  clock: '2026-09-15T20:05:00.000Z',
  eventDate: '2026-09-15',
} as const;

type Submission = {
  market: string;
  odds?: number;
  stakeUnits: number;
  metadata: Record<string, unknown>;
  legs?: Array<{ selection: string; odds: number; eventName: string }>;
};

async function installOfflineFixture(page: Page) {
  const submitted: Submission[] = [];
  const denied: string[] = [];
  await page.clock.setFixedTime(new Date(fixture.clock));
  await page.addInitScript(() => {
    const encode = (value: Record<string, unknown>) =>
      btoa(JSON.stringify(value)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    localStorage.setItem(
      'ut_capper_token',
      `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
        sub: 'griff843',
        capperId: 'griff843',
        displayName: 'Griff Test',
        role: 'capper',
        exp: Math.floor(Date.now() / 1000) + 3600,
      })}.test-signature`,
    );
  });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      denied.push(url.origin);
      return route.abort('blockedbyclient');
    }
    const fulfill = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/auth/session') {
      return fulfill({
        user: { name: 'Griff Test' },
        capperId: 'griff843',
        expires: '2026-09-16T20:05:00.000Z',
      });
    }
    if (url.pathname === '/api/reference-data/catalog') {
      return fulfill({
        data: {
          sports: [
            {
              id: 'NFL',
              name: 'NFL',
              marketTypes: ['player-prop', 'moneyline', 'spread', 'total', 'team-total'],
              statTypes: ['Passing Yards', 'Rushing Yards', 'Receiving Yards'],
              teams: [],
            },
          ],
          sportsbooks: [{ id: 'fanatics', name: 'Fanatics' }],
          ticketTypes: [],
          cappers: [{ id: 'griff843', displayName: 'Griff Test' }],
        },
      });
    }
    if (url.pathname === '/api/reference-data/availability') {
      return fulfill({ data: { sportId: 'NFL', teamsAvailable: true, playersAvailable: true } });
    }
    if (url.pathname === '/api/submissions' && route.request().method() === 'POST') {
      submitted.push(route.request().postDataJSON() as Submission);
      return fulfill({
        data: {
          submissionId: 'STAGING-FIXTURE-SIMULATED-SUBMISSION',
          pickId: 'STAGING-FIXTURE-SIMULATED-PICK',
          lifecycleState: 'validated',
        },
      });
    }
    if (url.pathname === '/api/reference-data/search/teams') {
      const query = (url.searchParams.get('q') ?? '').toLowerCase();
      return fulfill({
        data: TEAMS.filter((name) => query && name.toLowerCase().includes(query)).map((name) => ({
          participantId: `fixture-${name}`, displayName: name, participantType: 'team',
        })),
      });
    }
    if (url.pathname.startsWith('/api/reference-data/')) {
      return fulfill({ data: [] });
    }
    if (url.pathname.startsWith('/api/')) {
      return fulfill({ error: { message: 'Offline fixture endpoint unavailable' } }, 501);
    }
    return route.continue(); // Local document/static assets only; no API passthrough.
  });
  return { submitted, denied };
}

const TEAMS = ['Fixture Ants', 'Fixture Bees', 'Fixture Cats', 'Fixture Dogs'];

/** An NFL moneyline form with a conviction and one unit chosen. */
async function openMoneyline(page: Page) {
  await page.goto('/submit');
  await page.getByRole('button', { name: 'NFL', exact: true }).click();
  await openSetup(page);
  await page.getByRole('button', { name: 'Manual entry', exact: true }).click();
  await openSetup(page);
  await page.getByLabel('Date', { exact: true }).fill(fixture.eventDate);
  await page.getByRole('button', { name: /Moneyline/i }).first().click();
}

async function chooseGame(page: Page, away: string, home: string) {
  await page.getByLabel('Away Team').fill(away);
  await page.getByRole('button', { name: new RegExp(`${away}\\s+team`, 'i') }).first().click();
  await page.getByLabel('Home Team').fill(home);
  await page.getByRole('button', { name: new RegExp(`${home}\\s+team`, 'i') }).first().click();
}

/** Fill the one leg the form is currently editing. */
async function fillLeg(page: Page, team: string, odds: string) {
  await page.getByRole('group', { name: 'Team to Win' }).getByRole('button', { name: team, exact: true }).click();
  await openTicket(page);
  await page.getByLabel('Odds', { exact: true }).fill(odds);
  await page.getByRole('button', { name: '7', exact: true }).click();
  await chooseTrackOnly(page);
}

const submit = (page: Page) => page.locator('[data-testid="smart-form-submit-button"]:visible').click();

for (const viewport of [
  { name: 'desktop', width: 1440, height: 1000 },
  { name: 'mobile', width: 390, height: 844 },
] as const) {
  test(`a capper builds a parlay and sends it once (${viewport.name})`, async ({ page }) => {
    const { submitted, denied } = await installOfflineFixture(page);
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await openMoneyline(page);
    const phone = viewport.name === 'mobile';
    // With a leg in the slip, the phone's main button adds the next one.
    const addLeg = (leg: number) => (phone && leg > 1
      ? page.getByRole('button', { name: `Add leg ${leg}`, exact: true })
      : page.getByTestId('add-leg-button')).click();
    const legs = page.getByTestId('slip-leg');
    const terms = page.getByTestId('parlay-terms');

    await chooseGame(page, 'Fixture Ants', 'Fixture Bees');
    await fillLeg(page, 'Fixture Ants', '-110');
    await addLeg(1);
    await expect(legs).toHaveCount(1);

    // One leg is not a parlay, and sending it as the single in the form would surprise the capper.
    await expect(page.getByTestId('parlay-problem')).toContainText('Add another leg');
    await submit(page);
    expect(submitted).toEqual([]);
    await expect(page.getByLabel('Close slip')).toHaveCount(0);

    // A refused leg names its field, blames no row, and keeps the legs already there.
    await chooseGame(page, 'Fixture Cats', 'Fixture Dogs');
    await fillLeg(page, 'Fixture Dogs', '');
    await addLeg(2);
    await expect(page.getByTestId('slip-refusal')).toContainText('Odds');
    await expect(page.getByTestId('slip-leg-refusal')).toHaveCount(0);
    await expect(legs).toHaveCount(1);
    // On a phone the slip opened over the form to show that.
    await page.keyboard.press('Escape');

    await page.getByLabel('Odds', { exact: true }).fill('+150');
    await addLeg(2);
    await expect(legs).toHaveCount(2);
    await expect(terms).toContainText('+377');
    await expect(page.getByTestId('parlay-problem')).toHaveCount(0);

    if (phone) await page.getByRole('button', { name: 'Review parlay', exact: true }).click();
    await legs.nth(1).getByRole('button', { name: 'Move leg 2 up' }).click();
    await expect(legs.nth(0)).toContainText('Fixture Dogs');
    if (process.env.SLIP_SCREENSHOTS) {
      await page.screenshot({ path: `${process.env.SLIP_SCREENSHOTS}/slip-${viewport.name}.png`, fullPage: true });
    }

    await submit(page);
    await expect(page.getByTestId('parlay-receipt')).toContainText('+377');
    expect(submitted).toHaveLength(1);
    const [parlay] = submitted;
    expect([parlay!.market, parlay!.stakeUnits, parlay!.odds]).toEqual(['parlay', 1, undefined]);
    expect(parlay!.metadata).toMatchObject({ ticketType: 'parlay', distributionMode: 'track-only' });
    expect(parlay!.legs?.map((leg) => [leg.eventName, leg.odds])).toEqual([
      ['Fixture Cats @ Fixture Dogs', 150],
      ['Fixture Ants @ Fixture Bees', -110],
    ]);

    await page.getByRole('button', { name: 'Submit Another Pick' }).click();
    await expect(legs).toHaveCount(0);
    expect(denied, 'No nonlocal request should be attempted').toEqual([]);
  });
}

test('two legs on one game need the sportsbook price', async ({ page }) => {
  const { submitted, denied } = await installOfflineFixture(page);
  await openMoneyline(page);
  await chooseGame(page, 'Fixture Ants', 'Fixture Bees');
  await fillLeg(page, 'Fixture Ants', '-110');
  await page.getByTestId('add-leg-button').click();
  await fillLeg(page, 'Fixture Ants', '-125');
  await page.getByTestId('add-leg-button').click();
  await expect(page.getByTestId('parlay-problem')).toContainText('same game');
  await submit(page);
  expect(submitted).toEqual([]);

  await page.getByTestId('parlay-terms').getByRole('textbox').fill('+250');
  await submit(page);
  await expect(page.getByTestId('parlay-receipt')).toContainText('+250');
  expect(submitted.map((sent) => sent.odds)).toEqual([250]);
  expect(denied).toEqual([]);
});

test('a game entered by hand cannot be a leg', async ({ page }) => {
  await installOfflineFixture(page);
  await openMoneyline(page);
  await page.getByLabel('Away Team').fill('Unlisted One');
  await page.getByLabel('Home Team').fill('Unlisted Two');
  await page.getByRole('button', { name: /Enter both manually/i }).click();
  await fillLeg(page, 'Unlisted One', '-110');
  await page.getByTestId('add-leg-button').click();
  await expect(page.getByTestId('slip-refusal')).toContainText('settled by hand');
  await expect(page.getByTestId('slip-leg')).toHaveCount(0);
});
