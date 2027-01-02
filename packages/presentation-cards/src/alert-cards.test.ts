import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import sharp from 'sharp';
import {
  buildSample,
  DECEMBER_16,
  LAYOUT_SAMPLES,
  loadLeagueLogos,
  pickAlertCard,
  preparePhoto,
  renderCard,
  validatedArt,
  type OfficialPickView,
  type PickAlertView,
  type PreparedPhoto,
  type TemplateContext,
} from './index.js';

const context: TemplateContext = {
  rightsPolicy: 'owner-accepted',
  leagueLogos: await loadLeagueLogos('owner-accepted'),
};
const fixture = await readFile(new URL('../assets/fixtures/nba-1628369.png', import.meta.url));
async function photoOf(bytes: Buffer): Promise<PreparedPhoto | null> {
  const art = await validatedArt('p', 'https://cdn.nba.com/headshots/p.png', bytes, 'owner-accepted');
  assert.ok(art);
  return preparePhoto(art, 'p', context);
}
const photos = {
  cutout: await photoOf(fixture),
  solid: await photoOf(
    await sharp(await sharp(fixture).trim().toBuffer()).flatten({ background: '#8C9096' }).png().toBuffer(),
  ),
};
type Body<T> = T extends unknown ? Omit<T, 'pick' | 'altText'> : never;
const warn = (now: { line: number | null; odds: number; book?: string }, over: object = {}): Body<PickAlertView> =>
  ({
    alert: 'late', books: 4, costs: 8, fair: null, needed: 53,
    ...over,
    now: { book: 'DraftKings', ...now },
  }) as Body<PickAlertView>;
const moved = (now: { line: number; odds: number }, words: object = {}): Body<PickAlertView> => ({
  alert: 'moved', now: { ...now, book: 'DraftKings' }, books: 3,
  words: { why: 'Every book we checked is at least 2.5 from our line.', out: "The line is harder to beat now. We don't know why it moved.", ...words },
});
const steam = (now: { line: number | null; odds: number }, words: object = {}): Body<PickAlertView> => ({
  alert: 'steam', now: { ...now, book: 'DraftKings' }, books: 5,
  words: { why: '4 books moved towards our side within about 20 minutes.', out: "Haven't bet it? Check the price before you bet. It may be gone.", ...words },
});
const covered = (line: number | null, odds: number, over: object = {}): Body<PickAlertView> =>
  ({ alert: 'covered', other: { line, odds, book: 'DraftKings' }, against: 107, ahead: 12, push: false, ...over }) as Body<PickAlertView>;
const both = (line: number, wins: [number, number], over: object = {}): Body<PickAlertView> =>
  ({ alert: 'both', other: { line, odds: -110, book: 'DraftKings' }, wins, chance: 17, ...over }) as Body<PickAlertView>;

