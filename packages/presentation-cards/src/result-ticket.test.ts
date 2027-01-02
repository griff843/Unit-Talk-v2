import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { validatedArt } from './asset.js';
import { DECEMBER_16, LAYOUT_SAMPLES, buildSample } from './official-pick-samples.js';
import { prepareRecapPhoto } from './recap-cards.js';
import { resultTicketCard, type ResultTicket, type TicketLeg, type TicketResult } from './result-ticket.js';
import type { Card } from './types.js';

const context = { rightsPolicy: 'owner-accepted' as const };
const samples = [...DECEMBER_16, ...LAYOUT_SAMPLES];
const view = async (id: string) => (await buildSample(samples.find((s) => s.id === id)!)).view;
const unitsFor = (result: TicketResult): number => (result === 'win' ? 1234.56 : result === 'loss' ? -1000 : 0);
function checkBoxes(card: Card, id: string): void {
  for (const [i, a] of card.boxes.entries()) {
    assert.ok(a.x >= 60 && a.y >= 60 && a.x + a.width <= 842 && a.y + a.height <= card.height - 60, `${id} out ${JSON.stringify(a)}`);
    for (const b of card.boxes.slice(i + 1))
      assert.ok(
        a.x + a.width <= b.x + 0.1 || b.x + b.width <= a.x + 0.1 || a.y + a.height <= b.y + 0.1 || b.y + b.height <= a.y + 0.1,
        `${id} overlap ${JSON.stringify([a, b])}`,
      );
  }
}

test('every kind of bet fits on a ticket for every result, with nothing overlapping', async () => {
  for (const sample of samples)
    for (const result of ['win', 'loss', 'push', 'void'] as const) {
      const card = resultTicketCard(
        { pick: { view: (await buildSample(sample)).view }, result, units: unitsFor(result), date: 'Wed, Dec 16' },
        context,
      );
      assert.ok(card, `${sample.id} ${result}`);
      checkBoxes(card, `${sample.id} ${result}`);
      const stamp = { win: 'WON', loss: 'LOST', push: 'PUSH', void: 'VOID' }[result];
      assert.ok(card.svg.includes(`>${stamp}</text>`) && card.altText.startsWith(`${stamp}: `), sample.id);
    }
});

test('a player prop shows the player, and the team logo when there is no photo', async () => {
  const bytes = await readFile(new URL('../assets/fixtures/nba-1628369.png', import.meta.url));
  const art = await validatedArt('player:x', 'https://cdn.nba.com/headshots/nba/latest/1040x760/1628369.png', bytes, 'owner-accepted');
  const photo = await prepareRecapPhoto(art!, 'player:x', context);
  assert.ok(photo);
  const prop = await view('prop-photo');
  const draw = (pick: ResultTicket['pick']): Card =>
    resultTicketCard({ pick, result: 'win', units: 1.74, date: 'Wed, Dec 16' }, context)!;
  const shown = draw({ view: prop, photo });
  assert.ok(shown.svg.includes(photo.full));
  assert.ok(!shown.boxes.some((box) => box.id === 'logo'));
  const plain = draw({ view: prop });
  assert.ok(!plain.svg.includes(photo.full));
  assert.ok(plain.boxes.some((box) => box.id === 'logo'));
});

const leg = (outcome?: TicketResult): TicketLeg => ({
  selection: 'Shai Gilgeous-Alexander Over 48.5 Points + Rebounds + Assists',
  eventName: 'Minnesota Timberwolves @ Oklahoma City Thunder',
  odds: -110,
  ...(outcome ? { outcome } : {}),
});
const parlay = (legs: TicketLeg[]): Card | null =>
  resultTicketCard(
    { pick: { parlay: { legs, odds: 595, stakeUnits: 1, capper: 'griff843' } }, result: 'loss', units: -1, date: 'Thu, Dec 31' },
    context,
  );
test('a parlay lists 2 to 12 legs with how each ended, or numbers them when that is not known', () => {
  for (const count of [2, 12]) {
    const card = parlay(Array.from({ length: count }, (_, i) => leg(i ? 'win' : 'loss')));
    assert.ok(card);
    checkBoxes(card, `parlay ${count}`);
    assert.match(card.altText, new RegExp(`^LOST: ${count}-leg parlay`, 'u'));
  }
  const unknown = parlay([leg(), leg()]);
  assert.ok(unknown);
  checkBoxes(unknown, 'parlay without outcomes');
  assert.equal(parlay([leg()]), null);
  assert.equal(parlay(Array.from({ length: 13 }, () => leg())), null);
});

test('units that disagree with the stamp give no ticket, and a correction says what was posted first', async () => {
  const pick = { view: await view('mavericks-ml') };
  const draw = (result: TicketResult, units: number, correction?: ResultTicket['correction']) =>
    resultTicketCard({ pick, result, units, date: 'Wed, Dec 16', ...(correction ? { correction } : {}) }, context);
  for (const [result, units] of [['win', -1], ['win', 0], ['loss', 1], ['push', 1], ['void', -1], ['win', NaN]] as const)
    assert.equal(draw(result, units), null, `${result} ${units}`);
  const corrected = draw('win', 2.11, { was: 'loss' });
  assert.ok(corrected);
  checkBoxes(corrected, 'corrected');
  assert.ok(corrected.svg.includes('CORRECTION, FIRST POSTED AS LOST'));
  assert.match(corrected.altText, /Correction, first posted as lost\./u);
  // The first result is not known, or only the units changed.
  for (const was of [null, 'win'] as const) {
    const plain = draw('win', 2.11, { was });
    assert.ok(plain);
    assert.ok(plain.svg.includes('>CORRECTION</text>'), String(was));
    assert.match(plain.altText, /Correction\.$/u);
  }
});
