import fs from 'node:fs';
import path from 'node:path';
import type { ParticipantRepository, ParticipantUpsertInput } from '../../../packages/db/src/repositories.js';
import type { ParticipantRow } from '../../../packages/db/src/types.js';
import type { DisposableDatabase } from './disposable-db.js';
import { hashOf, type CatalogPlan, type PlannedChange } from './planner.js';
import type { CatalogBaseline, CatalogParticipant } from './types.js';

export const BATCH_SIZE = 200;
/** Rosters move daily, so older provider data must be pulled again rather than imported. */
export const MAX_DATA_AGE_HOURS = 24;
/**
 * The live collector adds and moves a few players while a plan waits for its review. Those keep what
 * is stored now. More than this many means something else changed the catalog, so nothing is written.
 */
export const MAX_SKIPPED = 50;
const CREATED_SINCE = 'it was created by something else';
const CHANGED_SINCE = 'its team or details changed';
/**
 * SGO's rosters can lag weeks behind a trade: on 2026-12-31 they still named the old team of players
 * who had moved in December and played for the new one. So a recent game outranks them.
 */
const PLAYED_RECENTLY = 'a recent game has this player on the stored team, so a person decides';
/** How far before the roster read a game counts as recent. Games already scheduled count too. */
export const RECENT_GAME_DAYS = 14;
const SINCE: ReadonlySet<string> = new Set([CREATED_SINCE, CHANGED_SINCE]);
const MAY_DIFFER: ReadonlySet<string> = new Set(['pending', ...SINCE]);
const WRITE_ATTEMPTS = 3;

type Participants = Pick<ParticipantRepository, 'listByExternalIds' | 'upsertManyByExternalId'>;
type Metadata = Record<string, unknown>;

export interface JournalRow {
  externalId: string;
  /** Null for a player the import creates. */
  id: string | null;
  /** The owned keys as they were stored. A key that was absent is absent here. */
  before: Metadata | null;
  after: Metadata;
  /** Set when the import writes details but no team: the team those details belong to. */
  detailsOfTeam?: unknown;
}

export interface Journal {
  planId: string;
  startedAt: string;
  rows: JournalRow[];
}

export interface ImportResult {
  planId: string;
  written: number;
  alreadyApplied: number;
  /** Planned players left as stored, because they were added or changed after the plan was made. */
  skipped: Array<{ externalId: string; reason: string }>;
  /** Written, then moved to another team by someone else before the final check. Left that way. */
  overwritten: string[];
  journal: string | null;
}

export interface ImportOptions {
  baseline: CatalogBaseline;
  plan: CatalogPlan;
  /** The plan id a person reviewed. */
  expectedPlanId: string;
  participants: Participants;
  rollback: (journal: Journal) => RollbackResult | Promise<RollbackResult>;
  /** Which of these participants are in a game on or after `since`. */
  playedSince: (participantIds: string[], since: string) => Promise<ReadonlySet<string>>;
  journalDir: string;
  now?: Date;
}

/**
 * Apply one reviewed plan through the existing participant upsert. Every row is checked before
 * the first write and again as it is written, and any failure puts back what was written. A player
 * someone else added or changed since the plan, or moved again right after it was written, is left
 * alone and reported, up to MAX_SKIPPED of them.
 * Rows already in their planned state are not written again, so a repeat run writes nothing. A
 * resumed import carries the earlier run's undo rows over, so one journal undoes the whole plan.
 */
