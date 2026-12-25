import assert from 'node:assert/strict';
import test from 'node:test';
import type { EventOfferBrowseResult } from '../lib/api-client.ts';
import type { BetFormValues } from '../lib/form-schema.ts';
import { buildSubmissionPayload } from '../lib/form-utils.ts';
import { buildOfferQuote, describeOfferAge, editedQuoteFields, recheckOffer } from '../lib/offer-quote.ts';

const NOW = Date.parse('2026-12-25T01:00:00.000Z');

function offer(overrides: Partial<EventOfferBrowseResult> = {}): EventOfferBrowseResult {
  return {
    sportsbookId: 'fanduel',
    sportsbookName: 'FanDuel',
    marketTypeId: 'spread',
    marketDisplayName: 'Spread',
    participantId: 'team-away',
    participantName: 'Away',
    line: 2.5,
    overOdds: -108,
    underOdds: null,
    snapshotAt: '2026-12-25T00:55:00.000Z',
    providerKey: 'sgo',
    providerMarketKey: 'points-all-game-sp',
    providerParticipantId: null,
    ...overrides,
  };
}

const ticket = {
  capper: 'griff843',
  sport: 'NBA',
  gameDate: '2026-12-25',
  marketType: 'spread',
  eventName: 'Away @ Home',
  team: 'Away',
  sportsbook: 'fanduel',
  units: 1,
  capperConviction: 8,
  trackOnly: true,
  line: 2.5,
  odds: -108,
} as BetFormValues;

function savedMetadata(values: BetFormValues) {
  return buildSubmissionPayload(values, {
    submissionMode: 'live-offer',
    selectedOffer: buildOfferQuote(offer(), 'side'),
  }).metadata as Record<string, unknown>;
}

test('an untouched live price is saved with the exact line and odds the source quoted', () => {
  const metadata = savedMetadata(ticket);
  assert.deepEqual(metadata['selectedOffer'], {
    providerKey: 'sgo',
    providerMarketKey: 'points-all-game-sp',
    providerParticipantId: null,
    snapshotAt: '2026-12-25T00:55:00.000Z',
    sportsbookId: 'fanduel',
    marketTypeId: 'spread',
    participantId: 'team-away',
    side: 'side',
    line: 2.5,
    odds: -108,
  });
  assert.equal(metadata['manualEntry'], false);
  assert.deepEqual(metadata['manualOverrideFields'], []);
});

test('editing a live price records which fields the capper changed and keeps the original quote', () => {
  const metadata = savedMetadata({ ...ticket, line: 3, odds: -115 });
  assert.equal(metadata['manualEntry'], true);
  assert.deepEqual(metadata['manualOverrideFields'], ['line', 'odds']);
  assert.equal((metadata['selectedOffer'] as { odds: number }).odds, -108);
  assert.equal((metadata['selectedOffer'] as { line: number }).line, 2.5);
});

test('the under side is quoted at the under price, and a moneyline has no line to edit', () => {
  const total = offer({ marketTypeId: 'total', participantId: null, line: 220.5, overOdds: -110, underOdds: -105 });
  assert.equal(buildOfferQuote(total, 'under').odds, -105);
  assert.deepEqual(editedQuoteFields({ line: null, odds: 125 }, { line: undefined, odds: 125 }), []);
});

test('a re-check tells an unchanged price from a moved price, a moved line and a missing one', () => {
  const before = offer();
  const newer = { snapshotAt: '2026-12-25T00:59:00.000Z' };
  assert.equal(recheckOffer(before, 'side', [offer(newer)]).kind, 'unchanged');
  assert.deepEqual(recheckOffer(before, 'side', [offer({ ...newer, overOdds: -115 })]), {
    kind: 'moved',
    offer: offer({ ...newer, overOdds: -115 }),
  });
  assert.equal(recheckOffer(before, 'side', [offer({ ...newer, line: 3 })]).kind, 'moved');
  assert.equal(recheckOffer(before, 'side', []).kind, 'gone');
});

test('a re-check never matches another book, team, market or an unpriced side', () => {
  const before = offer();
  for (const other of [
    offer({ sportsbookId: 'draftkings' }),
    offer({ participantId: 'team-home' }),
    offer({ providerMarketKey: 'points-all-1h-sp' }),
    offer({ providerKey: 'odds-api' }),
    offer({ overOdds: null }),
  ]) {
    assert.equal(recheckOffer(before, 'side', [other]).kind, 'gone');
  }
});

test('each price shows its age, and is stale past 30 minutes or when its time is unreadable', () => {
  const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
  assert.deepEqual(describeOfferAge(at(0), NOW), { stale: false, label: 'just now' });
  assert.deepEqual(describeOfferAge(at(30), NOW), { stale: false, label: '30m ago' });
  assert.deepEqual(describeOfferAge(at(31), NOW), { stale: true, label: 'Stale · 31m ago' });
  assert.deepEqual(describeOfferAge(at(180), NOW), { stale: true, label: 'Stale · 3h ago' });
  assert.equal(describeOfferAge('nope', NOW).stale, true);
});
