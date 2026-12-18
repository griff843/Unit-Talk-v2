import assert from 'node:assert/strict';
import test from 'node:test';
import { buildHomeOverview, type HomeInputs } from './operations-home-model';

const input: HomeInputs = {
  observedAt: '2026-12-17T16:25:00Z',
  api: 'healthy',
  heartbeatAt: '2026-12-17T16:24:00Z',
  discord: { blocked: 4, total: 4 },
  delivery: { failed: 0, dead_letter: 0 },
  settlement: { manualReview: 0, agedPosted: 0 },
};

test('a fresh heartbeat and intentional Discord containment leave the attention queue clear', () => {
  const result = buildHomeOverview(input);
  assert.equal(result.signals.find(signal => signal.label === 'Discord delivery')?.state, 'Blocked');
  assert.deepEqual(result.attention, []);
});

test('API health does not hide an overdue worker or filter actionable delivery counts', () => {
  const result = buildHomeOverview({
    ...input, heartbeatAt: '2026-12-17T16:22:59Z', delivery: { failed: 2, dead_letter: 1 },
    settlement: { manualReview: 3, agedPosted: 0 },
  });
  assert.equal(result.attention[0]?.label, 'Worker heartbeat');
  assert.deepEqual(result.attention.slice(1).map(item => [item.state, item.href]), [
    ['1', '/operations/outbox?status=dead_letter'], ['2', '/operations/outbox?status=failed'], ['3', '/settlement'],
  ]);
});

test('missing reads and future heartbeats are unknown, never zero or healthy', () => {
  const result = buildHomeOverview({
    ...input, heartbeatAt: '2026-12-17T16:26:00Z', api: null, discord: null, delivery: null, settlement: null,
  });
  assert.equal(result.attention.length, 5);
  assert.ok(result.attention.every(item => item.state === 'Unknown'));
});
