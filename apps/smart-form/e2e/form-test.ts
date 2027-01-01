import { expect, test as base, type Page } from '@playwright/test';

/**
 * The fixtures use fixed dates that are now in the past, so the form asks before sending a pick on
 * those games. This answers that question for tests about something else. late-pick.spec.ts tests
 * the question itself and does not use this.
 */
export const test = base.extend({
  page: async ({ page }, use) => {
    const question = page.getByRole('alertdialog', { name: 'This game has started' });
    await page.addLocatorHandler(question, () => question.getByRole('button', { name: /anyway$/ }).click());
    await use(page);
  },
});
export { expect };

/** Every pick needs this choice. Nothing is chosen for the capper. */
export const chooseTrackOnly = (page: Page) => page.getByRole('radio', { name: /^Track Only/ }).check();

/* On a phone the form is three screens. On a computer everything is on one, and these do nothing. */
const onPhone = (page: Page) => (page.viewportSize()?.width ?? 1280) < 1024;

/** Date, sportsbook and how to enter the game are folded away on a phone. */
export async function openSetup(page: Page) {
  const summary = page.locator('.setup-summary');
  if (!onPhone(page)) return;
  await summary.waitFor();
  if (await summary.getAttribute('aria-expanded') === 'false') await summary.click();
}

/** A tapped price opens the ticket by itself. A pick typed in by hand needs Next. */
export async function openTicket(page: Page) {
  if (!onPhone(page)) return;
  const next = page.getByRole('button', { name: 'Next', exact: true });
  const ticket = page.locator('#pick-review');
  await next.or(ticket).filter({ visible: true }).first().waitFor();
  if (await next.isVisible()) await next.click();
  await ticket.waitFor();
}

/** From the ticket back to the prices, or to the fields typed in by hand. */
export async function leaveTicket(page: Page) {
  if (!onPhone(page)) return;
  await page.getByRole('button', { name: 'Change pick', exact: true }).click();
  await page.locator('#pick-review').waitFor({ state: 'hidden' });
}
