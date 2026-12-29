import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryRepositoryBundle } from './persistence.js';
import { readTrustedClvPercent } from '@unit-talk/db';
import { getAlertSignalQuality } from './alert-query-service.js';
import { computeAndPersistMarketFamilyClvFeedback, computeClvTrustAdjustment } from './clv-feedback.js';
import { getModelPerformanceReport } from './model-performance-service.js';
import { UNATTRIBUTED_CAPPER } from './capper-identity.js';

type Repositories = ReturnType<typeof createInMemoryRepositoryBundle>;

/** A real capper id. Attribution is matched on `picks.capper_id` (UTV2-1907). */
const CAPPER = 'capper-alpha';
const OTHER_CAPPER = 'capper-beta';
/** The intake channel. It is never a capper identity. */
const CHANNEL = 'smart-form';

let pickCounter = 0;

async function seedPick(
  repositories: Repositories,
  input: {
    capperId: string | null;
    clvPercent: number;
    beforeTrustedCloses?: boolean;
    channel?: 'alert-agent';
    settlementSource?: 'grading' | 'operator';
    settledAt?: string;
  },
) {
  pickCounter += 1;
  const pickId = `pick-clv-${pickCounter}`;
  await repositories.picks.savePick({
    id: pickId,
    submissionId: `sub-${pickId}`,
    market: 'NBA points',
    selection: 'Player Over 18.5',
    line: 18.5,
    odds: -110,
    stakeUnits: 1,
    confidence: 0.7,
    source: input.channel ?? CHANNEL,
    approvalStatus: 'approved',
    promotionStatus: 'qualified',
    promotionTarget: 'best-bets',
    promotionScore: 80,
    promotionReason: 'qualified',
    promotionVersion: '1.0',
    promotionDecidedAt: new Date().toISOString(),
    promotionDecidedBy: 'system',
    lifecycleState: input.channel ? 'settled' : 'posted',
    // The in-memory repository derives `capper_id` from `metadata.capper`, the
    // same candidate the database write path resolves to `picks.capper_id`.
    metadata: input.capperId === null ? {} : { capper: input.capperId },
    createdAt: new Date().toISOString(),
  });

  await repositories.settlements.record({
    pickId,
    status: 'settled',
    result: 'win',
    source: input.settlementSource ?? 'grading',
    confidence: 'confirmed',
    evidenceRef: `grade-${pickId}`,
    settledBy: 'system',
    settledAt: input.settledAt ?? new Date().toISOString(),
    payload: {
      clvRaw: input.clvPercent / 100,
      clvPercent: input.clvPercent,
      ...(input.beforeTrustedCloses ? {} : { closeTrusted: true, clvVersion: 2 }),
      beatsClosingLine: input.clvPercent > 0,
    },
  });
}

async function seedSettlements(
  repositories: Repositories,
  capperId: string | null,
  count: number,
  avgClvPercent: number,
) {
  for (let i = 0; i < count; i++) {
    // Symmetric variance around the target average: -0.5, 0, +0.5.
    const variance = ((i % 3) - 1) * 0.5;
    await seedPick(repositories, { capperId, clvPercent: avgClvPercent + variance });
  }
}

test('computeClvTrustAdjustment returns null when insufficient data (< minSampleSize)', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedSettlements(repositories, CAPPER, 5, 3.0);

  const result = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);

  assert.equal(result, null);
});

test('computeClvTrustAdjustment returns +10 for strong positive CLV (> 2%)', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedSettlements(repositories, CAPPER, 15, 4.0);

  const result = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);

  assert.ok(result);
  assert.equal(result.adjustment, 10);
  assert.equal(result.sampleSize, 15);
  assert.ok(result.avgClvPercent > 2);
  assert.ok(result.reason.includes('Strong positive CLV'));
});

test('computeClvTrustAdjustment returns +5 for marginally positive CLV (0-2%)', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedSettlements(repositories, CAPPER, 12, 1.0);

  const result = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);

  assert.ok(result);
  assert.equal(result.adjustment, 5);
  assert.equal(result.sampleSize, 12);
  assert.ok(result.avgClvPercent > 0 && result.avgClvPercent <= 2);
  assert.ok(result.reason.includes('Marginally positive CLV'));
});

test('computeClvTrustAdjustment treats an average of exactly 2% as marginal, not strong', async () => {
  const repositories = createInMemoryRepositoryBundle();
  for (let i = 0; i < 10; i++) {
    await seedPick(repositories, { capperId: CAPPER, clvPercent: 2 });
  }

  const result = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);

  assert.ok(result);
  assert.equal(result.avgClvPercent, 2);
  assert.equal(result.adjustment, 5);
});

