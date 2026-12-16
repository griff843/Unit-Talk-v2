import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { buildServicePresentation } from '@unit-talk/domain';
import type { SystemRunRecord } from '@unit-talk/db';

/**
 * Tells a person when live odds stop arriving. (WORK-2026121524)
 *
 * Runs inside the grading-cron container on its own timer, so a slow grading pass
 * cannot delay it. It judges by what the ingestor recorded, not by process health:
 * usage reads can keep working while every odds request fails.
 */

const MINUTE = 60_000;
const CHECK_INTERVAL_MS = 5 * MINUTE;
const CHECK_TIMEOUT_MS = MINUTE;
const SEND_TIMEOUT_MS = 10_000;
const MIN_LATE_MS = 30 * MINUTE;
const REMIND_MS = 6 * 60 * MINUTE;
const CYCLE_ROWS = 100;
/** Beside the grading liveness marker: a container restart keeps it, a deploy starts afresh. */
export const INGESTION_MONITOR_STATE_PATH = '/tmp/unit-talk-ingestion-monitor-state.json';

interface AlertState {
  openedAt: number | null;
  sentAt: number | null;
}

/** Everything the monitor must remember when its process is replaced. */
interface MonitorState {
  /** Each league gets one full limit after the first start, or after a stop is cleared. */
  graceFrom: number;
  /** What the recorded stop says, kept so it can be sent while the database cannot be read. */
  stopMessage: string | null;
  stop: AlertState;
  leagues: Array<{ name: string; lastGood: number; alert: AlertState }>;
}

/** Neither call may throw: losing the file must not cost an alert or stop grading. */
export interface IngestionMonitorStore {
  load(): unknown;
  save(state: unknown): void;
}

export interface IngestionMonitorConfig {
  enabled: boolean;
  leagues: string[];
  lateAfterMs: number;
}

export interface IngestionMonitorOptions {
  runs: { listByType(runType: string, limit?: number): Promise<SystemRunRecord[]> };
  config: IngestionMonitorConfig;
  /** Resolves true only when the alert was delivered. */
  send: (message: string) => Promise<boolean>;
  now?: () => number;
  readTimeoutMs?: number;
  /** Without one, a restart forgets what was seen and sent. */
  store?: IngestionMonitorStore;
  logger?: Pick<Console, 'error' | 'info'>;
}

/** The ingestor's own settings, so the two cannot disagree about whether it should run. */
export function readIngestionMonitorConfig(
  env: Readonly<Record<string, string | undefined>>,
): IngestionMonitorConfig {
  const pollMs = Number.parseInt(env['UNIT_TALK_INGESTOR_POLL_MS'] ?? '', 10);
  return {
    enabled: env['UNIT_TALK_INGESTOR_AUTORUN'] === 'true',
    leagues: (env['UNIT_TALK_INGESTOR_LEAGUES'] ?? 'NBA,NFL,MLB,NHL')
      .split(',')
      .map((league) => league.trim().toUpperCase())
      .filter((league) => league.length > 0),
    lateAfterMs: Math.max(MIN_LATE_MS, pollMs > 0 ? 3 * pollMs : 0),
  };
}

/** One problem: sent when it opens, again every 6 hours, and once when it clears. */
class Alert {
  constructor(
    readonly state: AlertState,
    private readonly send: (message: string) => Promise<boolean>,
    private readonly save: () => void,
  ) {}

  async raise(at: number, message: string): Promise<void> {
    this.state.openedAt ??= at;
    if (this.state.sentAt !== null && at - this.state.sentAt < REMIND_MS) return;
    // An alert that was not delivered is tried again at the next check.
    if (!(await this.send(`ALERT: ${message}`))) return;
    this.state.sentAt = at;
    this.save();
  }

  async clear(message: string): Promise<void> {
    if (this.state.openedAt === null) return;
    if (this.state.sentAt !== null && !(await this.send(`CLEARED: ${message}`))) return;
    this.state.openedAt = null;
    this.state.sentAt = null;
    this.save();
  }
}

export class IngestionMonitor {
  private readonly now: () => number;
  private readonly state: MonitorState;
  private readonly stop: Alert;
  private readonly leagues: Array<{ state: MonitorState['leagues'][number]; alert: Alert }>;

