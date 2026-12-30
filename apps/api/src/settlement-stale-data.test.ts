import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CanonicalPick } from '@unit-talk/contracts';
import { createInMemoryRepositoryBundle } from '@unit-talk/db';
import { gradedSettlementConfidence, recordGradedSettlement } from './settlement-service.js';

/** Settles one graded pick whose metadata is given, and returns the saved confidence. */
async function settleWith(metadata: Record<string, unknown>, id: string) {
  const repos = createInMemoryRepositoryBundle();
  const event = await repos.events.upsertByExternalId({ externalId: `stale-settle-${id}`, sportId: 'nba', eventName: 'Stale Settle', eventDate: new Date().toISOString().slice(0, 10), status: 'completed', metadata: { starts_at: new Date().toISOString() } });
  const pick: CanonicalPick = { id: `pick-stale-settle-${id}`, submissionId: `sub-stale-settle-${id}`, market: 'player_points_ou', selection: 'over', line: 1, odds: -110, confidence: 0.7, source: 'system-pick-scanner', approvalStatus: 'approved', promotionStatus: 'qualified', promotionTarget: 'best-bets', lifecycleState: 'posted', metadata, createdAt: new Date().toISOString() };
  await repos.picks.savePick(pick);
  const result = await recordGradedSettlement(pick.id, 'win', { actualValue: 2, marketKey: 'player_points_ou', eventId: event.id, gameResultId: 'gr-stale' }, { picks: repos.picks, settlements: repos.settlements, audit: repos.audit, providerOffers: repos.providerOffers, participants: repos.participants, events: repos.events, eventParticipants: repos.eventParticipants, marketUniverse: repos.marketUniverse });
  assert.equal(result.settlementRecord.result, 'win');
  return result.settlementRecord.confidence;
}

test('settlement confidence is estimated for stale-origin pick', async () => {
  assert.equal(await settleWith({ data_freshness: 'stale' }, 'stale'), 'estimated');
});

test('WORK-2026121530: a fresh pick, and a pick with no freshness marker, settle as confirmed', async () => {
  assert.equal(await settleWith({ data_freshness: 'fresh' }, 'fresh'), 'confirmed');
  assert.equal(await settleWith({}, 'absent'), 'confirmed');
});

test('WORK-2026121530: an unknown freshness value fails closed to estimated', async () => {
  assert.equal(await settleWith({ data_freshness: 'unknown' }, 'unknown'), 'estimated');
  assert.equal(await settleWith({ data_freshness: 'STALE' }, 'upper'), 'estimated');
  assert.equal(await settleWith({ data_freshness: false }, 'bool'), 'estimated');
  assert.equal(await settleWith({ data_freshness: null }, 'null'), 'estimated');
});

test('WORK-2026121530: the rule itself, for both grading writers', () => {
  for (const [metadata, expected] of [
    [{ data_freshness: 'stale' }, 'estimated'],
    [{ data_freshness: 'fresh' }, 'confirmed'],
    [{ data_freshness: '' }, 'estimated'],
    [{ data_freshness: 0 }, 'estimated'],
    [{ data_freshness: null }, 'estimated'],
    [{ data_freshness: undefined }, 'confirmed'],
    [{}, 'confirmed'],
    [null, 'confirmed'],
    [[], 'confirmed'],
  ] as const) {
    assert.equal(gradedSettlementConfidence({ metadata: metadata as never }), expected, JSON.stringify(metadata));
  }
});
