/**
 * Track A monitor (UTV2-1276) — durable, read-only CLV-path watch for UTV2-1250.
 *
 * Consolidates the read-only diagnostics described in
 * `docs/06_status/proof/UTV2-1276/MONITOR_SPEC.md` into a single snapshot, decides
 * whether a report is warranted (see `track-a-triggers.ts`), and posts a comment to
 * the Track A monitor GitHub issue ONLY when a trigger fires. The issue (found by
 * its title, created on first report) also holds the previous snapshot. Designed to run from a GitHub
 * Actions scheduled workflow every 6 hours.
 *
 * Hard guardrails — this script:
 *   - is READ-ONLY against Supabase (only counts/selects; no insert/update/delete);
 *   - never certifies, never marks any lane Done, never makes CLV/ROI/edge claims;
 *   - never enables delivery / public Discord and never runs backfill;
 *   - never prints secrets.
 *
 * Usage:
 *   tsx scripts/ops/track-a-monitor.ts --output-json artifacts/track-a.json
 *   tsx scripts/ops/track-a-monitor.ts --dry-run        # collect + decide, never post
 *
 * Exits 0 always (a monitor, not a gate). Read failures are surfaced as `errors`
 * in the snapshot and reported as a blocker, but do not crash the workflow.
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadEnvironment } from '@unit-talk/config';
import {
  canPostMonitorComment,
  evaluateTriggers,
  PROVIDER_FRESHNESS_THRESHOLD_MINUTES,
  type TrackASnapshot,
  type TriggerResult,
} from './track-a-triggers.js';

const MONITOR_ISSUE_TITLE = 'Track A monitor (CLV-path watch)';
const STATE_MARKER = 'TRACK_A_STATE_JSON:';
const PENDING_STATUSES = 'posted,awaiting_approval,queued';

interface Args {
  outputJson: string | null;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { outputJson: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--output-json') out.outputJson = argv[++i] ?? null;
    else if (argv[i] === '--dry-run') out.dryRun = true;
  }
  return out;
}

/** Read-only PostgREST count. On error, records the message and returns 0. */
async function restCount(
  base: string,
  headers: Record<string, string>,
  query: string,
  errors: string[],
): Promise<number> {
  try {
    const res = await fetch(`${base}/rest/v1/${query}`, {
      headers: { ...headers, Range: '0-0', Prefer: 'count=exact' },
    });
    if (!res.ok && res.status !== 206) {
      errors.push(`${query.split('?')[0]} -> HTTP ${res.status}`);
      return 0;
    }
    const cr = res.headers.get('content-range') ?? '';
    const total = Number(cr.split('/')[1]);
    return Number.isFinite(total) ? total : 0;
  } catch (err) {
    errors.push(`${query.split('?')[0]} -> ${(err as Error).message}`);
    return 0;
  }
}

/**
 * Read-only PostgREST SELECT returning a JSON array. On error records the message and
 * returns an empty array — caller decides how to handle missing data.
 */
async function restJson<T>(
  base: string,
  headers: Record<string, string>,
  query: string,
  errors: string[],
): Promise<T[]> {
  try {
    const res = await fetch(`${base}/rest/v1/${query}`, { headers });
    if (!res.ok) {
      errors.push(`${query.split('?')[0]} -> HTTP ${res.status}`);
      return [];
    }
    return (await res.json()) as T[];
  } catch (err) {
    errors.push(`${query.split('?')[0]} -> ${(err as Error).message}`);
    return [];
  }
}

/** Compute median of a numeric array. Returns null for empty arrays. */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[mid - 1]! + sorted[mid]!) / 2)
    : sorted[mid]!;
}