  constructor(private readonly options: IngestionMonitorOptions) {
    this.now = options.now ?? Date.now;
    this.state = restoreState(options.store?.load(), options.config.leagues, this.now());
    const alert = (state: AlertState) => new Alert(state, options.send, () => this.save());
    this.stop = alert(this.state.stop);
    this.leagues = this.state.leagues.map((state) => ({ state, alert: alert(state.alert) }));
    // Before the first read, which can outlast a process that keeps exiting.
    this.save();
  }

  private save(): void {
    this.options.store?.save(this.state);
  }

  async check(): Promise<void> {
    if (!this.options.config.enabled) return;
    try {
      await this.judge();
    } finally {
      this.save();
    }
  }

  private async judge(): Promise<void> {
    let cycles: SystemRunRecord[] = [];
    let readError: string | null = null;
    try {
      const [budget, rows] = await withTimeout(
        Promise.all([
          this.options.runs.listByType('ingestor.sgo_budget', 1),
          this.options.runs.listByType('ingestor.cycle', CYCLE_ROWS),
        ]),
        this.options.readTimeoutMs ?? CHECK_TIMEOUT_MS,
      );
      cycles = rows;
      const stop = asRecord(asRecord(budget[0]?.details)['stop']);
      if (typeof stop['reason'] === 'string') {
        this.state.stopMessage = `SGO ingestion is stopped and needs a person: ${stop['reason']}. ${clean(stop['detail'])}`;
      } else {
        if (this.state.stopMessage !== null) {
          this.state.stopMessage = null;
          this.state.graceFrom = this.now();
        }
        await this.stop.clear('the SGO ingestion stop was cleared.');
      }
    } catch (error) {
      readError = `The database could not be read: ${clean(error instanceof Error ? error.message : error)}`;
      this.options.logger?.error(`[ingestion-monitor] ${readError}`);
    }
    if (this.state.stopMessage !== null) {
      // Nothing arrives during a stop, so only the stop is reported. An unreadable database
      // does not end it: an undelivered alert is still retried, and reminders still go out.
      await this.stop.raise(this.now(), readError ? `${this.state.stopMessage} (${readError})` : this.state.stopMessage);
      return;
    }

    for (const { state, alert } of this.leagues) {
      const rows = cycles.filter((row) => asRecord(row.details)['league'] === state.name);
      for (const row of rows.filter(isGoodCycle)) {
        state.lastGood = Math.max(state.lastGood, timeOf(row));
      }
      const at = this.now();
      if (at - Math.max(state.lastGood, this.state.graceFrom) > this.options.config.lateAfterMs) {
        const since = state.lastGood > 0 ? ` since ${new Date(state.lastGood).toISOString()}` : '';
        await alert.raise(
          at,
          `no good ${state.name} ingestion${since}. ${readError ?? lastError(rows)}`,
        );
      } else if (state.alert.openedAt !== null && state.lastGood > state.alert.openedAt) {
        await alert.clear(`${state.name} ingestion is working again.`);
      }
    }
  }
}

/**
 * Uses only what makes sense: a missing or damaged file gives a fresh start. A time in the
 * future is dropped, because it could hold an alert back.
 */
function restoreState(saved: unknown, leagues: string[], at: number): MonitorState {
  const past = (value: unknown) =>
    typeof value === 'number' && value > 0 && value <= at ? value : null;
  const alert = (value: unknown): AlertState => {
    const openedAt = past(asRecord(value)['openedAt']);
    return { openedAt, sentAt: openedAt === null ? null : past(asRecord(value)['sentAt']) };
  };
  const root = asRecord(saved);
  const savedLeagues = Array.isArray(root['leagues']) ? root['leagues'].map(asRecord) : [];
  return {
    graceFrom: past(root['graceFrom']) ?? at,
    stopMessage: typeof root['stopMessage'] === 'string' ? root['stopMessage'] : null,
    stop: alert(root['stop']),
    leagues: leagues.map((name) => {
      const league = savedLeagues.find((entry) => entry['name'] === name) ?? {};
      return { name, lastGood: past(league['lastGood']) ?? 0, alert: alert(league['alert']) };
    }),
  };
}

export function createIngestionMonitorFileStore(
  path: string,
  logger: Pick<Console, 'error'> = console,
): IngestionMonitorStore {
  const failed = (action: string, error: unknown) =>
    logger.error(`[ingestion-monitor] state file not ${action}: ${clean(error instanceof Error ? error.message : error)}`);
  return {
    load() {
      try {
        return JSON.parse(readFileSync(path, 'utf8')) as unknown;
      } catch (error) {
        // No file yet is the normal first start.
        if (asRecord(error)['code'] !== 'ENOENT') failed('read', error);
        return null;
      }
    },
    save(state) {
      try {
        // Written beside it and renamed, so a process killed here leaves the last good file.
        writeFileSync(`${path}.new`, JSON.stringify(state), { mode: 0o600 });
        renameSync(`${path}.new`, path);
      } catch (error) {
        failed('saved', error);
      }
    },
  };
}

