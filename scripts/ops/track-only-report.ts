/**
 * Track Only observation report — the operator surface for the Smart Form →
 * result journey while SGO and member delivery stay disabled.
 *
 * It answers one question per pick: *given what is in the database right now,
 * what stops this pick from settling, and where did its result come from?*
 *
 * Deliberate non-goal: this does NOT re-implement the grading rules. In
 * particular it does not copy `classifyMarketFamilyForGrading` or
 * `TRUSTED_GRADING_EVENT_PROVIDERS` from `apps/api/src/grading-service.ts` —
 * neither is exported, and duplicating a rule so a report can agree with it is
 * exactly the class of defect this repository has already paid for twice
 * (UTV2-1688's regex, UTV2-1856's client guard). What it reports instead are
 * *observable database preconditions*: the event exists, it is completed, its
 * provenance fields are populated, a result row is keyed to it. Those are facts
 * about rows, not restatements of a rule, so they cannot silently disagree with
 * the grader.
 *
 * The follow-up that removes the remaining gap is recorded rather than assumed:
 * export the two predicates from `grading-service.ts` and import them here, once
 * that file is no longer held by an open lane.
 *
 * Read-only by construction: it uses `ReadOnlyPostgrestClient`, a GET-only
 * transport, and prints the measured method tally rather than asserting that it
 * wrote nothing.
 */
import { pathToFileURL } from 'node:url';

import { readSettledOdds } from '@unit-talk/contracts';
import {
  resolveEffectiveSettlement,
  type SettlementInput,
} from '@unit-talk/domain';

import {
  ReadOnlyPostgrestClient,
  canonicalMarketKey,
  type EventRow,
  type GameResultRow,
  type PickRow,
  type SettlementRow,
} from './pick-truth-audit.ts';
import {
  computeTrackOnlyStats,
  computeTrackOnlyStatsByCapper,
  toStatsInput,
  type CapperStats,
  type TrackOnlyStats,
} from './track-only/stats.ts';
import {
  computeTrackOnlyCoverage,
  type TrackOnlyCoverage,
} from './track-only/coverage.ts';

const DEFAULT_PROJECT_REF = 'zfzdnfwdarxucxtaojxm';

/**
 * `EventRow` in pick-truth-audit carries only the columns that audit needs.
 * Grading additionally gates on `events.status === 'completed'`, so this report
 * has to read it. The column names are the live ones — `event_name`, not `name`;
 * `event_date`, not `start_time` — which is why they are spelled out here rather
 * than assumed from the grading code's own field names.
 */
export interface ObservedEventRow extends EventRow {
  status: string;
  sport_id: string | null;
}

const EVENT_SELECT =
  'id,event_name,event_date,status,external_id,metadata,sport_id';

/** `PickRow` omits the three attribution columns this report exists to show. */
export interface ObservedPickRow extends PickRow {
  capper_id: string | null;
  sport_id: string | null;
  stake_units: number | null;
}

const PICK_SELECT =
  'id,capper_id,sport_id,market,market_type_id,selection,line,odds,stake_units,status,created_at,participant_id,metadata';

/**
 * Tables that carry a `pick_id` and would evidence a member delivery. Enumerated
 * from `information_schema` rather than from the two anyone remembers — the
 * Milestone 1 verification found two this way that no document listed.
 */
const DELIVERY_BEARING_TABLES = [
  'distribution_outbox',
  'command_center_delivery_mappings',
  'execution_intents',
] as const;

export interface PreconditionCheck {
  id: string;
  state: 'pass' | 'fail';
  detail: string;
}

export interface TrackOnlyPickReport {
  pickId: string;
  capperId: string | null;
  sport: string | null;
  market: string;
  selection: string;
  line: number | null;
  odds: number | null;
  stakeUnits: number | null;
  status: string;
  createdAt: string;
  eventName: string | null;
  /** Ordered; the first `fail` is the blocker an operator should act on. */
  preconditions: PreconditionCheck[];
  firstBlocker: string | null;
  resultProvenance: {
    class: 'operator' | 'sgo' | 'other' | 'none';
    source: string | null;
    sourcedAt: string | null;
    /** Rows on the same (event, participant, market) key. >1 means a correction. */
    attestationDepth: number;
    supersededSources: string[];
  };
  settlement: {
    rows: number;
    result: string | null;
    settledAt: string | null;
    /**
     * The settlement's own stake, authoritative over the pick's when present.
     * Read off the SAME row as `result` -- taking the result from the newest
     * settlement and the stake from another would be a silent mismatch.
     */
    stakeUnits: number | null;
    /** The price it was paid at, when a parlay's dropped leg changed it. Off the same row. */
    paidOdds: number | null;
    /** The row `resolveEffectiveSettlement` named, so the choice is auditable. */
    effectiveRecordId: string | null;
    /** 0 = original, 1+ = how many corrections deep the effective row sits. */
    correctionDepth: number | null;
    /** Non-null when no single effective settlement can be named. */
    unresolvableReason: string | null;
  };
  delivery: Record<string, number>;
  deliveryClean: boolean;
}

