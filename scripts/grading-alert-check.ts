import { buildServicePresentation } from '@unit-talk/domain';
/**
 * Grading staleness alert check.
 *
 * Queries system_runs for grading.run rows in the last 24h, and the picks whose game
 * should be over but that still have no result (open-picks-overdue.ts).
 *
 * The verdict rule lives in grading-alert-evaluate.ts (pure, tested). Under a
 * declared PROVIDER_INGESTION_POSTURE=parked, zero-graded runs that recorded no
 * errors and had stale/missing input are reported PARKED, not as a fault.
 *
 * Intended to run on a scheduled GHA cron (daily or more frequent).
 *
 * Usage:
 *   pnpm grading:alert-check
 *   # Or with explicit window:
 *   GRADING_ALERT_WINDOW_HOURS=48 pnpm grading:alert-check
 */

import { createPrivilegedClient } from '@unit-talk/db/privileged-client-boundary';
import { loadEnvironment } from '@unit-talk/config';
import {
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
} from '@unit-talk/db';
import {
  evaluateGradingRuns,
  type GradingRunRow,
  type GradingVerdictLevel,
} from './grading-alert-evaluate.js';
import { findOverduePicks, loadOpenPicks } from './open-picks-overdue.js';
import { parkedAnnotation, resolveProviderIngestionPosture } from './provider-ingestion-posture.js';

const WINDOW_HOURS = Number.parseInt(
  process.env['GRADING_ALERT_WINDOW_HOURS'] ?? '24',
  10,
);

const env = loadEnvironment();

if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error(
    '[grading-alert] SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set — cannot check.',
  );
  process.exit(1);
}

async function main() {
  const db = createPrivilegedClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });

  const windowStart = new Date(Date.now() - WINDOW_HOURS * 60 * 60 * 1000).toISOString();

  const { data: rows, error } = await db
    .from('system_runs')
    .select('id, run_type, status, started_at, finished_at, details')
    .eq('run_type', 'grading.run')
    .gte('started_at', windowStart)
    .order('started_at', { ascending: false });

  if (error) {
    emit('CRITICAL', `DB query failed: ${error.message}`);
    await postDiscordAlert(`Grading alert check failed: DB query error — ${error.message}`);
    process.exitCode = 1;
    return;
  }

  // WORK-2026120603: an invalid posture value throws into the catch below and
  // fails the run; a typo never relabels an alarm.
  const posture = resolveProviderIngestionPosture(process.env);
  const runs = (rows ?? []) as GradingRunRow[];
  const now = new Date();
  let overdue;
  try {
    const open = await loadOpenPicks(
      createDatabaseRepositoryBundle(createServiceRoleDatabaseConnectionConfig(env)),
    );
    overdue = findOverduePicks({
      ...open,
      latestRunDetails: runs.find((run) => run.finished_at)?.details ?? null,
      now,
    });
  } catch (err) {
    emit('CRITICAL', 'Open picks could not be read. The error goes to the ops channel only.');
    await postDiscordAlert(
      `Open picks could not be read: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exitCode = 1;
    return;
  }
  const verdict = evaluateGradingRuns(runs, WINDOW_HOURS, posture, now, overdue);
  // This log is public: print the version that names no pick.
  const logMessage = verdict.logMessage ?? verdict.message;
  emit(verdict.level, logMessage);
  if (verdict.level === 'PARKED' && process.env['GITHUB_ACTIONS'] === 'true') {
    console.log(parkedAnnotation('Grading staleness', logMessage));
  }
  if (verdict.notify) await postDiscordAlert(verdict.message);
  // Exit 1 on WARN/CRITICAL so the GHA step fails and the run is visible.
  process.exitCode = verdict.exitCode;
}

function emit(level: GradingVerdictLevel, message: string) {
  console.log(
    JSON.stringify({
      level,
      service: 'grading',
      check: 'staleness',
      message,
      ts: new Date().toISOString(),
    }),
  );
}

async function postDiscordAlert(message: string) {
  const webhookUrl = process.env['UNIT_TALK_OPS_ALERT_WEBHOOK_URL'];
  if (!webhookUrl) {
    console.log('[grading-alert] No ops webhook is set, so the alert was not sent and its details were left out here.');
    return;
  }

  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [buildServicePresentation('service-alert', { message: `[grading-alert] ${message}` })] }),
    });
    if (!response.ok) {
      console.error(`[grading-alert] The ops channel refused the alert (HTTP ${response.status}).`);
    }
  } catch (err) {
    console.error(
      '[grading-alert] Failed to post Discord alert:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

main().catch((err) => {
  console.error(
    '[grading-alert] Unexpected error:',
    err instanceof Error ? err.message : String(err),
  );
  process.exitCode = 1;
});
