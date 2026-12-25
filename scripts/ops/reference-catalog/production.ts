import { createDatabaseClientFromConnection, type DatabaseConnectionConfig, type UnitTalkSupabaseClient } from '../../../packages/db/src/client.js';
import type { Journal, RollbackResult } from './importer.js';
import type { CatalogPlan } from './planner.js';
import type { CatalogBaseline } from './types.js';

/** The one project a production load may reach. */
export const PRODUCTION_URL = 'https://zfzdnfwdarxucxtaojxm.supabase.co';
/** The leagues the owner approved for a one-time load on 2026-12-25. Adding one is a reviewed change. */
export const APPROVED_SPORTS: readonly string[] = ['NBA', 'NFL', 'NHL', 'MLB'];
const PAGE = 1000;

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
  const all = async <T>(table: string, columns: string, types?: string[]): Promise<T[]> => {
    const rows: T[] = [];
    for (;;) {
      let query = client.from(table).select(columns).order('id');
      if (types) query = query.in('participant_type', types);
      const { data, error } = await query.range(rows.length, rows.length + PAGE - 1);
      if (error) throw new Error(`could not read ${table}: ${error.message}`);
      rows.push(...((data ?? []) as T[]));
      if ((data ?? []).length < PAGE) return rows;
    }
  };
  return {
    exportedAt: now.toISOString(),
    sports: await all('sports', 'id,display_name'),
    leagues: await all('leagues', 'id,sport_id,display_name'),
    participants: await all('participants', 'id,external_id,participant_type,sport,league,display_name,metadata', ['team', 'player']),
  };
}

/** Refuses a plan that is not a full read of exactly the approved leagues, or that is unexpectedly large. */
export function checkProductionPlan(plan: CatalogPlan): void {
  const problems = [
    ...new Set(plan.changes.filter((change) => !APPROVED_SPORTS.includes(change.sport)).map((change) => `${change.sport} is not approved for production`)),
    ...APPROVED_SPORTS.flatMap((sport) => {
      const row = plan.coverage.find((entry) => entry.sport === sport);
      return row?.read === 'complete' ? [] : [`${sport} rosters were not all read (${row?.read ?? 'missing'})`];
    }),
    ...plan.held.map((entry) => `held: ${entry.reason}`),
    ...(plan.changes.length > 10_000 ? [`${plan.changes.length} changes is more than a one-time load should need`] : []),
  ];
  if (problems.length > 0) throw new Error(`refused for production:\n- ${problems.join('\n- ')}`);
}

/**
 * Undo in production. Changed players get back the keys the import owned, each only while the row
 * is exactly as it was just read. Players the import created are left in place and counted:
 * removing catalog rows from production is the owner's decision.
 */
export async function rollbackProduction(client: UnitTalkSupabaseClient, journal: Journal): Promise<RollbackResult> {
  const result: RollbackResult = { restored: 0, removed: 0, kept: [], createdLeft: 0 };
  for (const entry of journal.rows) {
    if (entry.id === null) {
      const { data, error } = await client.from('participants').select('id').eq('external_id', entry.externalId).maybeSingle();
      if (error) throw new Error(`could not read ${entry.externalId}: ${error.message}`);
      if (data) result.createdLeft = (result.createdLeft ?? 0) + 1;
      continue;
    }
    const { data: row, error } = await client.from('participants').select('id,external_id,metadata,updated_at').eq('id', entry.id).maybeSingle();
    if (error) throw new Error(`could not read ${entry.externalId}: ${error.message}`);
    const metadata = (row?.metadata ?? {}) as Metadata;
    const keys = Object.keys(entry.after);
    const same = (wanted: Metadata) => keys.every((key) => key in metadata === key in wanted && stable(metadata[key]) === stable(wanted[key]));
    if (row && same(entry.before ?? {})) continue; // Never reached by the import.
    if (!row || row.external_id !== entry.externalId || !same(entry.after)) {
      result.kept.push(entry.externalId);
      continue;
    }
    const restored = { ...Object.fromEntries(Object.entries(metadata).filter(([key]) => !keys.includes(key))), ...entry.before };
    const { data: saved, error: failed } = await client
      .from('participants')
      .update({ metadata: restored, updated_at: new Date().toISOString() })
      .eq('id', entry.id)
      .eq('updated_at', row.updated_at)
      .select('id');
    if (failed) throw new Error(`could not restore ${entry.externalId}: ${failed.message}`);
    if (saved?.length === 1) result.restored += 1;
    else result.kept.push(entry.externalId);
  }
  return result;
}

const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)))
      : entry) ?? 'undefined';