export interface TrackOnlyReport {
  projectRef: string;
  generatedAt: string;
  cohortSize: number;
  picks: TrackOnlyPickReport[];
  transportEvidence: { methods: Record<string, number>; requests: number };
  /**
   * The aggregate. Computed from `picks` above rather than from a second query,
   * so the record cannot disagree with the rows printed beside it, and it
   * inherits the governed cohort predicate rather than re-deriving one.
   */
  stats: TrackOnlyStats;
  /**
   * The same aggregate, partitioned by `picks.capper_id` through the same pure
   * function. Published ALONGSIDE `stats`, never in place of it: the Unit Talk
   * aggregate and a capper's own record are two separate acceptance requirements,
   * and they are only meaningful when both can be read off one report and
   * reconciled against each other.
   */
  statsByCapper: CapperStats[];
  /**
   * The mission's success measures over the same `picks`: quantity, diversity
   * (cappers, sports, markets), lifecycle completion, open-pick blockers, result
   * provenance and delivery violations. Every tally reconciles to the cohort or
   * the report fails.
   */
  coverage: TrackOnlyCoverage;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readString(
  record: Record<string, unknown>,
  key: string,
): string | null {
  const value = record[key];
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

/**
 * Honest classification of where a result came from, by the `source` the row
 * actually carries. `operator` is kept as a distinct class on the READ side so a
 * row with that provenance is reported as what it is rather than folded into
 * `sgo` or `other`; it is not a trust decision. No shipped writer produces it --
 * the operator-attestation route was removed from the release before merge
 * (history: 4701685541) -- and the grading pass refuses it as untrusted.
 */
export function classifyResultProvenance(
  source: string | null,
): 'operator' | 'sgo' | 'other' | 'none' {
  if (!source) return 'none';
  const normalized = source.trim().toLowerCase();
  if (normalized === 'operator' || normalized.startsWith('operator:')) {
    return 'operator';
  }
  if (normalized === 'sgo' || normalized.startsWith('sgo')) return 'sgo';
  return 'other';
}

export function buildPreconditions(input: {
  event: ObservedEventRow | null;
  results: GameResultRow[];
}): PreconditionCheck[] {
  const checks: PreconditionCheck[] = [];
  const { event, results } = input;

  if (!event) {
    checks.push({
      id: 'event_resolved',
      state: 'fail',
      detail: 'no events row matches this pick',
    });
    return checks;
  }
  checks.push({
    id: 'event_resolved',
    state: 'pass',
    detail: `event ${event.id}`,
  });

  checks.push(
    event.status === 'completed'
      ? { id: 'event_completed', state: 'pass', detail: 'status=completed' }
      : {
          id: 'event_completed',
          state: 'fail',
          detail: `status=${event.status}`,
        },
  );

  const metadata = asRecord(event.metadata);
  const provider =
    readString(metadata, 'providerKey') ??
    readString(metadata, 'provider_key') ??
    readString(metadata, 'source');
  const ingestionSource = readString(metadata, 'ingestionSource');
  const cycleRunId =
    readString(metadata, 'ingestionCycleRunId') ??
    readString(metadata, 'ingestion_cycle_run_id') ??
    readString(metadata, 'ingestionRunId') ??
    readString(metadata, 'runId');

  const missing: string[] = [];
  if (!event.external_id) missing.push('external_id');
  if (!provider) missing.push('metadata.providerKey');
  if (!ingestionSource) missing.push('metadata.ingestionSource');
  if (!cycleRunId) missing.push('metadata.ingestionCycleRunId');

  checks.push(
    missing.length === 0
      ? {
          id: 'event_provenance_populated',
          state: 'pass',
          detail: `providerKey=${provider} ingestionSource=${ingestionSource}`,
        }
      : {
          id: 'event_provenance_populated',
          state: 'fail',
          detail: `missing ${missing.join(', ')}`,
        },
  );

  checks.push(
    results.length > 0
      ? {
          id: 'result_present',
          state: 'pass',
          detail: `${results.length} game_results row(s)`,
        }
      : {
          id: 'result_present',
          state: 'fail',
          detail: 'no game_results row keyed to this event',
        },
  );

  return checks;
}

export function firstBlockerOf(checks: PreconditionCheck[]): string | null {
  return checks.find((check) => check.state === 'fail')?.id ?? null;
}

export interface LoadedPickContext {
  pick: ObservedPickRow;
  event: ObservedEventRow | null;
  results: GameResultRow[];
  settlements: SettlementRow[];
  delivery: Record<string, number>;
}

/**
 * `resolveEffectiveSettlement` narrows `status` to the two values the domain
 * models. Production stores it free-form, and the only thing the resolver reads it
 * for is `is_final`, which this report does not consume -- the chain walk itself is
 * driven entirely by `id`/`corrects_id`. So the narrowing is recorded here rather
 * than hidden: anything that is not `manual_review` is passed through as `settled`,
 * and the row's real status stays available to any caller that wants it.
 */
function toSettlementInput(row: SettlementRow): SettlementInput {
  return {
    id: row.id,
    pick_id: row.pick_id,
    status: row.status === 'manual_review' ? 'manual_review' : 'settled',
    result: row.result,
    confidence: 'pending',
    corrects_id: row.corrects_id,
    settled_at: row.settled_at,
  };
}

/**
 * The effective settlement, resolved rather than approximated.
 *
 * Before UTV2-1917 this was `settlements[0]` off an `order: settled_at.desc` read.
 * That is a third copy of a rule the repository already owns twice over
 * (`apps/api/src/settlement-service.ts`, `apps/command-center/src/lib/data/snapshot.ts`),
 * and it is wrong in a way that cannot be seen from the output: the partial unique
 * index `settlement_records_pick_source_idx ON (pick_id, source) WHERE corrects_id IS
 * NULL` permits an `operator` root and a `grading` root to coexist, and ordering
 * picks between them by timestamp. `resolveEffectiveSettlement` refuses instead,
 * with `MULTIPLE_ROOT_RECORDS`, so a silently wrong number becomes a named refusal.
 *
 * No extra query: the caller already reads `select: '*'`, so `id`, `corrects_id` and
 * `settled_at` are on the wire.
 */
export function resolveSettlement(
  settlements: readonly SettlementRow[],
): TrackOnlyPickReport['settlement'] {
  if (settlements.length === 0) {
    return {
      rows: 0,
      result: null,
      settledAt: null,
      stakeUnits: null,
      paidOdds: null,
      effectiveRecordId: null,
      correctionDepth: null,
      unresolvableReason: null,
    };
  }

  const resolved = resolveEffectiveSettlement(settlements.map(toSettlementInput));
  if (!resolved.ok) {
    // Rows exist, so this is NOT pending. Every value that could be read as a
    // result is withheld, and the reason is carried instead.
    return {
      rows: settlements.length,
      result: null,
      settledAt: null,
      stakeUnits: null,
      paidOdds: null,
      effectiveRecordId: null,
      correctionDepth: null,
      unresolvableReason: resolved.reason,
    };
  }

  // The domain's EffectiveSettlement carries no stake, so the stake is read back off
  // the SAME row the resolver named -- never off `settlements[0]`, which is the
  // mismatch this whole change exists to remove.
  const row =
    settlements.find(
      (candidate) => candidate.id === resolved.settlement.effective_record_id,
    ) ?? null;

  return {
    rows: settlements.length,
    result: resolved.settlement.result,
    settledAt: resolved.settlement.settled_at,
    stakeUnits: row?.stake_units ?? null,
    paidOdds: readSettledOdds(row?.payload, null),
    effectiveRecordId: resolved.settlement.effective_record_id,
    correctionDepth: resolved.settlement.correction_depth,
    unresolvableReason: null,
  };
}

export function buildPickReport(
  context: LoadedPickContext,
): TrackOnlyPickReport {
  const { pick, event, results, settlements, delivery } = context;
  const metadata = asRecord(pick.metadata);
  const preconditions = buildPreconditions({ event, results });

  // findResult orders by sourced_at DESC and takes the first row, so the newest
  // attestation is the one grading will read. Everything behind it is history,
  // which is what makes a correction an append rather than an overwrite.
  const effective = resolveSettlement(settlements);

  const ordered = [...results].sort((a, b) =>
    String(b.sourced_at ?? '').localeCompare(String(a.sourced_at ?? '')),
  );
  const latest = ordered[0] ?? null;

  return {
    pickId: pick.id,
    capperId: pick.capper_id ?? null,
    sport: readString(metadata, 'sport') ?? pick.sport_id ?? null,
    market: canonicalMarketKey(pick),
    selection: pick.selection,
    line: pick.line ?? null,
    odds: pick.odds ?? null,
    stakeUnits: pick.stake_units ?? null,
    status: pick.status,
    createdAt: pick.created_at,
    eventName: readString(metadata, 'eventName'),
    preconditions,
    firstBlocker: firstBlockerOf(preconditions),
    resultProvenance: {
      class: classifyResultProvenance(latest?.source ?? null),
      source: latest?.source ?? null,
      sourcedAt: latest?.sourced_at ?? null,
      attestationDepth: ordered.length,
      supersededSources: ordered
        .slice(1)
        .map((row) => row.source)
        .filter((source): source is string => typeof source === 'string'),
    },
    settlement: effective,
    delivery,
    deliveryClean: Object.values(delivery).every((count) => count === 0),
  };
}

export { DELIVERY_BEARING_TABLES, DEFAULT_PROJECT_REF };

interface CliOptions {
  url: string;
  key: string;
  projectRef: string;
  pickId: string | null;
}

export function parseCli(
  argv: readonly string[],
  environment: NodeJS.ProcessEnv,
): CliOptions {
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg?.startsWith('--')) continue;
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`missing value for ${arg}`);
    }
    flags.set(arg.slice(2), value);
    index += 1;
  }

  const url =
    flags.get('url') ?? environment['TRACK_ONLY_REPORT_SUPABASE_URL'] ?? '';
  const key =
    flags.get('read-key') ?? environment['TRACK_ONLY_REPORT_READ_KEY'] ?? '';
  const projectRef = flags.get('project-ref') ?? DEFAULT_PROJECT_REF;
  if (!url || !key) {
    throw new Error(
      'TRACK_ONLY_REPORT_SUPABASE_URL and TRACK_ONLY_REPORT_READ_KEY (or --url/--read-key) are required',
    );
  }
  const parsed = new URL(url);
  if (parsed.hostname !== `${projectRef}.supabase.co`) {
    throw new Error(
      `refusing unexpected target ${parsed.hostname}; expected ${projectRef}.supabase.co`,
    );
  }
  return { url, key, projectRef, pickId: flags.get('pick') ?? null };
}

