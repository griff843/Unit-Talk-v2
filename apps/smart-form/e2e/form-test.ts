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