test('computeClvTrustAdjustment returns -10 for strong negative CLV (< -2%)', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedSettlements(repositories, CAPPER, 12, -4.0);

  const result = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);

  assert.ok(result);
  assert.equal(result.adjustment, -10);
  assert.equal(result.sampleSize, 12);
  assert.ok(result.avgClvPercent < -2);
  assert.ok(result.reason.includes('Strong negative CLV'));
});

test('computeClvTrustAdjustment returns -5 for marginally negative CLV (-2% to 0%)', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedSettlements(repositories, CAPPER, 12, -1.0);

  const result = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);

  assert.ok(result);
  assert.equal(result.adjustment, -5);
  assert.equal(result.sampleSize, 12);
  assert.ok(result.avgClvPercent < 0 && result.avgClvPercent >= -2);
  assert.ok(result.reason.includes('Marginally negative CLV'));
});

test('computeClvTrustAdjustment returns 0 adjustment for exactly neutral CLV', async () => {
  const repositories = createInMemoryRepositoryBundle();
  for (let i = 0; i < 12; i++) {
    await seedPick(repositories, { capperId: CAPPER, clvPercent: 0 });
  }

  const result = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);

  assert.ok(result);
  assert.equal(result.adjustment, 0);
  assert.ok(result.reason.includes('Neutral CLV'));
});

test('computeClvTrustAdjustment matches on capper_id, not on another capper', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedSettlements(repositories, OTHER_CAPPER, 15, 5.0);

  const result = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);

  assert.equal(result, null);
});

test('computeClvTrustAdjustment ignores non-grading settlements', async () => {
  const repositories = createInMemoryRepositoryBundle();
  for (let i = 0; i < 15; i++) {
    await seedPick(repositories, { capperId: CAPPER, clvPercent: 5, settlementSource: 'operator' });
  }

  const result = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);

  assert.equal(result, null);
});

test('computeClvTrustAdjustment respects custom minSampleSize option', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedSettlements(repositories, CAPPER, 5, 4.0);

  const defaultResult = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);
  assert.equal(defaultResult, null);

  const customResult = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks, {
    minSampleSize: 3,
  });
  assert.ok(customResult);
  assert.equal(customResult.adjustment, 10);
});

test('computeClvTrustAdjustment excludes settlements older than the lookback window', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
  for (let i = 0; i < 12; i++) {
    await seedPick(repositories, { capperId: CAPPER, clvPercent: 5, settledAt: old });
  }

  const defaultLookback = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);
  assert.equal(defaultLookback, null, 'a 40-day-old sample is outside the default 30-day lookback');

  const wideLookback = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks, {
    lookbackDays: 60,
  });
  assert.ok(wideLookback);
  assert.equal(wideLookback.sampleSize, 12);
});

// --- UTV2-1907 guards ---

test('computeClvTrustAdjustment refuses an unattributed caller even with a full sample', async () => {
  const repositories = createInMemoryRepositoryBundle();
  // Unattributed picks: no capper_id, so they resolve to the sentinel.
  await seedSettlements(repositories, null, 15, 5.0);

  const result = await computeClvTrustAdjustment(
    UNATTRIBUTED_CAPPER,
    repositories.settlements,
    repositories.picks,
    { minSampleSize: 0 },
  );

  assert.equal(result, null, 'only the caller refusal can return null when minSampleSize is 0');
});

test('picks without capper_id never contribute to a real capper', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await seedSettlements(repositories, CAPPER, 10, -4.0);
  await seedSettlements(repositories, null, 30, 8.0);

  const result = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);

  assert.ok(result);
  assert.equal(result.sampleSize, 10);
  assert.equal(result.adjustment, -10);
});

test('a caller id equal to the intake channel matches nothing', async () => {
  const repositories = createInMemoryRepositoryBundle();
  // Every pick carries source 'smart-form'; that is a channel, not a capper.
  await seedSettlements(repositories, CAPPER, 15, 5.0);
  await seedSettlements(repositories, null, 15, 5.0);

  const result = await computeClvTrustAdjustment(CHANNEL, repositories.settlements, repositories.picks);

  assert.equal(result, null);
});

test('WORK-2026121554 AC9: the shared check counts only a CLV from a trusted close', () => {
  assert.equal(readTrustedClvPercent({ clvPercent: 2.5, closeTrusted: true, clvVersion: 2 }), 2.5);
  for (const payload of [
    null, undefined, 'x', [], {}, { closeTrusted: true, clvVersion: 2 }, { clvPercent: 2.5 }, { clvPercent: 2.5, closeTrusted: false },
    { clvPercent: 2.5, closeTrusted: 'true' }, { clvPercent: '2.5', closeTrusted: true, clvVersion: 2 }, { clvPercent: Number.NaN, closeTrusted: true, clvVersion: 2 },
  ]) assert.equal(readTrustedClvPercent(payload), null, JSON.stringify(payload));
});