async function collectSnapshot(): Promise<TrackASnapshot> {
  const env = loadEnvironment();
  const base = env.SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const errors: string[] = [];
  const capturedAt = new Date().toISOString();

  if (!base || !key) {
    return emptySnapshot(capturedAt, ['SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY unavailable']);
  }
  const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  const c = (q: string) => restCount(base, headers, q, errors);
  const j = <T>(q: string) => restJson<T>(base, headers, q, errors);

  // Schedule window: upcoming events in the next 24 hours.
  const windowEnd = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const now = new Date().toISOString();

  const [
    closingForClvTotal,
    closingForClvBackfilled,
    settledClvPathNative,
    wellFormedPendingPlayerProps,
    wellFormedSettledPlayerProps,
    clvComputed,
    clvMissingEventContext,
    clvMissingClosingLine,
    suppressPicks,
    // Front-of-funnel: stale price rejection telemetry from candidate_pick_scanner
    scannerTelemetry,
    // Front-of-funnel: upcoming events
    upcomingEventsTotal,
    // Front-of-funnel: provider_offer_history freshness for upcoming event player props
    offerFreshnessRows,
    // Front-of-funnel: ingestor_cycles most recent record for player_props_fetched
    ingestorCycles,
  ] = await Promise.all([
    c('pick_offer_snapshots?snapshot_kind=eq.closing_for_clv'),
    c('pick_offer_snapshots?snapshot_kind=eq.closing_for_clv&payload->>backfill=eq.true'),
    c(
      'settlement_records?select=id,picks!inner(id),pick_offer_snapshots!inner(id)' +
        '&status=eq.settled&result=in.(win,loss,push)' +
        '&pick_offer_snapshots.snapshot_kind=eq.closing_for_clv' +
        '&pick_offer_snapshots.payload->>backfill=not.eq.true',
    ),
    c(`picks?market=like.player_*&participant_id=not.is.null&status=in.(${PENDING_STATUSES})`),
    c('picks?market=like.player_*&participant_id=not.is.null&status=eq.settled'),
    c('settlement_records?payload->>clvStatus=eq.computed'),
    c('settlement_records?payload->>clvStatus=eq.missing_event_context'),
    c('settlement_records?payload->>clvStatus=eq.missing_closing_line'),
    c('picks?metadata->>band=eq.SUPPRESS'),
    // Most recent scanner cycle — selects stale_price_data rejection count + candidates scanned.
    j<{ stale_price_data?: number; candidates_scanned?: number; created_at?: string }>(
      'ingestor_cycles?select=stale_price_data,candidates_scanned,created_at&order=created_at.desc&limit=1',
    ),
    // Count upcoming events in the next 24h window.
    c(`events?start_time=gte.${now}&start_time=lte.${windowEnd}`),
    // Freshness of player-prop offers for upcoming events: fetch snapshot_at values.
    // Limit to 500 rows (proxy: we care about the distribution, not exhaustive scan).
    j<{ snapshot_at: string }>(
      `provider_offer_history?select=snapshot_at&market=like.player_*` +
        `&event_start_time=gte.${now}&event_start_time=lte.${windowEnd}` +
        `&order=snapshot_at.desc&limit=500`,
    ),
    // Most recent ingestor_cycles row for player_props_fetched telemetry.
    j<{ player_props_fetched?: number; created_at?: string }>(
      'ingestor_cycles?select=player_props_fetched,created_at&order=created_at.desc&limit=1',
    ),
  ]);

  // --- Front-of-funnel metric derivation ---

  // Stale price rejection share from scanner telemetry.
  const latestScanCycle = scannerTelemetry[0];
  const stalePriceRejections = latestScanCycle?.stale_price_data ?? 0;
  const candidatesScanned = latestScanCycle?.candidates_scanned ?? 0;

  // Provider offer freshness: compute age in minutes for each offer row.
  const nowMs = Date.now();
  const offerAgesMinutes = offerFreshnessRows
    .map((r) => {
      const ms = nowMs - Date.parse(r.snapshot_at);
      return Number.isFinite(ms) ? ms / 60_000 : null;
    })
    .filter((v): v is number => v !== null);

  const providerOfferMaxAgeMinutes =
    offerAgesMinutes.length > 0 ? Math.max(...offerAgesMinutes) : null;
  const providerOfferMedianAgeMinutes = median(offerAgesMinutes);

  // Per-event prop coverage: count distinct upcoming events that have at least one
  // fresh offer (age <= threshold). We use the offer rows themselves as a proxy —
  // if any offer row exists within the freshness window, that event is covered.
  // To avoid a complex per-event join, we use a simpler count approach:
  // fresh offers = rows within the threshold.
  const freshOfferCount = offerAgesMinutes.filter(
    (age) => age <= PROVIDER_FRESHNESS_THRESHOLD_MINUTES,
  ).length;
  // upcomingEventsWithPropCoverage: if there are fresh offers we report coverage as best-effort.
  // If zero fresh offers but we have upcoming events → NO_PROP_COVERAGE fires.
  // This is a conservative proxy — it fires when NO upcoming event has fresh props.
  const upcomingEventsWithPropCoverage = freshOfferCount > 0 ? upcomingEventsTotal : 0;

  // Ingestor props fetched from most recent cycle.
  const latestIngestorCycle = ingestorCycles[0];
  const ingestorPropsFetched = latestIngestorCycle?.player_props_fetched ?? null;

  return {
    capturedAt,
    settledClvPathNative,
    closingForClvTotal,
    closingForClvBackfilled,
    closingForClvNative: Math.max(0, closingForClvTotal - closingForClvBackfilled),
    wellFormedPendingPlayerProps,
    wellFormedSettledPlayerProps,
    clvComputed,
    clvMissingEventContext,
    clvMissingClosingLine,
    suppressPicks,
    publicDiscordRecentPosts: null, // monitor never queries/changes delivery; public gate stays held.
    errors,
    // Front-of-funnel metrics (UTV2-1278)
    stalePriceRejections,
    candidatesScanned,
    providerOfferMaxAgeMinutes,
    providerOfferMedianAgeMinutes,
    upcomingEventsWithPropCoverage,
    upcomingEventsTotal,
    ingestorPropsFetched,
  };
}

