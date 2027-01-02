import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import sharp from 'sharp';
import { loadLeagueLogos, validatedArt } from './asset.js';
import { officialPickCard } from './official-pick.js';
import { DECEMBER_16, LAYOUT_SAMPLES, buildSample, queuedSample } from './official-pick-samples.js';
import { movingTriangles } from './moving.js';
import { NoCard, readPickFacts } from './pick-facts.js';
import {
  byBestUnits,
  recapCapperCard,
  recapClimbCard,
  recapPosterCard,
  recapSummaryCard,
  prepareRecapPhoto,
  recapTotals,
  type RecapCardResult,
  type RecapCardRow,
  type RecapPhoto,
} from './recap-cards.js';
import type { Card } from './types.js';

const results: RecapCardResult[] = [
  { result: 'loss', units: -3, stakeUnits: 3 },
  { result: 'loss', units: -3, stakeUnits: 3 },
  { result: 'win', units: 2.1052631578947367, stakeUnits: 2 },
  { result: 'loss', units: -5, stakeUnits: 5 },
  { result: 'loss', units: -4, stakeUnits: 4 },
];

test('recap totals add unrounded numbers and round once', () => {
  const totals = recapTotals(results);
  assert.equal(totals.record, '1-4');
  // −12.894736842105263u over 17u risked, unrounded: −75.85%, not −75.88% from a rounded net.
  const net = results.reduce((sum, r) => sum + r.units, 0);
  assert.equal(totals.roiPercent, (net / 17) * 100);
  assert.equal(totals.roiPercent.toFixed(2), "-75.85");
  assert.equal(recapTotals([...results, { result: 'push', units: 0, stakeUnits: 1 }]).record, '1-4-1');
});

test('cappers are ordered by unrounded units, then by name', () => {
  const ordered = byBestUnits([
    { name: 'b', results: [{ result: 'win', units: 1.004, stakeUnits: 1 }] },
    { name: 'a', results: [{ result: 'win', units: 1.004, stakeUnits: 1 }] },
    { name: 'c', results: [{ result: 'win', units: 1.006, stakeUnits: 1 }] },
  ]);
  assert.deepEqual(ordered.map((c) => c.name), ['c', 'a', 'b']);
});

test('a summary takes 1 to 12 cappers, and a capper card at most 10 rows', () => {
  const head = { period: 'weekly' as const, date: 'Dec 7-13' };
  const capper = { name: 'x', results };
  assert.equal(recapSummaryCard([], head, { rightsPolicy: 'owner-accepted' }), null);
  assert.equal(recapSummaryCard(Array(13).fill(capper), head, { rightsPolicy: 'owner-accepted' }), null);
  const row = { view: readPickFacts({ payload: queuedSample(DECEMBER_16[0]!) }), ...results[0]! };
  assert.equal(
    recapCapperCard('x', Array(11).fill(row), { period: 'daily', date: 'Wed, Dec 16' }, { rightsPolicy: 'owner-accepted' }),
    null,
  );
});

test('the pick card rules refuse a parlay and accept the December 16 samples', () => {
  for (const sample of DECEMBER_16) assert.ok(readPickFacts({ payload: queuedSample(sample) }));
  const parlay = queuedSample(DECEMBER_16[0]!) as { metadata: Record<string, unknown> };
  assert.throws(
    () => readPickFacts({ payload: { ...parlay, metadata: { ...parlay.metadata, ticketType: 'parlay' } } }),
    (error: unknown) => error instanceof NoCard,
  );
});

/** As for pick cards: every text box inside the card, and no two boxes overlapping. */
function checkBoxes(card: Card, id: string): void {
  for (const [i, a] of card.boxes.entries()) {
    assert.ok(
      a.x >= 49 && a.y >= 20 && a.x + a.width <= 1200 && a.y + a.height <= card.height - 15,
      `${id} out of bounds ${JSON.stringify(a)}`,
    );
    for (const b of card.boxes.slice(i + 1))
      assert.ok(
        a.x + a.width <= b.x + 0.1 ||
          b.x + b.width <= a.x + 0.1 ||
          a.y + a.height <= b.y + 0.1 ||
          b.y + b.height <= a.y + 0.1,
        `${id} overlap ${JSON.stringify([a, b])}`,
      );
  }
}
const daily = { period: 'daily' as const, date: 'Wed, Dec 16' };
const row = async (sampleId: string, result: RecapCardResult): Promise<RecapCardRow> => {
  const sample = [...DECEMBER_16, ...LAYOUT_SAMPLES].find((s) => s.id === sampleId)!;
  return { view: (await buildSample(sample)).view, ...result };
};

