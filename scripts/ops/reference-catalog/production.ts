import { createDatabaseClientFromConnection, type DatabaseConnectionConfig, type UnitTalkSupabaseClient } from '../../../packages/db/src/client.js';
import { journalRow, type Journal, type JournalRow, type RollbackResult } from './importer.js';
import { hashOf, rosterProblems, type CatalogPlan } from './planner.js';
import { ROSTER_RULES, type CatalogBaseline } from './types.js';

/** The one project a production load may reach. */
export const PRODUCTION_URL = 'https://zfzdnfwdarxucxtaojxm.supabase.co';
/**
 * What one production load may cover, exactly as the workflow offers it, and the most changes it
 * should need. Being listed here starts nothing: every load, and every college read, still needs
 * the owner's own yes. Adding one is a reviewed change.
 */
export const PRODUCTION_LOADS: Readonly<Record<string, number>> = {
  'NBA,NFL,NHL,MLB': 10_000,
  NCAAF: 45_000,
  NCAAB: 15_000,
};
const PAGE = 1000;
const READ_GROUP = 100;
const WRITE_GROUP = 20;

type Metadata = Record<string, unknown>;

/**
 * Production is reachable only from the reviewed workflow on main, started by hand. A laptop, a
 * pull request or a schedule is refused, so the disposable commands stay the only local ones.
 */
export function productionConnection(env: NodeJS.ProcessEnv): DatabaseConnectionConfig {
  const problems = [
    env.GITHUB_ACTIONS === 'true' ? null : 'it is not running in GitHub Actions',
    env.GITHUB_EVENT_NAME === 'workflow_dispatch' ? null : 'it was not started by hand',
    env.GITHUB_REF === 'refs/heads/main' ? null : 'it is not running from main',
    env.SUPABASE_URL?.trim().replace(/\/$/, '') === PRODUCTION_URL ? null : 'SUPABASE_URL is not the production project',
    env.SUPABASE_SERVICE_ROLE_KEY?.trim() ? null : 'SUPABASE_SERVICE_ROLE_KEY is not set',
  ].filter((problem) => problem !== null);
  if (problems.length > 0) throw new Error(`refused: ${problems.join('; ')}`);
  return { url: PRODUCTION_URL, key: (env.SUPABASE_SERVICE_ROLE_KEY as string).trim(), role: 'service_role' };
}

export const productionClient = (env: NodeJS.ProcessEnv): UnitTalkSupabaseClient =>
  createDatabaseClientFromConnection(productionConnection(env));

/** The same read as export-baseline.sql, through the API, because no writable Postgres login is used. */
export async function exportProductionBaseline(client: UnitTalkSupabaseClient, now = new Date()): Promise<CatalogBaseline> {
  // Pages follow the last id read. Counting rows instead would skip one when a player is added meanwhile.
  const all = async <T extends { id: string }>(table: string, columns: string, types?: string[]): Promise<T[]> => {
    const rows: T[] = [];
    for (;;) {
      let query = client.from(table).select(columns).order('id').limit(PAGE);
      if (types) query = query.in('participant_type', types);
      const last = rows.at(-1);
      if (last) query = query.gt('id', last.id);
      const { data, error } = await query;
      if (error) throw new Error(`could not read ${table}: ${error.message}`);
      const page = (data ?? []) as unknown as T[];
      if (page.length === 0) return rows;
      rows.push(...page);
    }
  };
  return {
    exportedAt: now.toISOString(),
    sports: await all('sports', 'id,display_name'),
    leagues: await all('leagues', 'id,sport_id,display_name'),
    participants: await all('participants', 'id,external_id,participant_type,sport,league,display_name,metadata', ['team', 'player']),
  };
}

/** Which of these participants the collector has linked to a game on or after `since` (a date). */
export async function playedSince(client: UnitTalkSupabaseClient, participantIds: string[], since: string): Promise<ReadonlySet<string>> {
  const found = new Set<string>();
  // One id at a time: a group of regulars has more games than one page returns.
  for (let i = 0; i < participantIds.length; i += WRITE_GROUP) {
    await Promise.all(
      participantIds.slice(i, i + WRITE_GROUP).map(async (id) => {
        const { data, error } = await client
          .from('event_participants')
          .select('participant_id,events!inner(event_date)')
          .eq('participant_id', id)
          .gte('events.event_date', since)
          .limit(1);
        if (error) throw new Error(`could not read recent games: ${error.message}`);
        if ((data ?? []).length > 0) found.add(id);
      }),
    );
  }
  return found;
}

function loadOf(leagues: string): { sports: string[]; maxChanges: number } {
  const maxChanges = Object.hasOwn(PRODUCTION_LOADS, leagues) ? PRODUCTION_LOADS[leagues] : undefined;
  if (maxChanges === undefined) throw new Error(`refused for production: ${leagues} is not one of ${Object.keys(PRODUCTION_LOADS).join(' | ')}`);
  return { sports: leagues.split(','), maxChanges };
}

/** Checks every team again from the plan's own counts, rather than trusting its word "complete". */
const unreadRosters = (plan: CatalogPlan, sports: string[]): string[] =>
  sports.flatMap((sport) => {
    const row = plan.coverage.find((entry) => entry.sport === sport);
    const rule = ROSTER_RULES[sport];
    if (!row || !rule) return [`${sport} rosters were not all read (missing)`];
    return [
      ...(row.read === 'complete' ? [] : [`${sport} rosters were not all read (${row.read})`]),
      ...rosterProblems(row.teams ?? [], rule).map((problem) => `${sport}: ${problem}`),
    ];
  });

