import { expect, test, type Page } from '@playwright/test';
import { openSetup } from './form-test';

const NOW = '2026-04-02T23:37:00.000Z';
const catalog = {
  sports: [
    { id: 'NBA', name: 'NBA', marketTypes: ['player-prop', 'moneyline', 'spread', 'total'], statTypes: ['Points'], teams: [] },
    { id: 'NHL', name: 'NHL', marketTypes: ['moneyline'], statTypes: [], teams: [] },
  ],
  officialPickSports: ['NBA', 'NFL'],
  sportsbooks: [{ id: 'fanatics', name: 'Fanatics' }],
  ticketTypes: [],
  cappers: [{ id: 'griff843', displayName: 'Griff Test' }],
};

function game(sport: string, startTime: string) {
  const team = (name: string, role: string) => ({ participantId: `p-${name}`, teamId: `t-${name}`, displayName: name, role });
  return {
    eventId: 'evt-1', externalId: 'x-1', eventName: 'Kings @ Suns', eventDate: '2026-04-02', startTime,
    status: 'scheduled', sportId: sport, leagueId: sport.toLowerCase(), teams: [team('Kings', 'away'), team('Suns', 'home')],
  };
}

/** Opens one game at 7:37 PM Eastern. The same pick sent twice is answered the way the API answers it. */
async function openGame(page: Page, startTime: string, sport = 'NBA', playerTeamId: string | null = 't-Kings') {
  const sent: Array<Record<string, unknown> & { metadata: Record<string, unknown> }> = [];
  await page.clock.setFixedTime(new Date(NOW));
  await page.setViewportSize({ width: 390, height: 844 });
  const matchup = game(sport, startTime);
  const offer = (marketTypeId: string, participantId: string, participantName: string, line: number | null) => ({
    sportsbookId: 'fanatics', sportsbookName: 'Fanatics', marketTypeId, marketDisplayName: marketTypeId, participantId, participantName,
    line, overOdds: -115, underOdds: line === null ? null : -105, snapshotAt: NOW, providerKey: 'fixture', providerMarketKey: marketTypeId, providerParticipantId: participantId,
  });
  await page.route('**/api/reference-data/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    const data = path.endsWith('/catalog') ? catalog
      : path.endsWith('/availability') ? { sportId: sport, teamsAvailable: true, playersAvailable: true }
      : path.endsWith('/matchups') ? [matchup]
      : path.endsWith('/browse') ? {
        ...matchup,
        participants: [
          ...matchup.teams.map((side) => ({ ...side, canonicalId: side.participantId, participantType: 'team', teamName: side.displayName })),
          // Reference data often leaves the team's name off the player.
          { participantId: 'player-1', canonicalId: 'player-1', participantType: 'player', displayName: 'Test Guard', role: null, teamId: playerTeamId, teamName: null },
        ],
        offers: [offer('player.points', 'player-1', 'Test Guard', 22.5), offer('moneyline', 'p-Kings', 'Kings', null)],
      } : [];
    return route.fulfill({ json: { data } });
  });
  await page.route('**/api/auth/session', (route) => route.fulfill({
    json: { user: { name: 'Griff Test' }, capperId: 'griff843', expires: '2030-01-01T00:00:00.000Z' },
  }));
  await page.route('**/api/submissions', (route) => {
    sent.push(route.request().postDataJSON());
    const track = sent.at(-1)!.metadata.distributionMode === 'track-only';
    return route.fulfill({ json: { data: {
      submissionId: 's', pickId: 'pick-1', lifecycleState: 'validated', outboxEnqueued: sent.length === 1 && !track,
      deliveryPosture: track ? 'track-only' : 'delivered',
      ...(sent.length > 1 ? { duplicate: true, savedAt: NOW, savedUnits: 2 } : {}),
    } } });
  });
  await page.goto('/submit');
  await page.getByRole('button', { name: sport, exact: true }).click();
  await openSetup(page);
  await page.getByLabel('Date', { exact: true }).fill('2026-04-02');
  await page.getByRole('button', { name: /Kings @ Suns/ }).click();
  return sent;
}