test('a capper card with exactly 10 rows draws in full, with nothing overlapping', async () => {
  const rows = await Promise.all(
    Array.from({ length: 10 }, (_, i) => row(DECEMBER_16[i % DECEMBER_16.length]!.id, results[i % results.length]!)),
  );
  const card = recapCapperCard('griff843', rows, daily, { rightsPolicy: 'owner-accepted' });
  assert.ok(card, 'ten rows draw');
  assert.equal(card.height, 200 + 10 * 86 + 30);
  for (let i = 0; i < 10; i++)
    for (const part of ['bet', 'meta', 'result', 'units'])
      assert.ok(card.boxes.some((b) => b.id === `${part}${i}`), `row ${i} has its ${part}`);
  checkBoxes(card, 'ten rows');
});

test('the longest prop draws on a capper card in full, with nothing overlapping', async () => {
  // Shai Gilgeous-Alexander, Points + Rebounds + Assists: the longest name and stat of the samples.
  const longest = await row('prop-framed-long', { result: 'win', units: 2.17, stakeUnits: 2.5 });
  assert.equal(longest.view.name, 'Shai Gilgeous-Alexander');
  const props = await Promise.all(
    ['prop-photo', 'prop-accents', 'prop-short-accent'].map((id) => row(id, { result: 'loss', units: -1.5, stakeUnits: 1.5 })),
  );
  for (const [id, rows] of [
    ['one long prop', [longest]],
    ['ten long props', Array(10).fill(longest)],
    ['long and accented props', [longest, ...props]],
  ] as const) {
    const card = recapCapperCard('Sample Capper A', rows, daily, { rightsPolicy: 'owner-accepted' });
    assert.ok(card, `${id}: drawn with no text cut short`);
    assert.ok(card.boxes.some((b) => b.id === 'name0' || b.id === 'name'), `${id}: the player's name is on the card`);
    checkBoxes(card, id);
  }
});

const NBA_PHOTO = 'https://cdn.nba.com/headshots/nba/latest/1040x760/1628369.png';
async function fixturePhoto(): Promise<RecapPhoto> {
  const bytes = await readFile(new URL('../assets/fixtures/nba-1628369.png', import.meta.url));
  const art = await validatedArt('player:x', NBA_PHOTO, bytes, 'owner-accepted');
  const photo = await prepareRecapPhoto(art!, 'player:x', { rightsPolicy: 'owner-accepted' });
  assert.ok(photo);
  assert.equal(await prepareRecapPhoto(art!, 'player:y', { rightsPolicy: 'owner-accepted' }), null, 'another player');
  return photo;
}

test('a player photo is on its own row, a team bet keeps its logo, and nothing overlaps', async () => {
  const photo = await fixturePhoto();
  const prop = { ...(await row('prop-photo', { result: 'win', units: 3.81, stakeUnits: 4 })), photo };
  const team = await row('mavericks-ml', { result: 'loss', units: -1, stakeUnits: 1 });
  const card = recapCapperCard('griff843', [prop, team], daily, { rightsPolicy: 'owner-accepted' }, [prop, team], undefined, prop);
  assert.ok(card);
  checkBoxes(card, 'photo row');
  assert.ok(card.boxes.some((b) => b.id === 'photo0'));
  assert.ok(card.boxes.some((b) => b.id === 'logo1'));
  assert.equal(card.svg.split(photo.head).length - 1, 1);
  assert.equal(card.svg.split(photo.full).length - 1, 1, 'the best play is behind the figures');
});