test('WORK-2026121554 AC9: a CLV saved before trusted closes counts in no rating or average', async () => {
  for (const old of [true, false]) {
    const repositories = createInMemoryRepositoryBundle();
    for (let index = 0; index < 12; index++) {
      await seedPick(repositories, { capperId: CAPPER, clvPercent: 5, beforeTrustedCloses: old, channel: 'alert-agent' });
    }
    const rating = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);
    const families = await computeAndPersistMarketFamilyClvFeedback(repositories.settlements, repositories.picks, repositories.marketFamilyTrust);
    const model = await getModelPerformanceReport(repositories);
    const averages = JSON.stringify(model).match(/"avgClv[A-Za-z]*":(null|[\d.]+)/g) ?? [];
    assert.deepEqual([rating?.sampleSize ?? null, families.length], old ? [null, 0] : [12, 1]);
    assert.equal(averages.some((entry) => !entry.endsWith('null')), !old, 'model performance');
    assert.equal((await getAlertSignalQuality(repositories)).periods['30d'].avgClvPct, old ? null : 5, 'alert quality');
    const saved = await repositories.settlements.listRecent(1);
    assert.equal((saved[0]!.payload as Record<string, unknown>)['clvPercent'], 5, 'the saved row is unchanged');
  }
});

test('WORK-2026121563 AC6: a CLV without clvVersion 2 is left out, even from a trusted close', () => {
  assert.equal(readTrustedClvPercent({ clvPercent: 2.5, closeTrusted: true, clvVersion: 2 }), 2.5);
  for (const payload of [
    { clvPercent: 2.5, closeTrusted: true },
    { clvPercent: 2.5, closeTrusted: true, clvVersion: 1 },
    { clvPercent: 2.5, closeTrusted: true, clvVersion: '2' },
    { clvPercent: 2.5, clvVersion: 2 },
  ]) {
    const before = JSON.stringify(payload);
    assert.equal(readTrustedClvPercent(payload), null, before);
    assert.equal(JSON.stringify(payload), before, 'the saved row is unchanged');
  }
});

test('WORK-2026121563 AC7 / rule 10: ten picks that beat the close raise trust, ten that lost lower it', async () => {
  for (const [clvPercent, sign] of [[3, 1], [-3, -1]] as const) {
    const repositories = createInMemoryRepositoryBundle();
    for (let i = 0; i < 10; i++) {
      await seedPick(repositories, { capperId: CAPPER, clvPercent });
    }
    const result = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);
    assert.ok(result, `adjustment for ${clvPercent}`);
    assert.equal(result.sampleSize, 10);
    assert.equal(Math.sign(result.adjustment), sign);
  }
});

test('WORK-2026121563 AC7 / rule 10: an unavailable CLV is neither a zero nor counted', async () => {
  const repositories = createInMemoryRepositoryBundle();
  for (let i = 0; i < 9; i++) {
    await seedPick(repositories, { capperId: CAPPER, clvPercent: 3 });
  }
  for (let i = 0; i < 5; i++) {
    pickCounter += 1;
    const pickId = `pick-clv-unavailable-${pickCounter}`;
    await repositories.picks.savePick({
      id: pickId, submissionId: `sub-${pickId}`, market: 'NBA points', selection: 'Player Over 18.5',
      line: 18.5, odds: -110, stakeUnits: 1, confidence: 0.7, source: CHANNEL, approvalStatus: 'approved',
      promotionStatus: 'qualified', promotionTarget: 'best-bets', promotionScore: 80, promotionReason: 'qualified',
      promotionVersion: '1.0', promotionDecidedAt: new Date().toISOString(), promotionDecidedBy: 'system',
      lifecycleState: 'posted', metadata: { capper: CAPPER }, createdAt: new Date().toISOString(),
    });
    await repositories.settlements.record({
      pickId, status: 'settled', result: 'loss', source: 'grading', confidence: 'confirmed',
      evidenceRef: `grade-${pickId}`, settledBy: 'system', settledAt: new Date().toISOString(),
      payload: { clv: null, clvStatus: 'closing_line_moved', clvUnavailableReason: 'closing_line_moved' },
    });
  }
  const result = await computeClvTrustAdjustment(CAPPER, repositories.settlements, repositories.picks);
  assert.equal(result, null, 'nine usable CLVs are below the minimum of 10');
});