async function fillProp(page: Page, mode: RegExp) {
  await page.getByRole('button', { name: /Player Prop/ }).first().click();
  await page.getByRole('button', { name: /^Over/ }).first().click();
  await page.getByRole('button', { name: '8', exact: true }).click();
  await page.getByRole('radio', { name: mode }).check();
}

const send = (page: Page) => page.locator('[data-testid="smart-form-submit-button"]:visible');
const question = (page: Page) => page.getByRole('alertdialog', { name: 'This game has started' });

test('a pick on a started game is sent only after the capper confirms', async ({ page }) => {
  const sent = await openGame(page, '2026-04-02T23:30:00.000Z');
  await fillProp(page, /^Official pick/);
  await expect(page.locator('form .started-notice')).toContainText('7 min ago');
  await expect(send(page)).toHaveText('Post Official Pick');

  // A double tap lands on the send button twice and must not answer the question.
  const button = (await send(page).boundingBox())!;
  await page.mouse.dblclick(button.x + button.width / 2, button.y + button.height / 2);
  await expect(question(page)).toContainText('post to members');
  expect(sent).toHaveLength(0);
  await question(page).getByRole('button', { name: 'Go back' }).click();
  await expect(question(page)).toHaveCount(0);
  await send(page).click();
  await page.keyboard.press('Escape');
  await expect(question(page)).toHaveCount(0);
  expect(sent).toHaveLength(0);

  await send(page).click();
  await question(page).getByRole('button', { name: 'Post anyway' }).click();
  await expect(page.getByRole('heading', { name: 'Queued for delivery' })).toBeVisible();
  await expect(page.locator('.started-notice')).toContainText('7 min ago');
  expect(sent).toHaveLength(1);
  expect(sent[0]!.metadata).toMatchObject({ distributionMode: 'delivery-eligible', team: 'Kings', teamId: 't-Kings' });
});

test('an upcoming game is sent without a question, and a game that starts while the form is open is not', async ({ page }) => {
  const sent = await openGame(page, '2026-04-02T23:40:00.000Z');
  await fillProp(page, /^Track Only/);
  await expect(page.locator('.started-notice')).toHaveCount(0);
  await page.clock.setFixedTime(new Date('2026-04-02T23:41:00.000Z'));
  await send(page).click();
  await expect(question(page)).toContainText('saved as Track Only');
  await question(page).getByRole('button', { name: 'Go back' }).click();
  expect(sent).toHaveLength(0);

  await page.clock.setFixedTime(new Date(NOW));
  await send(page).click();
  await expect(page.getByRole('heading', { name: 'Saved as Track Only' })).toBeVisible();
  expect(sent).toHaveLength(1);
});

test('the same pick sent again is shown as already in, with its first stake', async ({ page }) => {
  await openGame(page, '2026-04-03T01:00:00.000Z');
  await fillProp(page, /^Official pick/);
  await send(page).click();
  await expect(page.getByRole('heading', { name: 'Queued for delivery' })).toBeVisible();

  await page.getByRole('button', { name: 'Another on this game' }).click();
  await fillProp(page, /^Official pick/);
  await send(page).click();
  await expect(page.getByRole('heading', { name: 'Already in' })).toBeVisible();
  await expect(page.getByTestId('delivery-disposition')).toContainText('Nothing new was saved or posted');
  await expect(page.getByText(/^First saved .* at 2u\.$/)).toBeVisible();
});

test('the next pick starts with no choice made, and a sport closed to official picks can only be tracked', async ({ page }) => {
  await openGame(page, '2026-04-03T01:00:00.000Z', 'NHL');
  await page.getByRole('button', { name: 'Moneyline', exact: true }).click();
  await page.getByRole('button', { name: /^Kings/ }).click();
  await expect(page.getByRole('radio', { name: /^Official pick/ })).toBeDisabled();
  await expect(page.getByRole('radio', { name: /^Track Only/ })).toBeChecked();
  await page.getByRole('button', { name: 'Change pick' }).click();
  await page.getByRole('button', { name: 'Change game' }).click();
  await page.getByRole('button', { name: 'NBA', exact: true }).click();
  await expect(page.locator('input[value="delivery-eligible"]')).toBeEnabled();
  await expect(page.locator('input[value="track-only"]')).not.toBeChecked();
});