const WEEK_START = Date.parse('2026-12-28T16:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const week = {
  startsAt: WEEK_START,
  endsAt: WEEK_START + 7 * DAY,
  days: ['MON 28', 'TUE 29', 'WED 30', 'THU 31', 'FRI 1', 'SAT 2', 'SUN 3'],
};
/** `count` cappers with `picks` results each, spread over the week. */
const crowd = (count: number, picks: number) =>
  Array.from({ length: count }, (_, c) => ({
    name: `Long Capper Name ${c + 1}`,
    results: Array.from({ length: picks }, (_, i) => {
      const won = (i * 7 + c * 3) % 5 < 2 + (c % 3) / 2;
      return {
        result: won ? ('win' as const) : ('loss' as const),
        units: won ? 2.7272727 : -3,
        stakeUnits: 3,
        settledAt: WEEK_START + ((i + 0.5) / picks) * 7 * DAY,
      };
    }),
  }));
const notes = { voids: 3, corrected: 1 };
const noNotes = { voids: 0, corrected: 0 };
const weekly = { period: 'weekly' as const, date: 'Dec 28-Jan 3' };
const monthly = { period: 'monthly' as const, date: 'Dec 2026' };
const accepted = { rightsPolicy: 'owner-accepted' as const };

test('the weekly climb and the monthly poster hold 1 to 12 cappers with 50 picks each, and nothing overlaps', () => {
  for (const count of [1, 2, 5, 6, 7, 11, 12]) {
    const cappers = crowd(count, 50);
    const totals = recapTotals(cappers.flatMap((capper) => capper.results));
    for (const [name, card] of [
      ['climb', recapClimbCard(cappers, weekly, accepted, week, undefined, notes)],
      ['poster', recapPosterCard(cappers, monthly, accepted, [], notes)],
    ] as const) {
      assert.ok(card, `${name} ${count}`);
      checkBoxes(card, `${name} ${count}`);
      assert.ok(card.altText.includes(`: ${totals.record}`), `${name} ${count}`);
      assert.match(card.altText, /3 picks void, not counted\. 1 result corrected\./u);
      if (name === 'poster') {
        assert.ok(!card.svg.includes('cappers<'), 'no capper count');
        // Every units figure has its triangle: the total, and with several cappers each row.
        const nets = [totals, ...(count > 1 ? cappers.map((capper) => recapTotals(capper.results)) : [])];
        const pointing = (way: string): number => card.svg.split(`class="${way}"`).length - 1;
        assert.equal(pointing('up'), nets.filter((net) => net.netUnits > 0).length, `poster ${count}`);
        assert.equal(pointing('down'), nets.filter((net) => net.netUnits < 0).length, `poster ${count}`);
      }
      if (count > 1)
        for (const capper of cappers)
          assert.ok(card.svg.includes(`>${capper.name}<`), `${name} ${count} ${capper.name}`);
    }
  }
  for (const count of [0, 13]) {
    assert.equal(recapClimbCard(crowd(count, 3), weekly, accepted, week, undefined, noNotes), null);
    assert.equal(recapPosterCard(crowd(count, 3), monthly, accepted, [], noNotes), null);
  }
});

test('one capper has their best plays named, with photo or logo, and no note without voids or corrections', async () => {
  const photo = await fixturePhoto();
  const prop = { ...(await row('prop-photo', { result: 'win', units: 3.81, stakeUnits: 4 })), photo };
  const team = await row('mavericks-ml', { result: 'win', units: 2, stakeUnits: 1 });
  const marked = (picks: number, at: number) =>
    crowd(1, picks).map((capper) => ({ ...capper, results: capper.results.map((result, i) => ({ ...result, best: i === at })) }));
  const climb = recapClimbCard(marked(12, 5), weekly, accepted, week, prop, noNotes);
  const poster = recapPosterCard(crowd(1, 12), monthly, accepted, [prop, team, prop], noNotes);
  assert.ok(climb && poster);
  for (const [name, card] of [['climb', climb], ['poster', poster]] as const) {
    checkBoxes(card, name);
    assert.ok(card.svg.includes(photo.head), name);
    assert.doesNotMatch(card.altText, /void|corrected/u, name);
    assert.match(card.altText, /Best play/u, name);
  }
  assert.ok(poster.svg.includes(team.view.team!.logo!));
  // On the weekly graph the label finds free room at any point, in a quiet and a busy week.
  for (const picks of [1, 2, 9, 30, 60])
    for (const at of new Set([0, Math.floor(picks / 2), picks - 1])) {
      const card = recapClimbCard(marked(picks, at), weekly, accepted, week, prop, notes);
      assert.ok(card, `${picks} ${at}`);
      checkBoxes({ ...card, boxes: card.boxes.filter((box) => !box.id.startsWith('tick')) }, `${picks} ${at}`);
      assert.ok(card.boxes.some((box) => box.id === 'best'), `${picks} ${at}`);
    }
});

