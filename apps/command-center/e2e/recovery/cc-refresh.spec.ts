import { expect, test } from '@playwright/test';

for (const width of [1440, 390]) {
  test(`Home reveals completed panels on a warm reload without a paint callback (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto('/');
    const record = page.getByRole('region', { name: 'Operator record' });
    await expect(record).toBeVisible();

    // A background tab can finish downloading the document before the next
    // animation frame. Hold those callbacks only in the reloaded test page.
    await page.addInitScript(() => {
      const frame = window.requestAnimationFrame.bind(window);
      const pending = new Map<number, FrameRequestCallback>();
      const cancel = window.cancelAnimationFrame.bind(window);
      let ticket = 0;
      window.requestAnimationFrame = (callback) => {
        pending.set(--ticket, callback);
        return ticket;
      };
      window.cancelAnimationFrame = (id) => { pending.delete(id); };
      window.addEventListener('test:resume-frames', () => {
        window.requestAnimationFrame = frame;
        window.cancelAnimationFrame = cancel;
        pending.forEach((callback) => frame(callback));
        pending.clear();
      }, { once: true });
    });
    // A subresource can delay window.load even after the server has streamed
    // every panel. Hold it until we see the data, then resume normal painting.
    let releaseAsset!: () => void;
    const asset = new Promise<void>((resolve) => { releaseAsset = resolve; });
    await page.route('**/delayed-home-image', async (route) => {
      await asset;
      await route.fulfill({ status: 204 });
    });
    await page.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () => {
        const image = document.createElement('img');
        image.hidden = true;
        image.src = '/delayed-home-image';
        document.body.append(image);
      }, { once: true });
    });
    const extraReads: string[] = [];
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('request', (request) => {
      if (request.headers().rsc && new URL(request.url()).pathname === '/') extraReads.push(request.url());
    });

    try {
      await page.reload({ waitUntil: 'domcontentloaded' });
      // Use timer polling: the test must not wait for the frame it just delayed.
      await expect.poll(() => page.evaluate(() => {
        const visible = document.querySelector('main')?.innerText ?? '';
        return ['Worker heartbeat', 'Operator record', 'Recent lifecycle activity'].every(
          (label) => visible.includes(label),
        ) && !visible.includes('Loading');
      }), { timeout: 4_000 }).toBe(true);
      expect(await page.evaluate(() => document.readyState)).toBe('interactive');
    } finally {
      releaseAsset();
    }
    await page.waitForLoadState('load');
    // Resolve the original callbacks as a restored tab would. They must not
    // duplicate the recovered panel or replace it with a loading state.
    await page.evaluate(() => new Promise<void>((resolve) => {
      window.dispatchEvent(new Event('test:resume-frames'));
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    await expect(record).toHaveCount(1);
    await expect(record).toBeVisible();
    await expect(page.getByRole('region', { name: 'System and containment signals' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Recent lifecycle activity' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
    expect(extraReads).toEqual([]);
  });
}