test('a phone goes from the games to a price to the ticket, and its back button goes one screen back', async ({ page }) => {
  const sent = await openGame(page, '2026-04-03T01:00:00.000Z');
  await page.getByRole('button', { name: /Player Prop/ }).first().click();
  await page.getByRole('searchbox', { name: 'Find a player' }).fill('nobody');
  await expect(page.getByText('No player with a price matches “nobody”.')).toBeVisible();
  await page.getByRole('searchbox', { name: 'Find a player' }).fill('guard');
  await expect(send(page)).toHaveCount(0);
  await page.getByRole('button', { name: /^Over/ }).first().click();
  await expect(page.locator('.live-card')).toContainText(/Over 22\.5/i);
  await expect(page.getByRole('button', { name: /^Over/ })).toHaveCount(0);

  await page.goBack();
  await expect(page.getByText('Choose a price')).toBeVisible();
  await expect(send(page)).toHaveText('Next');
  await page.goBack();
  await expect(page.getByRole('button', { name: /Kings @ Suns/ })).toBeVisible();

  // The same game opens on the market used last, and a second pick needs no trip through the sports.
  await page.getByRole('button', { name: /Kings @ Suns/ }).click();
  await expect(page.getByRole('button', { name: /Player Prop/ }).first()).toHaveAttribute('aria-pressed', 'true');
  await fillProp(page, /^Track Only/);
  await expect(send(page)).toHaveText('Save as Track Only');
  await send(page).click();
  await expect(page.getByRole('heading', { name: 'Saved as Track Only' })).toBeVisible();
  expect(sent).toHaveLength(1);

  // The form went from the ticket to the receipt by itself. Back still moves exactly one screen.
  await page.getByRole('button', { name: 'Another on this game' }).click();
  await expect(page.getByText('Choose a price')).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('button', { name: /Kings @ Suns/ })).toBeVisible();
});

test('a priced player listed without a team is sent without one, because the API refuses a guess', async ({ page }) => {
  const sent = await openGame(page, '2026-04-03T01:00:00.000Z', 'NBA', null);
  await fillProp(page, /^Track Only/);
  await send(page).click();
  await expect(page.getByRole('heading', { name: 'Saved as Track Only' })).toBeVisible();
  const { metadata } = sent[0]!;
  expect(metadata.team).toBeFalsy();
  expect(metadata.teamId).toBeNull();
  expect(metadata.participantResolution).toMatchObject({ team: null, player: { participantId: 'player-1', teamId: null } });
});

test('a price that moves while the phone is already on the ticket takes the capper back to the new prices', async ({ page }) => {
  await openGame(page, '2026-04-03T01:00:00.000Z');
  await page.getByRole('button', { name: /Player Prop/ }).first().click();
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route(/\/browse(\?|$)/, async (route) => {
    await held;
    await route.fulfill({ json: { data: { ...game('NBA', '2026-04-03T01:00:00.000Z'), participants: [
      { participantId: 'player-1', canonicalId: 'player-1', participantType: 'player', displayName: 'Test Guard', role: null, teamId: 't-Kings', teamName: null },
    ], offers: [{
      sportsbookId: 'fanatics', sportsbookName: 'Fanatics', marketTypeId: 'player.points', marketDisplayName: 'player.points', participantId: 'player-1', participantName: 'Test Guard',
      line: 24.5, overOdds: -120, underOdds: -100, snapshotAt: NOW, providerKey: 'fixture', providerMarketKey: 'player.points', providerParticipantId: 'player-1',
    }] } } });
  });
  await page.getByRole('button', { name: 'Re-check offers' }).click();
  await page.getByRole('button', { name: /^Over/ }).first().click();
  await expect(page.locator('.live-card')).toContainText(/Over 22\.5/i);
  answer();
  await expect(page.getByText(/That price has changed\. Tap a current price/)).toBeInViewport();
  await page.getByRole('button', { name: /^Over/ }).first().click();
  await expect(page.locator('.live-card')).toContainText(/Over 24\.5/i);
});