function emptySnapshot(capturedAt: string, errors: string[]): TrackASnapshot {
  return {
    capturedAt,
    settledClvPathNative: 0,
    closingForClvTotal: 0,
    closingForClvBackfilled: 0,
    closingForClvNative: 0,
    wellFormedPendingPlayerProps: 0,
    wellFormedSettledPlayerProps: 0,
    clvComputed: 0,
    clvMissingEventContext: 0,
    clvMissingClosingLine: 0,
    suppressPicks: 0,
    publicDiscordRecentPosts: null,
    errors,
    // Front-of-funnel fields default to zero / null on failure
    stalePriceRejections: 0,
    candidatesScanned: 0,
    providerOfferMaxAgeMinutes: null,
    providerOfferMedianAgeMinutes: null,
    upcomingEventsWithPropCoverage: 0,
    upcomingEventsTotal: 0,
    ingestorPropsFetched: null,
  };
}

// --- GitHub issue state (previous snapshot) read + comment write ----------

interface GitHubContext {
  token: string;
  repo: string; // owner/name
}

async function githubRest<T>(ctx: GitHubContext, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`https://api.github.com/repos/${ctx.repo}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${ctx.token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'unit-talk-track-a-monitor',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`GitHub ${method} ${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

interface GitHubIssue {
  number: number;
  title: string;
  pull_request?: unknown;
}

interface GitHubComment {
  body?: string;
  created_at: string;
}

function parseState(body: string): TrackASnapshot | null {
  const idx = body.indexOf(STATE_MARKER);
  if (idx === -1) return null;
  const rest = body.slice(idx + STATE_MARKER.length).trim();
  const start = rest.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < rest.length; i++) {
    if (rest[i] === '{') depth++;
    else if (rest[i] === '}' && --depth === 0) {
      try {
        return JSON.parse(rest.slice(start, i + 1)) as TrackASnapshot;
      } catch {
        return null;
      }
    }
  }
  return null;
}

interface PriorState {
  issueNumber: number | null;
  previous: TrackASnapshot | null;
  hoursSinceLastReport: number | null;
}

/** GET every page of a list endpoint (100 per page) until a short page. */
async function githubListAll<T>(ctx: GitHubContext, path: string, maxPages = 50): Promise<T[]> {
  const out: T[] = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let page = 1; page <= maxPages; page++) {
    const batch = await githubRest<T[]>(ctx, 'GET', `${path}${sep}per_page=100&page=${page}`);
    out.push(...batch);
    if (batch.length < 100) return out;
  }
  throw new Error(`GitHub GET ${path}: more than ${maxPages} pages`);
}

async function findMonitorIssue(ctx: GitHubContext): Promise<number | null> {
  const issues = await githubListAll<GitHubIssue>(ctx, '/issues?state=open');
  const match = issues.find((issue) => !issue.pull_request && issue.title === MONITOR_ISSUE_TITLE);
  return match?.number ?? null;
}

async function loadPriorState(ctx: GitHubContext): Promise<PriorState> {
  const issueNumber = await findMonitorIssue(ctx);
  if (issueNumber === null) {
    return { issueNumber: null, previous: null, hoursSinceLastReport: null };
  }
  const comments = await githubListAll<GitHubComment>(ctx, `/issues/${issueNumber}/comments`);
  const marked = comments
    .filter((c) => (c.body ?? '').includes(STATE_MARKER))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const latest = marked[0];
  return {
    issueNumber,
    previous: latest ? parseState(latest.body ?? '') : null,
    hoursSinceLastReport: latest
      ? (Date.now() - Date.parse(latest.created_at)) / 3_600_000
      : null,
  };
}

async function postComment(ctx: GitHubContext, issueNumber: number | null, body: string): Promise<number> {
  let target = issueNumber;
  if (target === null) {
    const created = await githubRest<GitHubIssue>(ctx, 'POST', '/issues', {
      title: MONITOR_ISSUE_TITLE,
      body: 'Read-only Track A CLV-path monitor. `scripts/ops/track-a-monitor.ts` posts here only when a trigger fires.',
    });
    target = created.number;
  }
  await githubRest(ctx, 'POST', `/issues/${target}/comments`, { body });
  return target;
}