const find = (id: string) => [...DECEMBER_16, ...LAYOUT_SAMPLES].find((entry) => entry.id === id)!;
const samples: [id: string, pick: string, body: Body<PickAlertView>, pick2?: Partial<OfficialPickView>][] = [
  ['late', 'prop-photo', warn({ line: 29.5, odds: -112 }, { pastResults: true })],
  ['late-limit', 'prop-framed-photo', warn({ line: 29.5, odds: -112 }, { limit: 'Over 28.5 at -115' })],
  ['late-price-only', 'prop-no-photo', warn({ line: 27.5, odds: -150 }, { breakEven: 60 })],
  ['late-one-book', 'prop-photo', warn({ line: 30.5, odds: -110 }, { books: 1, costs: null })],
  ['late-moneyline', 'warriors-ml', warn({ line: null, odds: -210 }, { breakEven: 68 })],
  ['late-big-price', 'warriors-ml', warn({ line: null, odds: 1150 }, { breakEven: 8, needed: 7 }), { odds: 1400 }],
  ['late-total', 'clippers-hornets-over', warn({ line: 215.5, odds: -110 }, { costs: null })],
  ['late-long-name', 'prop-photo-long', warn({ line: 50.5, odds: -125 })],
  ['late-long-capper', 'prop-photo', warn({ line: 29.5, odds: -112 }), { capper: 'Christopher Montgomery-Wellington' }],
  ['late-team-unknown', 'prop-team-unknown', warn({ line: 33.5, odds: -110 })],
  ['turned', 'prop-photo', warn({ line: 25.5, odds: -112 }, { alert: 'turned', books: 2, fair: 42, pastResults: true })],
  ['turned-price-only', 'mavericks-ml', warn({ line: null, odds: 145 }, { alert: 'turned', fair: 39, needed: 45 }), { odds: 120 }],
  ['turned-together', 'clippers-hornets-over', warn({ line: 207.5, odds: -110 }, { alert: 'turned', books: 6 })],
  ['turned-spread', 'warriors-ml', warn({ line: 3.5, odds: -110, book: 'Fanatics' }, { alert: 'turned', books: 5 }), { market: 'spread', line: -2.5, odds: -110 }],
  ['moved', 'prop-photo', moved({ line: 29.5, odds: 105 })],
  ['moved-inside-limit', 'prop-photo-long', moved({ line: 50.5, odds: -125 }, { out: "The line is harder to beat now, but still inside the capper's limit of Over 52.5 at -120." })],
  ['moved-total', 'clippers-hornets-over', moved({ line: 206.5, odds: -110 })],
  ['steam', 'prop-photo', steam({ line: 27.5, odds: -120 })],
  ['steam-inside-limit', 'prop-photo-long', steam({ line: 50.5, odds: -125 }, { out: "Still inside the capper's limit of Over 52.5 at -120. Check the price before you bet." })],
  ['steam-against', 'prop-photo', steam({ line: 27.5, odds: 105 }, { why: '4 books moved away from our side within about 20 minutes.', out: 'The books moved away from our side. Check the news before you bet.' })],
  ['steam-moneyline', 'warriors-ml', steam({ line: null, odds: -210 })],
  ['both', 'prop-photo', both(31.5, [28, 31])],
  ['both-under', 'prop-photo', both(23.5, [24, 27], {}), { side: 'under' }],
  ['both-one', 'prop-framed-photo', both(28.5, [28, 28])],
  ['covered', 'mavericks-ml', covered(null, 105), { odds: 120 }],
  ['covered-cents', 'mavericks-ml', covered(null, 1400, { against: 7.41, ahead: 3 }), { odds: -900 }],
  ['covered-total', 'clippers-hornets-over', covered(211.5, 112)],
  ['covered-push', 'clippers-hornets-over', covered(211, 112, { push: true }), { line: 211 }],
  ['covered-tie', 'mavericks-ml', covered(null, 105, { push: true }), { odds: 120 }],
  ['covered-spread', 'warriors-ml', covered(3.5, 115), { market: 'spread', line: -3.5, odds: 105 }],
];
for (const [id, pick, body, changes] of samples)
  test(`the ${id} alert draws in full with nothing overlapping`, async () => {
    const sample = await buildSample(find(pick));
    const view = { ...body, pick: { ...sample.view, ...changes }, altText: 'Saved title. Saved text.', starts: 'Wed, Sep 30 · 10:30 PM ET' } as PickAlertView;
    const card = pickAlertCard(view, context, sample.photo ? photos[sample.photo] : null);
    assert.ok(card);
    assert.equal(card.altText, 'Saved title. Saved text.');
    assert.ok(card.svg.includes('WED, SEP 30 · 10:30 PM ET'));
    const [by, market] = ['eyebrow', 'market'].map((id) => card.boxes.find((box) => box.id === id)!);
    const letters = `PICK BY ${view.pick.capper}`.length;
    assert.ok(market!.x - by!.x > letters * 8, `the capper's name runs into the market: ${JSON.stringify([by, market])}`);
    for (const [i, a] of card.boxes.entries()) {
      assert.ok(a.x >= 48 && a.y >= 20 && a.x + a.width <= 1160 && a.y + a.height <= 665, `outside ${JSON.stringify(a)}`);
      for (const b of card.boxes.slice(i + 1))
        assert.ok(
          a.x + a.width <= b.x + 0.1 || b.x + b.width <= a.x + 0.1 || a.y + a.height <= b.y + 0.1 || b.y + b.height <= a.y + 0.1,
          `overlap ${JSON.stringify([a, b])}`,
        );
    }
    const drawn = await renderCard('pick-alert', '1', id, () => card, { rightsPolicy: 'owner-accepted', deadlineMs: 30_000 });
    assert.ok(drawn && drawn.png.length < 800 * 1024, `${drawn?.png.length}`);
  });

test('a name too long to show in full gives no card, so the update goes out as text', async () => {
  const { view } = await buildSample(find('prop-no-photo'));
  const pick = { ...view, name: 'A'.repeat(90) };
  assert.equal(pickAlertCard({ ...warn({ line: 29.5, odds: -112 }), pick, altText: 'x' } as PickAlertView, context), null);
});

test('the bottom line says one true thing for each alert', async () => {
  const line = async (pick: string, body: Body<PickAlertView>, changes: Partial<OfficialPickView> = {}) => {
    const { view } = await buildSample(find(pick));
    const card = pickAlertCard({ ...body, pick: { ...view, ...changes }, altText: 'x' } as PickAlertView, context)!;
    const shown = [...card.svg.matchAll(/<text[^>]*>([^<]*)<\/text>/gu)].map((match) => match[1]!);
    return shown.slice(-card.boxes.filter((box) => box.id.startsWith('line-')).length).join(' ');
  };
  assert.equal(await line('prop-photo', warn({ line: 29.5, odds: -112 })), 'Haven’t bet it? Skip it. No book we checked still has the posted bet.');
  assert.equal(await line('prop-photo', warn({ line: 25.5, odds: -112 }, { alert: 'turned' })), 'The market moved away from our side. Check the news before you bet.');
  assert.equal(await line('prop-photo', both(31.5, [28, 31])), 'Got the posted bet? Adding Under 31.5 wins both if it lands 28 to 31.');
  assert.equal(await line('prop-photo', both(28.5, [28, 28])), 'Got the posted bet? Adding Under 28.5 wins both if it lands on 28.');
  assert.equal(await line('mavericks-ml', covered(null, 105), { odds: 120 }), 'Got the posted bet? $107 at +105 on the Nets per $100 ends at least $12 up.');
  assert.equal(await line('clippers-hornets-over', covered(211, 112, { push: true }), { line: 211 }), 'Got the posted bet? $107 at +112 on Under 211 per $100 ends at least $12 up, unless it pushes.');
  assert.equal(await line('mavericks-ml', covered(null, 105, { push: true }), { odds: 120 }), 'Got the posted bet? $107 at +105 on the Nets per $100 ends at least $12 up, unless it ends tied.');
});
