/**
 * The `path` label for request metrics: a fixed name per route, so the number of
 * series stays the same however many different URLs are requested. A route added
 * to server.ts must be added here too (route-label.test.ts checks it).
 */
const FIXED_ROUTES = new Set([
  '/api/alerts/recent',
  '/api/alerts/signal-quality',
  '/api/alerts/status',
  '/api/board/run-tuning',
  '/api/board/write-picks',
  '/api/candidates/build',
  '/api/discord/kill-switch',
  '/api/grading/run',
  '/api/health/config',
  '/api/health/runtime',
  '/api/member-tiers',
  '/api/member/picks',
  '/api/model-health/alerts',
  '/api/model-health/decision',
  '/api/model-performance',
  '/api/operator/capper-recap',
  '/api/operator/leaderboard',
  '/api/operator/promotion-scores',
  '/api/operator/score-disputes',
  '/api/operator/stats',
  '/api/picks',
  '/api/public/results',
  '/api/qa/seed-pick',
  '/api/recap/post',
  '/api/reference-data/availability',
  '/api/reference-data/catalog',
  '/api/reference-data/events',
  '/api/reference-data/leagues',
  '/api/reference-data/matchups',
  '/api/reference-data/search',
  '/api/reference-data/search/players',
  '/api/reference-data/search/teams',
  '/api/runtime/truth',
  '/api/settlements/recent',
  '/api/shadow-models/comparison',
  '/api/shadow-models/summary',
  '/api/submissions',
  '/health',
  '/metrics',
]);

const ID_ROUTES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\/api\/reference-data\/participants\/[^/]+\/media$/, '/api/reference-data/participants/:id/media'],
  [/^\/api\/reference-data\/events\/[^/]+\/browse$/, '/api/reference-data/events/:id/browse'],
  [/^\/api\/picks\/[^/]+\/routing-preview$/, '/api/picks/:id/routing-preview'],
  [/^\/api\/picks\/[^/]+\/promotion-preview$/, '/api/picks/:id/promotion-preview'],
  [/^\/api\/qa\/pick-status\/[^/]+$/, '/api/qa/pick-status/:id'],
  [/^\/api\/picks\/[^/]+\/trace$/, '/api/picks/:id/trace'],
  [/^\/api\/picks\/[^/]+\/settle$/, '/api/picks/:id/settle'],
  [/^\/api\/picks\/[^/]+\/review$/, '/api/picks/:id/review'],
  [/^\/api\/picks\/[^/]+\/retry-delivery$/, '/api/picks/:id/retry-delivery'],
  [/^\/api\/picks\/[^/]+\/rerun-promotion$/, '/api/picks/:id/rerun-promotion'],
  [/^\/api\/picks\/[^/]+\/override-promotion$/, '/api/picks/:id/override-promotion'],
  [/^\/api\/picks\/[^/]+\/requeue$/, '/api/picks/:id/requeue'],
];

export function routeLabel(pathname: string): string {
  if (FIXED_ROUTES.has(pathname)) return pathname;
  return ID_ROUTES.find(([pattern]) => pattern.test(pathname))?.[1] ?? 'other';
}