test('the poster shows the best play beside the record, and the record stays clear of it', async () => {
  const photo = await fixturePhoto();
  const prop = { ...(await row('prop-photo', { result: 'win', units: 3.81, stakeUnits: 4 })), photo };
  const team = await row('mavericks-ml', { result: 'win', units: 2, stakeUnits: 1 });
  const draw = (count: number, plays: Parameters<typeof recapPosterCard>[3]) => {
    const card = recapPosterCard(crowd(count, 50), monthly, accepted, plays, notes);
    assert.ok(card, `${count}`);
    checkBoxes(card, `${count}`);
    const record = card.boxes.find((box) => box.id === 'record')!;
    assert.ok(record.x + record.width <= 500, 'the record ends before the player');
    return card;
  };
  for (const count of [1, 5, 12]) {
    const player = draw(count, [prop]);
    assert.equal(player.svg.split(photo.full).length - 1, 1, 'the player, once');
    assert.match(player.altText, /Best play/u);
    assert.ok(!draw(count, [{ ...prop, photo: { ...photo, framed: true } }]).svg.includes(photo.full), 'a boxed photo cannot melt into the gold');
    assert.ok(draw(count, [team]).svg.includes(team.view.team!.logo!));
    assert.doesNotMatch(draw(count, []).svg, /BEST PLAY/u, 'a month without a win has our own mark');
  }
  // With several cappers a line says who the player is.
  assert.match(draw(5, [prop]).svg, /BEST PLAY: /u);
});

