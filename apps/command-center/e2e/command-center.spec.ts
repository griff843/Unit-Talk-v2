import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const PROOF_DIR = resolve(process.cwd(), '../../docs/06_status/proof/WORK-2026121791/screenshots');
mkdirSync(PROOF_DIR, { recursive: true });

const WORKFLOWS = [
  { label: 'Overview', href: '/', slug: 'overview' },
  { label: 'Review', href: '/review', slug: 'review' },
  { label: 'Active Picks', href: '/picks', slug: 'active-picks' },
  { label: 'Settlement', href: '/settlement', slug: 'settlement' },
  { label: 'Exceptions', href: '/exceptions', slug: 'exceptions' },
  { label: 'System Health', href: '/api-health', slug: 'system-health' },
  { label: 'Delivery', href: '/operations/discord', slug: 'delivery' },
  { label: 'Delivery Outbox', href: '/operations/outbox', slug: 'outbox' },
] as const;

async function assertWorkflow(page: Page, workflow: typeof WORKFLOWS[number], viewport: 'desktop' | 'mobile') {
  await expect(page).toHaveURL(new RegExp(`${workflow.href === '/' ? '/$' : `${workflow.href}$`}`), { timeout: 25_000 });
  await expect(page.getByRole('heading', { level: 1, name: workflow.href === '/' ? 'Operations' : workflow.label, exact: true })).toBeVisible({ timeout: 25_000 });
  await expect(page.getByTestId('route-loading')).toBeHidden();
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  if (viewport === 'mobile') {
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByRole('button', { name: /Open navigation/ })).toHaveText(workflow.label);
  } else {
    const nav = page.getByRole('navigation', { name: 'Primary' });
    await expect(nav.locator('[aria-current="page"]')).toHaveText(workflow.label);
  }
  await page.screenshot({
    path: resolve(PROOF_DIR, `${viewport}-${workflow.slug}.png`),
    fullPage: true,
  });
}

test('desktop navigation connects all primary Operations pages', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  await assertWorkflow(page, WORKFLOWS[0], 'desktop');

  for (const workflow of WORKFLOWS.slice(1)) {
    await page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: workflow.label, exact: true }).click();
    await assertWorkflow(page, workflow, 'desktop');
  }
});

test('mobile drawer navigates through all primary Operations pages', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await assertWorkflow(page, WORKFLOWS[0], 'mobile');

  for (const workflow of WORKFLOWS.slice(1)) {
    await page.getByRole('button', { name: /Open navigation/ }).click();
    await page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: workflow.label, exact: true }).click();
    await assertWorkflow(page, workflow, 'mobile');
  }
});

test('workspace switch, keyboard search, theme and narrow navigation remain available', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await page.getByRole('button', { name: /Open navigation/ }).click();
  const drawer = page.getByRole('dialog', { name: 'Command Center navigation' });
  await expect(drawer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(page.getByRole('button', { name: /Open navigation/ })).toBeFocused();
  await page.getByRole('button', { name: 'Toggle color theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('link', { name: 'Intelligence', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Performance' })).toBeVisible();
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('textbox', { name: 'Search surfaces or picks' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 840 });
  await expect(page.getByRole('navigation', { name: 'Workspaces' }).locator('[aria-current="location"]')).toHaveText('Intelligence');
});