export async function importPlan(options: ImportOptions): Promise<ImportResult> {
  const { plan, participants } = options;
  const now = options.now ?? new Date();
  if (plan.planId !== hashOf(plan.changes) || plan.planId !== options.expectedPlanId) {
    throw new Error(`refused: this plan is ${hashOf(plan.changes)}, not the reviewed ${options.expectedPlanId}`);
  }
  const ageHours = (now.getTime() - Date.parse(plan.observedAt)) / 3_600_000;
  if (!(ageHours >= -0.1 && ageHours <= MAX_DATA_AGE_HOURS)) {
    throw new Error(`refused: the provider data was read ${plan.observedAt}, outside the last ${MAX_DATA_AGE_HOURS} hours. Pull and plan again`);
  }

  const inputs = plan.changes.map((change) => change.input);
  const stored = await load(participants, inputs);
  const planned = new Map(options.baseline.participants.map((row) => [row.id, row]));
  const problems = await unknownTeams(participants, inputs);
  const moving = plan.changes.filter((change) => change.kind === 'transfer').flatMap((change) => change.participantId ?? []);
  const since = new Date(Date.parse(plan.observedAt) - RECENT_GAME_DAYS * 86_400_000).toISOString().slice(0, 10);
  const inGames = await options.playedSince(moving, since);
  const pending: PlannedChange[] = [];
  const applied: string[] = [];
  const skipped: ImportResult['skipped'] = [];
  for (const change of plan.changes) {
    const row = stored.get(change.input.externalId) ?? null;
    const reason = stateOf(change, row, change.participantId ? planned.get(change.participantId) : undefined);
    if (reason === 'pending' && change.kind === 'transfer' && inGames.has(change.participantId ?? '')) {
      skipped.push({ externalId: change.input.externalId, reason: PLAYED_RECENTLY });
    } else if (reason === 'pending') pending.push(change);
    else if (reason === 'applied') applied.push(change.input.externalId);
    else if (SINCE.has(reason)) skipped.push({ externalId: change.input.externalId, reason });
    else problems.push(`${change.input.externalId}: ${reason}`);
  }
  if (skipped.length > MAX_SKIPPED) problems.push(...skipped.map((entry) => `${entry.externalId}: ${entry.reason}`));
  if (problems.length > 0) {
    throw new Error(`refused: the catalog changed after the plan was made. Export and plan again\n- ${problems.slice(0, 10).join('\n- ')}${problems.length > 10 ? `\n- ${problems.length - 10} more` : ''}`);
  }
  const alreadyApplied = applied.length;
  const waiting = new Set(pending.map((change) => change.input.externalId));
  const left = new Set(skipped.map((entry) => entry.externalId));
  const earlier = earlierJournals(options.journalDir, plan.planId);
  if (pending.length === 0) {
    return { planId: plan.planId, written: 0, alreadyApplied, skipped, overwritten: [], journal: earlier[0]?.file ?? null };
  }
  // Every journal covers its whole plan, so only the newest counts. An older one can belong to an
  // import that was rolled back, and the rows may have changed since.
  const recorded = new Map(earlier[0]?.journal.rows.map((row) => [row.externalId, row]));
  // A player this plan created needs no record: its undo row is the same without one.
  const created = new Set(plan.changes.filter((change) => change.participantId === null).map((change) => change.input.externalId));
  const unrecorded = applied.filter((id) => !recorded.has(id) && !created.has(id));
  if (unrecorded.length > 0) {
    throw new Error(
      `refused: ${unrecorded.length} rows are already in their planned state, but no journal in ${options.journalDir} can undo them. Use the first run's --journal folder, or export and plan again`,
    );
  }

  const journal: Journal = {
    planId: plan.planId,
    startedAt: now.toISOString(),
    rows: plan.changes.filter((change) => !left.has(change.input.externalId)).map((change) => {
      const carried = waiting.has(change.input.externalId) ? undefined : recorded.get(change.input.externalId);
      if (carried) return carried;
      const row = created.has(change.input.externalId) ? undefined : stored.get(change.input.externalId);
      return journalRow(change.input, row ? { id: row.id, metadata: row.metadata as Metadata } : null);
    }),
  };
  // On disk before the first write, so a crash can still be undone.
  fs.mkdirSync(options.journalDir, { recursive: true });
  const file = path.join(options.journalDir, `import-${plan.planId.slice(0, 12)}-${now.getTime()}.json`);
  const handle = fs.openSync(file, 'wx');
  fs.writeSync(handle, JSON.stringify(journal));
  fs.fsyncSync(handle);
  fs.closeSync(handle);

  const written: PlannedChange[] = [];
  const overwritten: string[] = [];
  try {
    // Thousands of rows take a minute, and the collector keeps writing meanwhile. So each batch is
    // read again just before its write, and once more if a player still moved in between.
    for (let i = 0; i < pending.length; i += BATCH_SIZE) {
      const batch = pending.slice(i, i + BATCH_SIZE);
      for (let attempt = 1; ; attempt += 1) {
        const fresh = await load(participants, batch.map((change) => change.input));
        const states = batch.map((change) => {
          const row = fresh.get(change.input.externalId) ?? null;
          return { change, row, state: stateOf(change, row, change.participantId ? planned.get(change.participantId) : undefined) };
        });
        const due = states.filter((entry) => entry.state === 'pending');
        // Only an earlier attempt of this batch can have applied a row that was pending above.
        const bad = states.find((entry) => !MAY_DIFFER.has(entry.state) && !(entry.state === 'applied' && attempt > 1));
        if (bad) throw new Error(`${bad.change.input.externalId}: ${bad.state === 'applied' ? 'something else made the same change' : bad.state}`);
        for (const { change, row } of due) if (row) stored.set(change.input.externalId, row);
        try {
          if (due.length > 0) {
            await participants.upsertManyByExternalId(
              due.map(({ change, row }) => ({ ...change.input, expectedMetadata: row ? reliedOn(row.metadata as Metadata, change.input) : null })),
            );
          }
        } catch (error) {
          if (attempt < WRITE_ATTEMPTS && error instanceof Error && error.message.includes('was not written: it changed')) continue;
          throw error;
        }
        written.push(...states.filter((entry) => !SINCE.has(entry.state)).map((entry) => entry.change));
        skipped.push(...states.filter((entry) => SINCE.has(entry.state)).map((entry) => ({ externalId: entry.change.input.externalId, reason: entry.state })));
        break;
      }
      if (skipped.length > MAX_SKIPPED) throw new Error(`more than ${MAX_SKIPPED} players changed during the import`);
    }
    const after = await load(participants, written.map((change) => change.input));
    const wrong = written.flatMap((change) => {
      const row = after.get(change.input.externalId) ?? null;
      const before = stored.get(change.input.externalId);
      if (stateOf(change, row, undefined) !== 'applied') {
        // SGO's game feed can name another team than its roster, and the collector stores that one.
        const team = ((row?.metadata ?? {}) as Metadata).team_external_id;
        const wanted = change.input.metadata.team_external_id ?? (before?.metadata as Metadata | undefined)?.team_external_id;
        if (typeof team !== 'string' || team === wanted) return [`${change.input.externalId}: not in its planned state`];
        overwritten.push(change.input.externalId);
      }
      if (before && row?.id !== before.id) return [`${change.input.externalId}: its id changed`];
      const lost = Object.keys((before?.metadata ?? {}) as Metadata).filter((key) => !(key in (row?.metadata as Metadata)));
      return lost.length > 0 ? [`${change.input.externalId}: lost ${lost.join(', ')}`] : [];
    });
    if (skipped.length + overwritten.length > MAX_SKIPPED) wrong.push(`more than ${MAX_SKIPPED} players changed during the import`);
    if (wrong.length > 0) throw new Error(`the written rows did not check out\n- ${wrong.slice(0, 10).join('\n- ')}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    let undone: RollbackResult;
    try {
      undone = await options.rollback(journal);
    } catch (undoError) {
      throw new Error(`import failed (${message}) and could not be undone. Run rollback with ${file}`, { cause: undoError });
    }
    throw new Error(
      `import failed and was undone (${undone.restored} restored, ${undone.removed} removed, ${undone.kept.length} kept because they changed or are in use${undone.createdLeft ? `, ${undone.createdLeft} new players left in place` : ''}): ${message}`,
      { cause: error },
    );
  }
  return { planId: plan.planId, written: written.length, alreadyApplied, skipped, overwritten, journal: file };
}

export interface RollbackResult {
  restored: number;
  removed: number;
  /** Rows changed or used since the import. They are left alone. */
  kept: string[];
  /** Production only: players the import created, which an undo never deletes there. */
  createdLeft?: number;
}

/**
 * Undo one import in one transaction. Only the keys the import owned go back, so an injury
 * report that arrived later survives. A created player is removed only while nothing refers to
 * it, because several tables would otherwise lose rows or links with it.
 */
export function rollbackImport(db: Pick<DisposableDatabase, 'psql'>, journal: Journal): RollbackResult {
  const references = db
    .psql(
      `SELECT format('NOT EXISTS (SELECT 1 FROM %s r WHERE r.%I = p.id)', c.conrelid::regclass, a.attname)
       FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
       WHERE c.contype = 'f' AND c.confrelid = 'public.participants'::regclass;`,
    )
    .split('\n')
    .filter(Boolean);
  const rows = JSON.stringify(journal.rows).replaceAll("'", "''");
  return JSON.parse(
    db.psql(`
BEGIN;
SET LOCAL client_min_messages = warning;
LOCK TABLE public.participants IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE undo ON COMMIT DROP AS
  SELECT * FROM jsonb_to_recordset('${rows}'::jsonb) AS x("externalId" text, id uuid, before jsonb, after jsonb);
CREATE TEMP TABLE done ("externalId" text, what text) ON COMMIT DROP;
WITH changed AS (
  UPDATE public.participants p
  SET metadata = (p.metadata - ARRAY(SELECT jsonb_object_keys(u.after))) || u.before
  FROM undo u
  WHERE u.id = p.id AND p.external_id = u."externalId"
    AND (SELECT jsonb_object_agg(k, p.metadata -> k) FROM jsonb_object_keys(u.after) k) = u.after
  RETURNING p.external_id
) INSERT INTO done SELECT external_id, 'restored' FROM changed;
WITH gone AS (
  DELETE FROM public.participants p USING undo u
  WHERE u.id IS NULL AND p.external_id = u."externalId" AND p.metadata = u.after
    AND ${references.length > 0 ? references.join('\n    AND ') : 'true'}
  RETURNING p.external_id
) INSERT INTO done SELECT external_id, 'removed' FROM gone;
SELECT jsonb_build_object(
  'restored', (SELECT count(*) FROM done WHERE what = 'restored'),
  'removed', (SELECT count(*) FROM done WHERE what = 'removed'),
  'kept', (
    SELECT coalesce(jsonb_agg(u."externalId" ORDER BY u."externalId"), '[]')
    FROM undo u JOIN public.participants p ON p.external_id = u."externalId"
    WHERE NOT EXISTS (SELECT 1 FROM done d WHERE d."externalId" = u."externalId")
      -- A row the import never reached is already as it was.
      AND NOT (u.id IS NOT NULL AND (p.metadata - ARRAY(SELECT jsonb_object_keys(u.after))) || u.before = p.metadata)
  )
);
COMMIT;`),
  ) as RollbackResult;
}

/** Undo journals an earlier run of this plan left behind, newest first. */
function earlierJournals(dir: string, planId: string): Array<{ file: string; journal: Journal }> {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith('import-') && name.endsWith('.json'))
    .sort()
    .reverse()
    .flatMap((name) => {
      const file = path.join(dir, name);
      try {
        const journal = JSON.parse(fs.readFileSync(file, 'utf8')) as Journal;
        return journal.planId === planId ? [{ file, journal }] : [];
      } catch {
        // Cut off while being saved, which is before the first write, so there is nothing to undo.
        return [];
      }
    });
}

async function load(participants: Participants, inputs: ParticipantUpsertInput[]) {
  const rows = await participants.listByExternalIds(inputs.map((input) => input.externalId));
  return new Map(rows.map((row) => [row.external_id as string, row]));
}

/** 'pending', 'applied', or the reason the row can no longer be changed as planned. */
function stateOf(change: PlannedChange, row: ParticipantRow | null, planned: CatalogParticipant | undefined): string {
  const { input } = change;
  if (!row) return change.participantId === null ? 'pending' : 'the participant is gone';
  const metadata = (row.metadata ?? {}) as Metadata;
  if (metadata.proofIssue != null) return 'it is a proof fixture';
  const renamed = row.display_name !== input.displayName;
  if (row.participant_type !== input.participantType || row.sport !== input.sport || (renamed && change.participantId !== null)) {
    return 'its name, sport or type changed';
  }
  if (change.participantId !== null && row.id !== change.participantId) return 'its id changed';
  if (!renamed && hashOf(owned(metadata, input)) === hashOf(input.metadata)) return 'applied';
  if (change.participantId === null) return CREATED_SINCE;
  return planned && hashOf(reliedOn(metadata, input)) === hashOf(reliedOn(planned.metadata ?? {}, input))
    ? 'pending'
    : CHANGED_SINCE;
}

/** The keys an import writes, as a row stores them now. */
export const owned = (metadata: Metadata, input: ParticipantUpsertInput): Metadata =>
  Object.fromEntries(Object.keys(input.metadata).flatMap((key) => (key in metadata ? [[key, metadata[key]]] : [])));

export const journalRow = (input: ParticipantUpsertInput, row: { id: string; metadata: Metadata } | null): JournalRow => ({
  externalId: input.externalId,
  id: row?.id ?? null,
  before: row ? owned(row.metadata, input) : null,
  after: input.metadata,
  ...(row && !('team_external_id' in input.metadata) ? { detailsOfTeam: row.metadata.team_external_id ?? null } : {}),
});

/** What must not have changed since the plan. A jersey number is only right on the planned team. */
const reliedOn = (metadata: Metadata, input: ParticipantUpsertInput): Metadata => ({
  ...owned(metadata, input),
  ...('team_external_id' in metadata ? { team_external_id: metadata.team_external_id } : {}),
});

async function unknownTeams(participants: Participants, inputs: ParticipantUpsertInput[]) {
  const wanted = new Map(
    inputs.flatMap((input) => {
      const team = input.metadata.team_external_id;
      return typeof team === 'string' ? [[`${input.sport} ${team}`, { team, sport: input.sport }]] : [];
    }),
  );
  const rows = await participants.listByExternalIds([...wanted.values()].map((entry) => entry.team));
  const known = new Set(rows.filter((row) => row.participant_type === 'team').map((row) => `${row.sport} ${row.external_id}`));
  return [...wanted.keys()].filter((key) => !known.has(key)).map((key) => `team ${key} is not in the catalog`);
}