/**
 * Both odds and results worked, and the odds were usable. A failed request already marks
 * the cycle failed. A results-only repoll says nothing about odds. Both counts must be there:
 * an SGO cycle always records them, so a missing one proves nothing. Odds API rows have no
 * `normalizedCount`, so they cannot hide an SGO outage.
 */
function isGoodCycle(row: SystemRunRecord): boolean {
  const { resultsOnly, eventsCount, normalizedCount } = asRecord(row.details);
  return (
    row.status === 'succeeded' &&
    resultsOnly !== true &&
    typeof eventsCount === 'number' &&
    typeof normalizedCount === 'number' &&
    (eventsCount === 0 || normalizedCount > 0)
  );
}

function lastError(rows: SystemRunRecord[]): string {
  const failed = rows.find((row) => row.status === 'failed');
  return failed
    ? `Last error, ${new Date(timeOf(failed)).toISOString()}: ${clean(asRecord(failed.details)['error'])}`
    : 'No failure was recorded: the ingestor may not be running, or it is waiting on its SGO limit.';
}

function timeOf(row: SystemRunRecord): number {
  return Date.parse(row.finished_at ?? row.started_at) || 0;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function clean(value: unknown): string {
  return String(value ?? 'no detail recorded')
    .replace(/(api_?key=)[^&\s]+/giu, '$1***')
    .slice(0, 300);
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Delivered means Discord accepted it: a deleted webhook must not look like success. */
export async function sendIngestionAlert(
  webhookUrl: string | undefined,
  message: string,
  fetchImpl: typeof fetch = fetch,
  logger: Pick<Console, 'error'> = console,
): Promise<boolean> {
  if (!webhookUrl) {
    logger.error(`[ingestion-monitor] UNIT_TALK_OPS_ALERT_WEBHOOK_URL is missing. Not sent: ${message}`);
    return false;
  }
  try {
    const response = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        embeds: [buildServicePresentation('service-alert', { message: `[ingestion-monitor] ${message}` })],
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (response.ok) return true;
    logger.error(`[ingestion-monitor] alert not delivered: HTTP ${response.status}`);
  } catch (error) {
    // The message could hold the webhook address, so only the kind is logged.
    logger.error(`[ingestion-monitor] alert not delivered: ${error instanceof Error ? error.name : 'unknown error'}`);
  }
  return false;
}

/** Never rejects: a monitor fault must not stop grading. */
export async function startIngestionMonitor(options: {
  runs: IngestionMonitorOptions['runs'];
  env: Readonly<Record<string, string | undefined>>;
  logger?: Pick<Console, 'error' | 'info'>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  statePath?: string;
}): Promise<void> {
  const logger = options.logger ?? console;
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const config = readIngestionMonitorConfig(options.env);
  if (!config.enabled) {
    logger.info('[ingestion-monitor] off: UNIT_TALK_INGESTOR_AUTORUN is not true');
    return;
  }
  logger.info(
    `[ingestion-monitor] on for ${config.leagues.join(', ')}; alerts after ${config.lateAfterMs / MINUTE} minutes without a good cycle`,
  );
  const webhookUrl = options.env['UNIT_TALK_OPS_ALERT_WEBHOOK_URL']?.trim() || undefined;
  const monitor = new IngestionMonitor({
    runs: options.runs,
    config,
    logger,
    store: createIngestionMonitorFileStore(options.statePath ?? INGESTION_MONITOR_STATE_PATH, logger),
    send: (message) => sendIngestionAlert(webhookUrl, message, options.fetchImpl, logger),
    ...(options.now ? { now: options.now } : {}),
  });
  while (true) {
    if (!webhookUrl) logger.error('[ingestion-monitor] UNIT_TALK_OPS_ALERT_WEBHOOK_URL is missing: no alert can be sent');
    try {
      await monitor.check();
    } catch (error) {
      logger.error(`[ingestion-monitor] check failed: ${clean(error instanceof Error ? error.message : error)}`);
    }
    await sleep(CHECK_INTERVAL_MS);
  }
}
