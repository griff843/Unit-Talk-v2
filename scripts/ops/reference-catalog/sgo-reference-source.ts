import fs from 'node:fs';
import path from 'node:path';
import { fetchSGOAccountUsage } from '../../../apps/ingestor/src/sgo-fetcher.js';
import {
  authorizeSgoRequest,
  SgoBudgetError,
  type SgoUsageBudget,
} from '../../../apps/ingestor/src/sgo-usage-budget.js';
import {
  readsRoster,
  type ProviderPlayer,
  type ProviderSnapshot,
  type ProviderTeam,
  type ScopeKey,
  type SnapshotScope,
} from './types.js';

export const SGO_API_ORIGIN = 'https://api.sportsgameodds.com';
/** SGO allows 250 on /teams and /players (its pagination guide, read 2026-12-27). A smaller page reserves less budget per request. */
export const REFERENCE_PAGE_LIMIT = 100;
/** /sports and /leagues do not page, so the budget reserves this many objects up front. */
export const UNPAGED_RESERVE = 200;
const MAX_PAGES_PER_SCOPE = 50;

/** Names that must not be loaded with the trial key. A pull needs one key and no database. */
const FORBIDDEN_ENV = [
  'SGO_API_KEY_FALLBACK',
  'SGO_API_KEYS',
  'ODDS_API_KEY',
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'DATABASE_URL',
] as const;

/**
 * Checks the process environment only. It deliberately does not call loadEnvironment(),
 * which also collects SGO keys from .env and local.env and tries those first.
 * Never returns or prints a value.
 */
export function checkIsolatedEnvironment(env: NodeJS.ProcessEnv): string[] {
  const problems: string[] = [];
  if (!env.SGO_API_KEY?.trim()) problems.push('SGO_API_KEY is not set');
  for (const name of FORBIDDEN_ENV) {
    if (env[name]?.trim()) problems.push(`${name} must not be set for a trial pull`);
  }
  return problems;
}