test('the poster moves its triangles in an animated WebP that starts with the still picture', async () => {
  const poster = recapPosterCard(crowd(12, 50), monthly, accepted, [], notes)!;
  const moving = await movingTriangles(Buffer.from(poster.svg));
  assert.ok(moving);
  assert.ok(moving.length < 800 * 1024, `${moving.length} bytes`);
  const { pages, width, pageHeight, loop, delay } = await sharp(moving, { animated: true }).metadata();
  assert.deepEqual([pages, width, pageHeight, loop], [23, poster.width, poster.height, 0]);
  assert.deepEqual([...new Set(delay)], [80, 40], 'the strip of the total and the strip of the rows take turns');
  const frame = async (page: number): Promise<Buffer> => sharp(moving, { page }).removeAlpha().raw().toBuffer();
  const [first, third] = [await frame(0), await frame(6)];
  let changed = 0;
  for (let i = 0; i < first.length; i += 3) if (Math.abs(first[i]! - third[i]!) > 40) changed += 1;
  assert.ok(changed > 300 && changed < 30_000, `only the triangles move: ${changed} pixels`);
  assert.equal(await movingTriangles(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>')), null);
});

test('the background is the player, else the team logo, else the plain mark', async () => {
  const photo = await fixturePhoto();
  const best = await row('prop-photo', { result: 'win', units: 2, stakeUnits: 2 });
  const cappers = [{ name: 'griff843', results }];
  const draw = (backdrop?: Parameters<typeof recapSummaryCard>[3]) => {
    const card = recapSummaryCard(cappers, daily, { rightsPolicy: 'owner-accepted' }, backdrop);
    assert.ok(card);
    checkBoxes(card, 'summary');
    return card.svg;
  };
  assert.ok(draw({ ...best, photo }).includes(photo.full));
  for (const without of [best, { ...best, photo: { ...photo, framed: true } }]) {
    const svg = draw(without);
    assert.ok(svg.includes(best.view.team!.logo!));
    assert.ok(!svg.includes(photo.full));
  }
  const plain = draw();
  assert.ok(!plain.includes('<image'));
});

test('a single pick fills the card in the pick card look, for every bet and result', async () => {
  const photo = await fixturePhoto();
  let drawn = 0;
  for (const sample of [...DECEMBER_16, ...LAYOUT_SAMPLES]) {
    const { view } = await buildSample(sample);
    if (!view.away || !view.home) continue;
    // As before, a team bet whose team isn't known by id gives no card.
    if (!view.team && view.market !== 'player-prop' && view.market !== 'game-total') continue;
    for (const result of [
      { result: 'win', units: 12.35, stakeUnits: 10 },
      { result: 'loss', units: -12.35, stakeUnits: 12.35 },
      { result: 'push', units: 0, stakeUnits: 1 },
    ] as const)
      for (const shown of view.market === 'player-prop' && view.team ? [undefined, photo, { ...photo, framed: true }] : [undefined]) {
        const only = { view, ...result, ...(shown ? { photo: shown } : {}) };
        const card = recapCapperCard('Sample Capper A', [only], daily, { rightsPolicy: 'owner-accepted' });
        const id = `${sample.id} ${result.result} ${shown ? `photo ${shown.framed}` : ''}`;
        assert.ok(card, `${id}: drawn with no text cut short`);
        checkBoxes(card, id);
        for (const part of ['meta', 'result', 'units', 'matchup-label', 'capper'])
          assert.ok(card.boxes.some((b) => b.id === part), `${id}: ${part}`);
        assert.match(card.altText, new RegExp(`^DAILY RECAP, Wed, Dec 16\\. Sample Capper A: `, 'u'));
        drawn += 1;
      }
  }
  assert.ok(drawn > 60, String(drawn));
});

test('a single win has its player large behind it, and a single loss only small', async () => {
  const photo = await fixturePhoto();
  const draw = async (result: RecapCardResult) => {
    const only = { ...(await row('prop-photo', result)), photo };
    return recapCapperCard('griff843', [only], daily, { rightsPolicy: 'owner-accepted' })!.boxes.find((b) => b.id === 'photo')!;
  };
  assert.equal((await draw({ result: 'win', units: 1, stakeUnits: 1 })).width, 600);
  assert.equal((await draw({ result: 'loss', units: -1, stakeUnits: 1 })).width, 280);
});

test('a single pick is the pick card: the same pick, photo and matchup in the same places', async () => {
  const photo = await fixturePhoto();
  const context = { rightsPolicy: 'owner-accepted', leagueLogos: await loadLeagueLogos('owner-accepted') } as const;
  for (const id of ['prop-photo', 'prop-framed-long', 'mavericks-ml']) {
    const only = { ...(await row(id, { result: 'win', units: 1, stakeUnits: 1 })), photo };
    const recap = recapCapperCard('griff843', [only], daily, context)!;
    const pick = officialPickCard({ ...only.view, capper: 'griff843' }, context, { dataUri: photo.full, framed: false })!;
    const own = ['eyebrow', 'market', 'date', 'meta', 'odds-label', 'odds', 'stake-label', 'stake', 'result-label', 'result', 'units-label', 'units'];
    const shared = (card: Card) => card.boxes.filter((b) => !own.includes(b.id));
    assert.ok(shared(pick).some((b) => b.id === 'league'), id);
    assert.deepEqual(shared(recap), shared(pick), id);
  }
});

test('a single bet on part of a game says so', async () => {
  const only = await row('mavericks-ml', { result: 'win', units: 1, stakeUnits: 1 });
  const card = recapCapperCard('griff843', [{ ...only, view: { ...only.view, period: '1H' } }], daily, { rightsPolicy: 'owner-accepted' });
  assert.ok(card);
  assert.ok(card.svg.includes('>1H\u00a0'));
  assert.ok(card.altText.includes('1H'));
});