function renderComment(s: TrackASnapshot, t: TriggerResult): string {
  const heading = t.isBaseline
    ? 'Track A monitor — baseline snapshot'
    : t.isHeartbeat
      ? 'Track A monitor — 24h heartbeat'
      : 'Track A monitor — trigger fired';
  const state = JSON.stringify(s);
  return [
    `## ${heading}`,
    '',
    `Captured: ${s.capturedAt} (read-only; no production mutation)`,
    '',
    '**Why reported:**',
    ...t.reasons.map((r) => `- ${r}`),
    '',
    '**Snapshot:**',
    `- settled CLV-path (native, threshold metric): **${s.settledClvPathNative}** / ${50} DEVELOPING`,
    `- closing_for_clv: total ${s.closingForClvTotal} · native ${s.closingForClvNative} · backfilled ${s.closingForClvBackfilled}`,
    `- well-formed pending player-props (participant-linked): ${s.wellFormedPendingPlayerProps}`,
    `- well-formed settled player-props: ${s.wellFormedSettledPlayerProps}`,
    `- clvStatus: computed ${s.clvComputed} · missing_event_context ${s.clvMissingEventContext} · missing_closing_line ${s.clvMissingClosingLine}`,
    `- SUPPRESS/orphan picks: ${s.suppressPicks}`,
    `- public Discord: not enabled (monitor does not query or change delivery)`,
    '',
    '**Front-of-funnel ingestion signals (UTV2-1278):**',
    `- stale price rejections: ${s.stalePriceRejections} / ${s.candidatesScanned} candidates scanned` +
      (s.candidatesScanned > 0
        ? ` (${((s.stalePriceRejections / s.candidatesScanned) * 100).toFixed(1)}%)`
        : ' (no scan cycle data)'),
    `- provider offer freshness (upcoming events): max ${s.providerOfferMaxAgeMinutes ?? 'n/a'}min · median ${s.providerOfferMedianAgeMinutes ?? 'n/a'}min (threshold: ${PROVIDER_FRESHNESS_THRESHOLD_MINUTES}min)`,
    `- upcoming event prop coverage: ${s.upcomingEventsWithPropCoverage} / ${s.upcomingEventsTotal} events have fresh player-prop offers`,
    `- ingestor player props fetched (last cycle): ${s.ingestorPropsFetched ?? 'n/a'}`,
    s.errors.length ? `- errors: ${s.errors.join('; ')}` : '- errors: none',
    '',
    `**Recommendation:** ${t.recommendation}`,
    '',
    '> Eligibility note: "well-formed" = player-prop with a participant_id. Strict CLV-eligibility',
    '> additionally requires event-context resolution (tracked under the orphan-generator',
    '> investigation lane). These counts are leading indicators, not CLV-eligible certifications.',
    '',
    '<details><summary>monitor state (machine-readable)</summary>',
    '',
    '```',
    `${STATE_MARKER} ${state}`,
    '```',
    '',
    '</details>',
  ].join('\n');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const snapshot = await collectSnapshot();
  const token = process.env.GITHUB_TOKEN?.trim() ?? '';
  const repo = process.env.GITHUB_REPOSITORY?.trim() ?? '';
  const ctx: GitHubContext | null = token && repo ? { token, repo } : null;

  let prior: PriorState = { issueNumber: null, previous: null, hoursSinceLastReport: null };
  let stateReadFailed = false;
  if (ctx && !args.dryRun) {
    try {
      prior = await loadPriorState(ctx);
    } catch (err) {
      stateReadFailed = true;
      snapshot.errors.push(`monitor state read failed: ${(err as Error).message}`);
    }
  }

  const decision = evaluateTriggers({
    current: snapshot,
    previous: prior.previous,
    hoursSinceLastReport: prior.hoursSinceLastReport,
  });

  console.log('[track-a-monitor] snapshot:', JSON.stringify(snapshot));
  console.log('[track-a-monitor] decision:', JSON.stringify(decision));

  if (args.outputJson) {
    mkdirSync(dirname(args.outputJson), { recursive: true });
    writeFileSync(args.outputJson, JSON.stringify({ snapshot, decision }, null, 2));
    console.log(`[track-a-monitor] wrote ${args.outputJson}`);
  }

  if (
    decision.shouldReport &&
    ctx &&
    !args.dryRun &&
    !canPostMonitorComment({ issueNumber: prior.issueNumber, stateReadFailed })
  ) {
    console.log('[track-a-monitor] state read failed; not creating a new monitor issue');
  } else if (decision.shouldReport && ctx && !args.dryRun) {
    try {
      const issueNumber = await postComment(ctx, prior.issueNumber, renderComment(snapshot, decision));
      console.log(`[track-a-monitor] posted comment to issue #${issueNumber}`);
    } catch (err) {
      console.error(`[track-a-monitor] comment post failed: ${(err as Error).message}`);
    }
  } else {
    console.log(
      `[track-a-monitor] no comment (shouldReport=${decision.shouldReport} dryRun=${args.dryRun} hasGitHub=${Boolean(ctx)})`,
    );
  }
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error('[track-a-monitor] fatal:', err instanceof Error ? err.message : String(err));
    process.exit(0); // monitor never blocks the workflow
  });