const otherSports = (plan: CatalogPlan, sports: string[]): string[] => [
  ...new Set(plan.changes.filter((change) => !sports.includes(change.sport)).map((change) => `${change.sport} is not in this load`)),
];

/** Refuses a plan that is not a full read of exactly the leagues this load names, or that is unexpectedly large. */
export function checkProductionPlan(plan: CatalogPlan, leagues: string): void {
  const { sports, maxChanges } = loadOf(leagues);
  const problems = [
    ...otherSports(plan, sports),
    ...unreadRosters(plan, sports),
    ...plan.held.map((entry) => `held: ${entry.reason}`),
    ...(plan.changes.length > maxChanges ? [`${plan.changes.length} changes is more than a one-time load should need`] : []),
  ];
  if (problems.length > 0) throw new Error(`refused for production:\n- ${problems.join('\n- ')}`);
}

/** An undo may only touch the leagues the run is named after, because that name is what gets approved. */
export function checkUndoLeagues(plan: CatalogPlan, leagues: string): void {
  const problems = otherSports(plan, loadOf(leagues).sports);
  if (problems.length > 0) throw new Error(`refused for production:\n- ${problems.join('\n- ')}`);
}

/**
 * What an import of this plan may have changed, rebuilt from the plan run's own files, so the undo
 * does not depend on a runner that may have died. It also names the players the import skipped. The
 * undo leaves those alone: a new team carries the import's own stamp, and details without a team are
 * undone only while the player is still on the team they were planned for.
 */
export function journalFromPlan(baseline: CatalogBaseline, plan: CatalogPlan, expectedPlanId: string): Journal {
  if (plan.planId !== hashOf(plan.changes) || plan.planId !== expectedPlanId) {
    throw new Error(`refused: this plan is ${hashOf(plan.changes)}, not ${expectedPlanId}`);
  }
  const stored = new Map(baseline.participants.map((row) => [row.id, row]));
  return {
    planId: plan.planId,
    startedAt: plan.observedAt,
    rows: plan.changes.map((change) => {
      const row = change.participantId === null ? null : stored.get(change.participantId);
      if (row === undefined) throw new Error(`refused: ${change.input.externalId} is not in the baseline`);
      return journalRow(change.input, row ? { id: row.id, metadata: row.metadata ?? {} } : null);
    }),
  };
}

/**
 * Undo in production. Changed players get back the keys the import owned, each only while the row
 * is exactly as it was just read. Players the import created are left in place and counted:
 * removing catalog rows from production is the owner's decision. Repeating an undo is safe.
 */
export async function rollbackProduction(client: UnitTalkSupabaseClient, journal: Journal): Promise<RollbackResult> {
  const result: RollbackResult = { restored: 0, removed: 0, kept: [], createdLeft: 0 };
  for (let start = 0; start < journal.rows.length; start += READ_GROUP) {
    const group = journal.rows.slice(start, start + READ_GROUP);
    const { data, error } = await client
      .from('participants')
      .select('id,external_id,metadata,updated_at')
      .in('external_id', group.map((entry) => entry.externalId));
    if (error) throw new Error(`could not read participants: ${error.message}`);
    const stored = new Map((data ?? []).map((row) => [row.external_id, row]));
    for (let i = 0; i < group.length; i += WRITE_GROUP) {
      const outcomes = await Promise.allSettled(
        group.slice(i, i + WRITE_GROUP).map((entry) => restore(client, entry, stored.get(entry.externalId))),
      );
      outcomes.forEach((outcome, index) => {
        if (outcome.status === 'rejected') return;
        if (outcome.value === 'restored') result.restored += 1;
        if (outcome.value === 'created') result.createdLeft = (result.createdLeft ?? 0) + 1;
        if (outcome.value === 'kept') result.kept.push((group[i + index] as JournalRow).externalId);
      });
      const failed = outcomes.find((outcome) => outcome.status === 'rejected');
      if (failed) throw new Error(`undo stopped after ${result.restored} restored; run it again: ${String(failed.reason)}`);
    }
  }
  return result;
}

type StoredRow = { id: string; metadata: unknown; updated_at: string };

async function restore(client: UnitTalkSupabaseClient, entry: JournalRow, row: StoredRow | undefined) {
  if (entry.id === null) return row ? 'created' : 'unreached';
  const metadata = (row?.metadata ?? {}) as Metadata;
  const keys = Object.keys(entry.after);
  const same = (wanted: Metadata) => keys.every((key) => key in metadata === key in wanted && stable(metadata[key]) === stable(wanted[key]));
  if (!row || row.id !== entry.id) return 'kept';
  if (same(entry.before ?? {})) return 'unreached';
  if (!same(entry.after)) return 'kept';
  if ('detailsOfTeam' in entry && (metadata.team_external_id ?? null) !== entry.detailsOfTeam) return 'kept';
  const restored = { ...Object.fromEntries(Object.entries(metadata).filter(([key]) => !keys.includes(key))), ...entry.before };
  const { data: saved, error } = await client
    .from('participants')
    .update({ metadata: restored as never, updated_at: new Date().toISOString() })
    .eq('id', entry.id)
    .eq('updated_at', row.updated_at)
    .select('id');
  if (error) throw new Error(`could not restore ${entry.externalId}: ${error.message}`);
  return saved?.length === 1 ? 'restored' : 'kept';
}

/** The run's log is public, so it names only a few of the players an undo left alone. */
export const summarizeUndo = (result: RollbackResult) => ({ ...result, kept: result.kept.length, keptExamples: result.kept.slice(0, 10) });

const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)))
      : entry) ?? 'undefined';