async function loadContexts(
  client: ReadOnlyPostgrestClient,
  pickId: string | null,
): Promise<LoadedPickContext[]> {
  const pickFilters: Record<string, string> = pickId
    ? { id: `eq.${pickId}` }
    : { 'metadata->>distributionMode': 'eq.track-only' };

  const picks = await client.read<ObservedPickRow>({
    table: 'picks',
    select: PICK_SELECT,
    filters: pickFilters,
    order: 'created_at.desc',
  });

  const contexts: LoadedPickContext[] = [];
  for (const pick of picks.rows) {
    const metadata = asRecord(pick.metadata);
    const eventName = readString(metadata, 'eventName');
    let event: ObservedEventRow | null = null;
    if (eventName) {
      const events = await client.read<ObservedEventRow>({
        table: 'events',
        select: EVENT_SELECT,
        filters: { event_name: `eq.${eventName}` },
        order: 'created_at.desc',
        limit: 1,
      });
      event = events.rows[0] ?? null;
    }

    const results = event
      ? (
          await client.read<GameResultRow>({
            table: 'game_results',
            select:
              'id,event_id,participant_id,market_key,actual_value,source,sourced_at',
            filters: { event_id: `eq.${event.id}` },
            order: 'sourced_at.desc',
          })
        ).rows
      : [];

    const settlements = await client.read<SettlementRow>({
      table: 'settlement_records',
      select: '*',
      filters: { pick_id: `eq.${pick.id}` },
      order: 'settled_at.desc',
    });

    const delivery: Record<string, number> = {};
    for (const table of DELIVERY_BEARING_TABLES) {
      const response = await client.read({
        table,
        select: 'pick_id',
        filters: { pick_id: `eq.${pick.id}` },
        exactCount: true,
        head: true,
      });
      delivery[table] = response.count ?? 0;
    }

    contexts.push({
      pick,
      event,
      results,
      settlements: settlements.rows,
      delivery,
    });
  }

  return contexts;
}

export async function runTrackOnlyReport(
  options: CliOptions,
): Promise<TrackOnlyReport> {
  const client = new ReadOnlyPostgrestClient(options.url, options.key);
  const contexts = await loadContexts(client, options.pickId);
  const picks = contexts.map(buildPickReport);
  return {
    projectRef: options.projectRef,
    generatedAt: new Date().toISOString(),
    cohortSize: contexts.length,
    picks,
    transportEvidence: client.transportEvidence(),
    // Built from `picks`, not from a second read: an aggregate that queries
    // separately can disagree with the rows printed next to it, and the
    // disagreement is invisible to whoever reads only the total.
    stats: computeTrackOnlyStats(picks.map(toStatsInput)),
    statsByCapper: computeTrackOnlyStatsByCapper(picks.map(toStatsInput)),
    coverage: computeTrackOnlyCoverage(picks),
  };
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2), process.env);
  const report = await runTrackOnlyReport(options);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

const entrypoint = process.argv[1]
  ? pathToFileURL(process.argv[1]).href
  : null;
if (entrypoint === import.meta.url) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