/** Sends the key as a header, so it is in no URL, log line or error message. */
export function keyInHeader(
  apiKey: string,
  origin: string,
  fetchImpl: typeof fetch,
): typeof fetch {
  return (input, init) => {
    const url = new URL(String(input));
    url.searchParams.delete('apiKey');
    const target = new URL(url.pathname + url.search, origin);
    const headers = new Headers(init?.headers);
    headers.set('x-api-key', apiKey);
    return fetchImpl(target.toString(), {
      ...init,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  };
}

export interface PullOptions {
  apiKey: string;
  budget: SgoUsageBudget;
  sgoLeagues: string[];
  /** Hard ceiling on objects for this run, on top of the account budget. */
  maxObjects: number;
  outDir: string;
  origin?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  log?: (line: string) => void;
}

interface Manifest {
  observedAt: string;
  sgoLeagues: string[];
  scopes: SnapshotScope[];
}

/**
 * Read sports, leagues, teams and each team's players into `outDir`. Finished scopes are
 * kept, so running again with the same folder continues without paying for them twice.
 */
export async function pullReferenceSnapshot(options: PullOptions): Promise<ProviderSnapshot> {
  const log = options.log ?? (() => undefined);
  const send = keyInHeader(
    options.apiKey,
    options.origin ?? SGO_API_ORIGIN,
    options.fetchImpl ?? fetch,
  );
  const manifestFile = path.join(options.outDir, 'manifest.json');
  fs.mkdirSync(options.outDir, { recursive: true });
  const manifest: Manifest = fs.existsSync(manifestFile)
    ? (JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as Manifest)
    : {
        observedAt: (options.now?.() ?? new Date()).toISOString(),
        sgoLeagues: options.sgoLeagues,
        scopes: [],
      };
  if (manifest.sgoLeagues.join() !== options.sgoLeagues.join()) {
    throw new Error(`this folder holds a pull of ${manifest.sgoLeagues.join()}; use a new folder`);
  }
  const saveManifest = () => fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  saveManifest();

  const { budget } = options;
  let gate = await budget.gate();
  if (gate.action === 'run') {
    const usage = await fetchSGOAccountUsage(options.apiKey, send, budget);
    gate = await budget.recordAccountUsage(usage.raw);
  }
  if (gate.action !== 'run') throw new Error(`pull refused before any data request: ${gate.reason}`);

  let spent = 0;
  let failuresInARow = 0;
  const readScope = async (
    key: ScopeKey,
    endpoint: string,
    params: Record<string, string>,
    /** For a paged read, what was asked for, and the share of rows that may name something else. */
    only: { field: string; value: string; othersAllowed: number } | null,
  ): Promise<unknown[]> => {
    const file = path.join(options.outDir, `${key.replace(/[^A-Za-z0-9]+/g, '_')}.json`);
    const previous = manifest.scopes.find((scope) => scope.key === key);
    if (previous?.complete) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown[];
      // An empty answer may have been a bad moment, and asking again costs one object.
      if (saved.length > 0) return saved;
    }
    const paged = only !== null;

    const scope: SnapshotScope = { key, complete: false, pages: 0, objects: 0, problem: null };
    manifest.scopes = [...manifest.scopes.filter((entry) => entry.key !== key), scope];
    const rows: unknown[] = [];
    const cursors = new Set<string>();
    let cursor: string | null = null;
    try {
      for (;;) {
        const reserve = paged ? REFERENCE_PAGE_LIMIT : UNPAGED_RESERVE;
        if (spent + reserve > options.maxObjects) {
          throw new Error(`run ceiling: ${spent} of ${options.maxObjects} objects used`);
        }
        if (scope.pages >= MAX_PAGES_PER_SCOPE) {
          throw new Error(`more than ${MAX_PAGES_PER_SCOPE} pages`);
        }
        const url = new URL(`/v2/${endpoint}`, SGO_API_ORIGIN);
        for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
        if (paged) url.searchParams.set('limit', String(REFERENCE_PAGE_LIMIT));
        if (cursor) url.searchParams.set('cursor', cursor);

        const settle = await authorizeSgoRequest({
          budget,
          fetchImpl: send,
          objects: reserve,
          pace: {},
        });
        const response = await send(url);
        if (response.status === 429) await budget.backOff(retryAfterMs(response.headers));
        if (response.status === 401 || response.status === 403) {
          await budget.refused(`${endpoint} ${response.status}`);
        }
        if (!response.ok) throw new Error(`${endpoint} answered ${response.status}`);

        const body = (await response.json()) as {
          success?: boolean;
          data?: unknown;
          nextCursor?: string | null;
          notice?: string;
        };
        // SGO's /teams and /players always say so; /sports and /leagues document no such field.
        if (paged ? body.success !== true : body.success === false) throw new Error(`${endpoint} did not report success`);
        if (!Array.isArray(body.data)) throw new Error(`${endpoint} answered without a data array`);
        // Every answer costs at least one object, even an empty one.
        const cost = Math.max(1, body.data.length);
        settle(cost);
        spent += cost;
        scope.pages += 1;
        scope.objects += cost;
        rows.push(...body.data);
        if (body.notice) throw new Error(`provider withheld rows: ${body.notice}`);

        // The end is no cursor, or a successful page without rows. A 404 is an error on any page.
        cursor = paged && body.data.length > 0 ? (body.nextCursor ?? null) : null;
        if (!cursor) break;
        if (cursors.has(cursor)) throw new Error('provider repeated a page cursor');
        cursors.add(cursor);
      }
      if (only) {
        scope.others = rows.filter((row) => (text(record(row)[only.field]) ?? only.value) !== only.value).length;
        if (scope.others > rows.length * only.othersAllowed) {
          throw new Error(`the provider ignored the filter: ${scope.others} of ${rows.length} rows are not ${only.field} ${only.value}`);
        }
      }
      scope.complete = true;
      failuresInARow = 0;
    } catch (error) {
      scope.problem = error instanceof Error ? error.message : String(error);
      log(`${key}: incomplete, ${scope.problem}`);
      failuresInARow += 1;
      if (error instanceof SgoBudgetError || budget.stopped || failuresInARow >= 3) throw error;
    } finally {
      fs.writeFileSync(file, JSON.stringify(rows));
      saveManifest();
    }
    return rows;
  };

  try {
    await readScope('sports', 'sports', {}, null);
    await readScope('leagues', 'leagues', {}, null);
    for (const league of options.sgoLeagues) {
      const teams = (await readScope(`teams:${league}`, 'teams', { leagueID: league }, { field: 'leagueID', value: league, othersAllowed: 0 }))
        .map(readTeam)
        .filter((team): team is ProviderTeam => team !== null)
        .sort((left, right) => left.teamID.localeCompare(right.teamID));
      // SGO's REST /players filters by team, event or player only, never by league, so it is read team by team.
      // SGO does not say it lists only current players, so a few who name another team are kept and counted.
      const wanted = teams.filter((team) => readsRoster(league, team.teamID));
      for (const team of wanted) {
        await readScope(`players:${team.teamID}`, 'players', { teamID: team.teamID }, { field: 'teamID', value: team.teamID, othersAllowed: 0.5 });
      }
      log(`${league}: ${wanted.length} of ${teams.length} teams read, ${spent} objects used in this run`);
    }
  } catch (error) {
    log(`pull stopped: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await budget.renew();
  }
  return loadSnapshot(options.outDir);
}

/** Rebuild a snapshot from a pulled folder. Needs no key and sends nothing. */
export function loadSnapshot(dir: string): ProviderSnapshot {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
  const rows = (prefix: string) =>
    manifest.scopes
      .filter((scope) => scope.key === prefix || scope.key.startsWith(`${prefix}:`))
      .flatMap(
        (scope) =>
          JSON.parse(
            fs.readFileSync(
              path.join(dir, `${scope.key.replace(/[^A-Za-z0-9]+/g, '_')}.json`),
              'utf8',
            ),
          ) as unknown[],
      );
  const present = <T>(value: T | null): value is T => value !== null;
  const teamRows = rows('teams');
  const playerRows = rows('players');
  const teams = teamRows.map(readTeam).filter(present);
  const players = playerRows.map(readPlayer).filter(present);
  return {
    provider: 'sgo',
    observedAt: manifest.observedAt,
    scopes: manifest.scopes,
    sports: rows('sports').flatMap((row) => {
      const sportID = text(record(row).sportID);
      return sportID ? [{ sportID, name: text(record(row).name) ?? sportID }] : [];
    }),
    leagues: rows('leagues').flatMap((row) => {
      const entry = record(row);
      const leagueID = text(entry.leagueID);
      if (!leagueID) return [];
      return [
        {
          leagueID,
          sportID: text(entry.sportID) ?? '',
          name: text(entry.name) ?? leagueID,
          enabled: entry.enabled !== false,
        },
      ];
    }),
    teams,
    players,
    unreadableRows: teamRows.length + playerRows.length - teams.length - players.length,
  };
}

function readTeam(row: unknown): ProviderTeam | null {
  const entry = record(row);
  const teamID = text(entry.teamID);
  const leagueID = text(entry.leagueID);
  if (!teamID || !leagueID) return null;
  const names = record(entry.names);
  return {
    teamID,
    leagueID,
    names: {
      ...(text(names.long) ? { long: text(names.long) as string } : {}),
      ...(text(names.medium) ? { medium: text(names.medium) as string } : {}),
      ...(text(names.short) ? { short: text(names.short) as string } : {}),
    },
    aliases: strings(entry.aliases),
  };
}

function readPlayer(row: unknown): ProviderPlayer | null {
  const entry = record(row);
  const playerID = text(entry.playerID);
  const names = record(entry.names);
  const displayName =
    text(names.display) ??
    ([text(names.firstName), text(names.lastName)].filter(Boolean).join(' ') || null);
  if (!playerID || !displayName) return null;
  const jersey = entry.jerseyNumber;
  return {
    playerID,
    leagueID: text(entry.leagueID),
    teamID: text(entry.teamID),
    displayName,
    position: text(entry.position),
    jerseyNumber: typeof jersey === 'number' ? String(jersey) : text(jersey),
    aliases: strings(entry.aliases),
  };
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(text).filter((entry): entry is string => !!entry) : [];
}

function retryAfterMs(headers: Headers): number | null {
  const seconds = Number.parseFloat(headers.get('retry-after') ?? '');
  return Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : null;
}
