import fs from 'node:fs';
import path from 'node:path';
export interface AppEnv {
  NODE_ENV: 'development' | 'test' | 'production';
  UNIT_TALK_APP_ENV: 'local' | 'ci' | 'staging' | 'production';
  UNIT_TALK_ACTIVE_WORKSPACE: string;
  // UTV2-1923: workspace metadata naming the tracker/wiki/chat this repository
  // is administered from. No runtime service reads any of these five -- they
  // are used only by `scripts/` tooling, which reads them from the developer
  // workspace and validates them there (`scripts/validate-env.mjs`, still
  // unchanged and still requiring them of a developer/CI checkout).
  //
  // They were nonetheless `requireEnv` in the runtime loader below, so every
  // containerised service had to be handed five values it never reads. Two
  // callers already fabricated them to get past it --
  // `apps/smart-form/playwright.config.ts` literally supplies
  // 'unused-by-smart-form-e2e' -- and Command Center, whose production env file
  // does not carry them, could not start at all. A required value that every
  // caller satisfies with a fake string validates nothing; it only decides who
  // is forced to invent one.
  UNIT_TALK_LEGACY_WORKSPACE?: string | undefined;
  LINEAR_API_TOKEN?: string | undefined;
  LINEAR_TEAM_ID?: string | undefined;
  LINEAR_TEAM_KEY?: string | undefined;
  LINEAR_TEAM_NAME?: string | undefined;
  NOTION_WORKSPACE_NAME?: string | undefined;
  SLACK_WORKSPACE_NAME?: string | undefined;
  SUPABASE_PROJECT_REF?: string | undefined;
  SUPABASE_URL?: string | undefined;
  SUPABASE_ANON_KEY?: string | undefined;
  SUPABASE_SERVICE_ROLE_KEY?: string | undefined;
  SGO_API_KEY?: string | undefined;
  SGO_API_KEY_FALLBACK?: string | undefined;
  SGO_API_KEYS?: string[] | undefined;
  ODDS_API_KEY?: string | undefined;
  UNIT_TALK_INGESTOR_LEAGUES?: string | undefined;
  UNIT_TALK_INGESTOR_POLL_MS?: string | undefined;
  /** How often games with an open pick are read on their own. Unset is off. See openPickCheckMs. */
  UNIT_TALK_OPEN_PICK_CHECK_MS?: string | undefined;
  // Adaptive on-peak / off-peak poll scheduling (parsed by apps/ingestor/src/scheduler.ts).
  // Must live in AppEnv so loadEnvironment() surfaces them at runtime — values set only in
  // the container/deploy env are invisible to the ingestor unless declared here.
  UNIT_TALK_INGESTOR_SCHEDULING_ENABLED?: string | undefined;
  UNIT_TALK_INGESTOR_PEAK_POLL_MS?: string | undefined;
  UNIT_TALK_INGESTOR_OFFPEAK_POLL_MS?: string | undefined;
  UNIT_TALK_INGESTOR_PEAK_START_HOUR_ET?: string | undefined;
  UNIT_TALK_INGESTOR_PEAK_END_HOUR_ET?: string | undefined;
  UNIT_TALK_INGESTOR_PINNACLE_ONLY_PEAK?: string | undefined;
  UNIT_TALK_INGESTOR_MAX_CYCLES?: string | undefined;
  UNIT_TALK_INGESTOR_AUTORUN?: string | undefined;
  UNIT_TALK_INGESTOR_SKIP_RESULTS?: string | undefined;
  UNIT_TALK_INGESTOR_RESULTS_LOOKBACK_HOURS?: string | undefined;
  UNIT_TALK_INGESTOR_RESULTS_MAX_FETCH_MS?: string | undefined;
  UNIT_TALK_INGESTOR_OFFER_STALE_MINUTES?: string | undefined;
  UNIT_TALK_PROVIDER_OFFER_STAGING_MODE?: string | undefined;
  UNIT_TALK_INGESTOR_DB_STATEMENT_TIMEOUT_MS?: string | undefined;
  UNIT_TALK_INGESTOR_DB_LOCK_TIMEOUT_MS?: string | undefined;
  UNIT_TALK_INGESTOR_DB_MAX_BATCH_SIZE?: string | undefined;
  UNIT_TALK_INGESTOR_DB_MERGE_CHUNK_SIZE?: string | undefined;
  UNIT_TALK_INGESTOR_DB_RETRY_MAX_ATTEMPTS?: string | undefined;
  UNIT_TALK_INGESTOR_DB_RETRY_BACKOFF_MS?: string | undefined;
  UNIT_TALK_PROVIDER_PAYLOAD_ARCHIVE_MODE?: string | undefined;
  UNIT_TALK_PROVIDER_PAYLOAD_ARCHIVE_DIR?: string | undefined;
  // Hard SGO usage budget (parsed by apps/ingestor/src/provider-ingestion-policy.ts).
  UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE?: string | undefined;
  UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR?: string | undefined;
  UNIT_TALK_SGO_MAX_REQUESTS_PER_DAY?: string | undefined;
  UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR?: string | undefined;
  UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY?: string | undefined;
  UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH?: string | undefined;
  UNIT_TALK_SGO_BUDGET_HEADROOM?: string | undefined;
  UNIT_TALK_SGO_STOP_FRACTION?: string | undefined;
  UNIT_TALK_SGO_STOP_CLEAR_ID?: string | undefined;
  UNIT_TALK_INGESTOR_MAX_DATABASE_BYTES?: string | undefined;
  UNIT_TALK_INGESTOR_MAX_DAILY_GROWTH_BYTES?: string | undefined;
  /** History retention drops partitions. Runs only when exactly 'true'. */
  UNIT_TALK_INGESTOR_HISTORY_RETENTION_ENABLED?: string | undefined;
  INGESTOR_ALERT_OFFERS_THRESHOLD_MINUTES?: string | undefined;
  INGESTOR_ALERT_RESULTS_THRESHOLD_MINUTES?: string | undefined;
  INGESTOR_ALERT_CYCLE_THRESHOLD_MINUTES?: string | undefined;
  UNIT_TALK_WORKER_ID?: string | undefined;
  UNIT_TALK_DISTRIBUTION_TARGETS?: string | undefined;
  UNIT_TALK_ENABLED_TARGETS?: string | undefined;
  UNIT_TALK_ROLLOUT_CONFIG?: string | undefined;
  UNIT_TALK_DISCORD_TARGET_MAP?: string | undefined;
  UNIT_TALK_WORKER_ADAPTER?: string | undefined;
  UNIT_TALK_WORKER_POLL_MS?: string | undefined;
  UNIT_TALK_WORKER_MAX_CYCLES?: string | undefined;
  UNIT_TALK_WORKER_DRY_RUN?: string | undefined;
  UNIT_TALK_WORKER_AUTORUN?: string | undefined;
  UNIT_TALK_WORKER_STALE_CLAIM_MS?: string | undefined;
  UNIT_TALK_WORKER_HEARTBEAT_MS?: string | undefined;
  UNIT_TALK_WORKER_WATCHDOG_MS?: string | undefined;
  UNIT_TALK_WORKER_CIRCUIT_BREAKER_THRESHOLD?: string | undefined;
  UNIT_TALK_WORKER_CIRCUIT_BREAKER_COOLDOWN_MS?: string | undefined;
  WORKER_HEARTBEAT_INTERVAL_MS?: string | undefined;
  UNIT_TALK_SIMULATION_MODE?: string | undefined;
  UNIT_TALK_INGESTOR_RUNTIME_MODE?: string | undefined;
  UNIT_TALK_API_RUNTIME_MODE?: string | undefined;
  UNIT_TALK_WORKER_RUNTIME_MODE?: string | undefined;
  /** Cards on official picks. On only when exactly 'true'. */
  UNIT_TALK_PICK_CARDS_ENABLED?: string | undefined;
  /** The worker's pick notice sender. On only when exactly 'true'. */
  UNIT_TALK_PICK_NOTICES_ENABLED?: string | undefined;
  /** The API's line check on published picks. It only saves updates. On only when exactly 'true'. */
  UNIT_TALK_PICK_LINE_UPDATES_ENABLED?: string | undefined;
  /** Adds hedges worth their fees to the line updates, which must be on too. On only when exactly `true`. */
  UNIT_TALK_PICK_HEDGE_UPDATES_ENABLED?: string | undefined;
  /** 'true' also saves an update when several books moved a pick together. Needs line updates. */
  UNIT_TALK_PICK_STEAM_UPDATES_ENABLED?: string | undefined;
  /** 'true' counts steam on every bet shortly before games. It only saves it: nothing is posted. */
  UNIT_TALK_MARKET_STEAM_COUNT_ENABLED?: string | undefined;
  /** The API's player status check on published picks. It only saves updates. On only when exactly 'true'. */
  UNIT_TALK_PICK_AVAILABILITY_UPDATES_ENABLED?: string | undefined;
  UNIT_TALK_DISCORD_BOT_RUNTIME_MODE?: string | undefined;
  UNIT_TALK_ALERT_AGENT_RUNTIME_MODE?: string | undefined;
  UNIT_TALK_GIT_SHA?: string | undefined;
  UNIT_TALK_BUILD_TIMESTAMP?: string | undefined;
  UNIT_TALK_DEPLOYMENT_ID?: string | undefined;
  UNIT_TALK_SCORER_RUNTIME_VERSION?: string | undefined;
  UNIT_TALK_API_MAX_BODY_BYTES?: string | undefined;
  UNIT_TALK_API_BODY_LIMIT_BYTES?: string | undefined;
  UNIT_TALK_API_SUBMISSION_RATE_LIMIT_MAX?: string | undefined;
  UNIT_TALK_API_SUBMISSION_RATE_LIMIT_WINDOW_MS?: string | undefined;
  UNIT_TALK_RATE_LIMIT_SUBMISSIONS_PER_MINUTE?: string | undefined;
  UNIT_TALK_API_RATE_LIMIT_STORE?: string | undefined;
  UNIT_TALK_API_RATE_LIMIT_KEY_STRATEGY?: string | undefined;
  UNIT_TALK_OPERATOR_RUNTIME_MODE?: string | undefined;
  UNIT_TALK_SHADOW_MODE?: string | undefined;
  DISCORD_BOT_TOKEN?: string | undefined;
  DISCORD_CLIENT_ID?: string | undefined;
  DISCORD_GUILD_ID?: string | undefined;
  DISCORD_QA_BOT_TOKEN?: string | undefined;
  DISCORD_QA_CLIENT_ID?: string | undefined;
  DISCORD_QA_GUILD_ID?: string | undefined;
  DISCORD_QA_ROLE_MAP?: string | undefined;
  DISCORD_QA_CHANNEL_MAP?: string | undefined;
  DISCORD_CAPPER_ROLE_ID?: string | undefined;
  DISCORD_OPERATOR_ROLE_ID?: string | undefined;
  DISCORD_VIP_ROLE_ID?: string | undefined;
  DISCORD_VIP_PLUS_ROLE_ID?: string | undefined;
  DISCORD_TRIAL_ROLE_ID?: string | undefined;
  DISCORD_CAPPER_CHANNEL_ID?: string | undefined;
  DISCORD_ANNOUNCEMENT_CHANNEL_ID?: string | undefined;
  UNIT_TALK_API_URL?: string | undefined;
  UNIT_TALK_QA_API_URL?: string | undefined;
  UNIT_TALK_QA_SEED_ENABLED?: string | undefined;
  UNIT_TALK_API_KEY_SUBMITTER?: string | undefined;
  UNIT_TALK_INGESTOR_API_KEY?: string | undefined;
  UNIT_TALK_BOT_API_KEY?: string | undefined;
  OPENAI_API_KEY?: string | undefined;
  NOTION_TOKEN?: string | undefined;
  SLACK_BOT_TOKEN?: string | undefined;
  SLACK_SIGNING_SECRET?: string | undefined;
  ALERT_AGENT_ENABLED?: string | undefined;
  ALERT_DRY_RUN?: string | undefined;
  HEDGE_AGENT_ENABLED?: string | undefined;
  HEDGE_DRY_RUN?: string | undefined;
  SYSTEM_PICK_SCANNER_ENABLED?: string | undefined;
  SYSTEM_PICK_SCANNER_LOOKBACK_HOURS?: string | undefined;
  SYSTEM_PICK_SCANNER_MAX_PICKS?: string | undefined;
  SYSTEM_PICK_SCANNER_DEGRADED_CONFIDENCE_FACTOR?: string | undefined;
  SYNDICATE_MACHINE_ENABLED?: string | undefined;
  BOARD_PICK_WRITER_ENABLED?: string | undefined;
  /** Discord webhook URL for ops staleness alerts (grading-cron, ingestor). Fire-and-forget POST. */
  UNIT_TALK_OPS_ALERT_WEBHOOK_URL?: string | undefined;
}

export type SyndicateMachineMode = 'active' | 'parked';

export interface SyndicateMachineModeConfig {
  mode: SyndicateMachineMode;
  requestedValue: 'true' | 'false';
}

export function parseSyndicateMachineMode(
  rawValue: string | undefined,
): SyndicateMachineModeConfig {
  if (rawValue === 'true') {
    return { mode: 'active', requestedValue: 'true' };
  }
  if (rawValue === 'false') {
    return { mode: 'parked', requestedValue: 'false' };
  }

  throw new Error(
    'SYNDICATE_MACHINE_ENABLED must be declared as exactly "true" (active) or "false" (parked).',
  );
}

function parseEnvFileEntries(filePath: string) {
  const entries: Array<[string, string]> = [];

  if (!fs.existsSync(filePath)) {
    return entries;
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const content = line.trimStart();
    if (!content || content.startsWith('#')) {
      continue;
    }

    const separatorIndex = content.indexOf('=');
    if (separatorIndex === -1) {
      continue;
    }

    const key = content.slice(0, separatorIndex).trim();
    const rawValue = content.slice(separatorIndex + 1);
    const value = key === 'SYNDICATE_MACHINE_ENABLED' ? rawValue : rawValue.trim();
    entries.push([key, value]);
  }

  return entries;
}

export function loadEnvironment(rootDir = process.cwd()): AppEnv {
  const templateEntries = parseEnvFileEntries(path.join(rootDir, '.env.example'));
  const envEntries = parseEnvFileEntries(path.join(rootDir, '.env'));
  const localEntries = parseEnvFileEntries(path.join(rootDir, 'local.env'));
  const merged = new Map<string, string>();

  for (const [key, value] of templateEntries) {
    merged.set(key, value);
  }

  for (const [key, value] of envEntries) {
    merged.set(key, value);
  }

  for (const [key, value] of localEntries) {
    merged.set(key, value);
  }

  const configuredSgoKeys = collectConfiguredSgoApiKeys(
    templateEntries,
    envEntries,
    localEntries,
    process.env.SGO_API_KEYS,
  );

  const env: AppEnv = {
    NODE_ENV: normalizeNodeEnv(readEnvValue('NODE_ENV', merged)),
    UNIT_TALK_APP_ENV: normalizeAppEnv(readEnvValue('UNIT_TALK_APP_ENV', merged)),
    UNIT_TALK_ACTIVE_WORKSPACE: optionalEnv('UNIT_TALK_ACTIVE_WORKSPACE', merged) ?? 'unit-talk-v2',
    UNIT_TALK_LEGACY_WORKSPACE: optionalEnv('UNIT_TALK_LEGACY_WORKSPACE', merged),
    LINEAR_API_TOKEN: optionalEnv('LINEAR_API_TOKEN', merged),
    LINEAR_TEAM_ID: optionalEnv('LINEAR_TEAM_ID', merged),
    LINEAR_TEAM_KEY: optionalEnv('LINEAR_TEAM_KEY', merged),
    LINEAR_TEAM_NAME: optionalEnv('LINEAR_TEAM_NAME', merged),
    NOTION_WORKSPACE_NAME: optionalEnv('NOTION_WORKSPACE_NAME', merged),
    SLACK_WORKSPACE_NAME: optionalEnv('SLACK_WORKSPACE_NAME', merged),
    SUPABASE_PROJECT_REF: optionalEnv('SUPABASE_PROJECT_REF', merged),
    SUPABASE_URL: optionalEnv('SUPABASE_URL', merged),
    SUPABASE_ANON_KEY: optionalEnv('SUPABASE_ANON_KEY', merged),
    SUPABASE_SERVICE_ROLE_KEY: optionalEnv('SUPABASE_SERVICE_ROLE_KEY', merged),
    SGO_API_KEY: optionalEnv('SGO_API_KEY', merged),
    SGO_API_KEY_FALLBACK: optionalEnv('SGO_API_KEY_FALLBACK', merged),
    ...(configuredSgoKeys.length > 0 ? { SGO_API_KEYS: configuredSgoKeys } : {}),
    ODDS_API_KEY: optionalEnv('ODDS_API_KEY', merged),
    UNIT_TALK_INGESTOR_LEAGUES: optionalEnv('UNIT_TALK_INGESTOR_LEAGUES', merged),
    UNIT_TALK_INGESTOR_POLL_MS: optionalEnv('UNIT_TALK_INGESTOR_POLL_MS', merged),
    UNIT_TALK_OPEN_PICK_CHECK_MS: optionalEnv('UNIT_TALK_OPEN_PICK_CHECK_MS', merged),
    UNIT_TALK_INGESTOR_SCHEDULING_ENABLED: optionalEnv('UNIT_TALK_INGESTOR_SCHEDULING_ENABLED', merged),
    UNIT_TALK_INGESTOR_PEAK_POLL_MS: optionalEnv('UNIT_TALK_INGESTOR_PEAK_POLL_MS', merged),
    UNIT_TALK_INGESTOR_OFFPEAK_POLL_MS: optionalEnv('UNIT_TALK_INGESTOR_OFFPEAK_POLL_MS', merged),
    UNIT_TALK_INGESTOR_PEAK_START_HOUR_ET: optionalEnv('UNIT_TALK_INGESTOR_PEAK_START_HOUR_ET', merged),
    UNIT_TALK_INGESTOR_PEAK_END_HOUR_ET: optionalEnv('UNIT_TALK_INGESTOR_PEAK_END_HOUR_ET', merged),
    UNIT_TALK_INGESTOR_PINNACLE_ONLY_PEAK: optionalEnv('UNIT_TALK_INGESTOR_PINNACLE_ONLY_PEAK', merged),
    UNIT_TALK_INGESTOR_MAX_CYCLES: optionalEnv('UNIT_TALK_INGESTOR_MAX_CYCLES', merged),
    UNIT_TALK_INGESTOR_AUTORUN: optionalEnv('UNIT_TALK_INGESTOR_AUTORUN', merged),
    UNIT_TALK_INGESTOR_SKIP_RESULTS: optionalEnv('UNIT_TALK_INGESTOR_SKIP_RESULTS', merged),
    UNIT_TALK_INGESTOR_RESULTS_LOOKBACK_HOURS: optionalEnv('UNIT_TALK_INGESTOR_RESULTS_LOOKBACK_HOURS', merged),
    UNIT_TALK_INGESTOR_RESULTS_MAX_FETCH_MS: optionalEnv('UNIT_TALK_INGESTOR_RESULTS_MAX_FETCH_MS', merged),
    UNIT_TALK_INGESTOR_OFFER_STALE_MINUTES: optionalEnv('UNIT_TALK_INGESTOR_OFFER_STALE_MINUTES', merged),
    UNIT_TALK_PROVIDER_OFFER_STAGING_MODE: optionalEnv('UNIT_TALK_PROVIDER_OFFER_STAGING_MODE', merged),
    UNIT_TALK_INGESTOR_DB_STATEMENT_TIMEOUT_MS: optionalEnv('UNIT_TALK_INGESTOR_DB_STATEMENT_TIMEOUT_MS', merged),
    UNIT_TALK_INGESTOR_DB_LOCK_TIMEOUT_MS: optionalEnv('UNIT_TALK_INGESTOR_DB_LOCK_TIMEOUT_MS', merged),
    UNIT_TALK_INGESTOR_DB_MAX_BATCH_SIZE: optionalEnv('UNIT_TALK_INGESTOR_DB_MAX_BATCH_SIZE', merged),
    UNIT_TALK_INGESTOR_DB_MERGE_CHUNK_SIZE: optionalEnv('UNIT_TALK_INGESTOR_DB_MERGE_CHUNK_SIZE', merged),
    UNIT_TALK_INGESTOR_DB_RETRY_MAX_ATTEMPTS: optionalEnv('UNIT_TALK_INGESTOR_DB_RETRY_MAX_ATTEMPTS', merged),
    UNIT_TALK_INGESTOR_DB_RETRY_BACKOFF_MS: optionalEnv('UNIT_TALK_INGESTOR_DB_RETRY_BACKOFF_MS', merged),
    UNIT_TALK_PROVIDER_PAYLOAD_ARCHIVE_MODE: optionalEnv('UNIT_TALK_PROVIDER_PAYLOAD_ARCHIVE_MODE', merged),
    UNIT_TALK_PROVIDER_PAYLOAD_ARCHIVE_DIR: optionalEnv('UNIT_TALK_PROVIDER_PAYLOAD_ARCHIVE_DIR', merged),
    UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE: optionalEnv('UNIT_TALK_SGO_MAX_REQUESTS_PER_MINUTE', merged),
    UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR: optionalEnv('UNIT_TALK_SGO_MAX_REQUESTS_PER_HOUR', merged),
    UNIT_TALK_SGO_MAX_REQUESTS_PER_DAY: optionalEnv('UNIT_TALK_SGO_MAX_REQUESTS_PER_DAY', merged),
    UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR: optionalEnv('UNIT_TALK_SGO_MAX_OBJECTS_PER_HOUR', merged),
    UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY: optionalEnv('UNIT_TALK_SGO_MAX_OBJECTS_PER_DAY', merged),
    UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH: optionalEnv('UNIT_TALK_SGO_MAX_OBJECTS_PER_MONTH', merged),
    UNIT_TALK_SGO_BUDGET_HEADROOM: optionalEnv('UNIT_TALK_SGO_BUDGET_HEADROOM', merged),
    UNIT_TALK_SGO_STOP_FRACTION: optionalEnv('UNIT_TALK_SGO_STOP_FRACTION', merged),
    UNIT_TALK_SGO_STOP_CLEAR_ID: optionalEnv('UNIT_TALK_SGO_STOP_CLEAR_ID', merged),
    UNIT_TALK_INGESTOR_MAX_DATABASE_BYTES: optionalEnv('UNIT_TALK_INGESTOR_MAX_DATABASE_BYTES', merged),
    UNIT_TALK_INGESTOR_MAX_DAILY_GROWTH_BYTES: optionalEnv('UNIT_TALK_INGESTOR_MAX_DAILY_GROWTH_BYTES', merged),
    UNIT_TALK_INGESTOR_HISTORY_RETENTION_ENABLED: optionalEnv('UNIT_TALK_INGESTOR_HISTORY_RETENTION_ENABLED', merged),
    INGESTOR_ALERT_OFFERS_THRESHOLD_MINUTES: optionalEnv('INGESTOR_ALERT_OFFERS_THRESHOLD_MINUTES', merged),
    INGESTOR_ALERT_RESULTS_THRESHOLD_MINUTES: optionalEnv('INGESTOR_ALERT_RESULTS_THRESHOLD_MINUTES', merged),
    INGESTOR_ALERT_CYCLE_THRESHOLD_MINUTES: optionalEnv('INGESTOR_ALERT_CYCLE_THRESHOLD_MINUTES', merged),
    UNIT_TALK_WORKER_ID: optionalEnv('UNIT_TALK_WORKER_ID', merged),
    UNIT_TALK_DISTRIBUTION_TARGETS: optionalEnv('UNIT_TALK_DISTRIBUTION_TARGETS', merged),
    UNIT_TALK_ENABLED_TARGETS: optionalEnv('UNIT_TALK_ENABLED_TARGETS', merged),
    UNIT_TALK_ROLLOUT_CONFIG: optionalEnv('UNIT_TALK_ROLLOUT_CONFIG', merged),
    UNIT_TALK_DISCORD_TARGET_MAP: optionalEnv('UNIT_TALK_DISCORD_TARGET_MAP', merged),
    UNIT_TALK_WORKER_ADAPTER: optionalEnv('UNIT_TALK_WORKER_ADAPTER', merged),
    UNIT_TALK_WORKER_POLL_MS: optionalEnv('UNIT_TALK_WORKER_POLL_MS', merged),
    UNIT_TALK_WORKER_MAX_CYCLES: optionalEnv('UNIT_TALK_WORKER_MAX_CYCLES', merged),
    UNIT_TALK_WORKER_DRY_RUN: optionalEnv('UNIT_TALK_WORKER_DRY_RUN', merged),
    UNIT_TALK_WORKER_AUTORUN: optionalEnv('UNIT_TALK_WORKER_AUTORUN', merged),
    UNIT_TALK_WORKER_STALE_CLAIM_MS: optionalEnv('UNIT_TALK_WORKER_STALE_CLAIM_MS', merged),
    UNIT_TALK_WORKER_HEARTBEAT_MS: optionalEnv('UNIT_TALK_WORKER_HEARTBEAT_MS', merged),
    UNIT_TALK_WORKER_WATCHDOG_MS: optionalEnv('UNIT_TALK_WORKER_WATCHDOG_MS', merged),
    UNIT_TALK_WORKER_CIRCUIT_BREAKER_THRESHOLD: optionalEnv(
      'UNIT_TALK_WORKER_CIRCUIT_BREAKER_THRESHOLD',
      merged,
    ),
    UNIT_TALK_WORKER_CIRCUIT_BREAKER_COOLDOWN_MS: optionalEnv(
      'UNIT_TALK_WORKER_CIRCUIT_BREAKER_COOLDOWN_MS',
      merged,
    ),
    WORKER_HEARTBEAT_INTERVAL_MS: optionalEnv('WORKER_HEARTBEAT_INTERVAL_MS', merged),
    UNIT_TALK_SIMULATION_MODE: optionalEnv('UNIT_TALK_SIMULATION_MODE', merged),
    UNIT_TALK_INGESTOR_RUNTIME_MODE: optionalEnv('UNIT_TALK_INGESTOR_RUNTIME_MODE', merged),
    UNIT_TALK_API_RUNTIME_MODE: optionalEnv('UNIT_TALK_API_RUNTIME_MODE', merged),
    UNIT_TALK_WORKER_RUNTIME_MODE: optionalEnv('UNIT_TALK_WORKER_RUNTIME_MODE', merged),
    UNIT_TALK_PICK_CARDS_ENABLED: optionalEnv('UNIT_TALK_PICK_CARDS_ENABLED', merged),
    UNIT_TALK_PICK_NOTICES_ENABLED: optionalEnv('UNIT_TALK_PICK_NOTICES_ENABLED', merged),
    UNIT_TALK_PICK_LINE_UPDATES_ENABLED: optionalEnv('UNIT_TALK_PICK_LINE_UPDATES_ENABLED', merged),
    UNIT_TALK_PICK_HEDGE_UPDATES_ENABLED: optionalEnv('UNIT_TALK_PICK_HEDGE_UPDATES_ENABLED', merged),
    UNIT_TALK_PICK_STEAM_UPDATES_ENABLED: optionalEnv('UNIT_TALK_PICK_STEAM_UPDATES_ENABLED', merged),
    UNIT_TALK_MARKET_STEAM_COUNT_ENABLED: optionalEnv('UNIT_TALK_MARKET_STEAM_COUNT_ENABLED', merged),
    UNIT_TALK_PICK_AVAILABILITY_UPDATES_ENABLED: optionalEnv('UNIT_TALK_PICK_AVAILABILITY_UPDATES_ENABLED', merged),
    UNIT_TALK_DISCORD_BOT_RUNTIME_MODE: optionalEnv(
      'UNIT_TALK_DISCORD_BOT_RUNTIME_MODE',
      merged,
    ),
    UNIT_TALK_ALERT_AGENT_RUNTIME_MODE: optionalEnv(
      'UNIT_TALK_ALERT_AGENT_RUNTIME_MODE',
      merged,
    ),
    UNIT_TALK_GIT_SHA: optionalEnv('UNIT_TALK_GIT_SHA', merged),
    UNIT_TALK_BUILD_TIMESTAMP: optionalEnv('UNIT_TALK_BUILD_TIMESTAMP', merged),
    UNIT_TALK_DEPLOYMENT_ID: optionalEnv('UNIT_TALK_DEPLOYMENT_ID', merged),
    UNIT_TALK_SCORER_RUNTIME_VERSION: optionalEnv('UNIT_TALK_SCORER_RUNTIME_VERSION', merged),
    UNIT_TALK_API_MAX_BODY_BYTES: optionalEnv('UNIT_TALK_API_MAX_BODY_BYTES', merged),
    UNIT_TALK_API_BODY_LIMIT_BYTES: optionalEnv('UNIT_TALK_API_BODY_LIMIT_BYTES', merged),
    UNIT_TALK_API_SUBMISSION_RATE_LIMIT_MAX: optionalEnv(
      'UNIT_TALK_API_SUBMISSION_RATE_LIMIT_MAX',
      merged,
    ),
    UNIT_TALK_API_SUBMISSION_RATE_LIMIT_WINDOW_MS: optionalEnv(
      'UNIT_TALK_API_SUBMISSION_RATE_LIMIT_WINDOW_MS',
      merged,
    ),
    UNIT_TALK_RATE_LIMIT_SUBMISSIONS_PER_MINUTE: optionalEnv(
      'UNIT_TALK_RATE_LIMIT_SUBMISSIONS_PER_MINUTE',
      merged,
    ),
    UNIT_TALK_API_RATE_LIMIT_STORE: optionalEnv(
      'UNIT_TALK_API_RATE_LIMIT_STORE',
      merged,
    ),
    UNIT_TALK_API_RATE_LIMIT_KEY_STRATEGY: optionalEnv(
      'UNIT_TALK_API_RATE_LIMIT_KEY_STRATEGY',
      merged,
    ),
    UNIT_TALK_OPERATOR_RUNTIME_MODE: optionalEnv('UNIT_TALK_OPERATOR_RUNTIME_MODE', merged),
    DISCORD_BOT_TOKEN: optionalEnv('DISCORD_BOT_TOKEN', merged),
    DISCORD_CLIENT_ID: optionalEnv('DISCORD_CLIENT_ID', merged),
    DISCORD_GUILD_ID: optionalEnv('DISCORD_GUILD_ID', merged),
    DISCORD_QA_BOT_TOKEN: optionalEnv('DISCORD_QA_BOT_TOKEN', merged),
    DISCORD_QA_CLIENT_ID: optionalEnv('DISCORD_QA_CLIENT_ID', merged),
    DISCORD_QA_GUILD_ID: optionalEnv('DISCORD_QA_GUILD_ID', merged),
    DISCORD_QA_ROLE_MAP: optionalEnv('DISCORD_QA_ROLE_MAP', merged),
    DISCORD_QA_CHANNEL_MAP: optionalEnv('DISCORD_QA_CHANNEL_MAP', merged),
    DISCORD_CAPPER_ROLE_ID: optionalEnv('DISCORD_CAPPER_ROLE_ID', merged),
    DISCORD_OPERATOR_ROLE_ID: optionalEnv('DISCORD_OPERATOR_ROLE_ID', merged),
    DISCORD_VIP_ROLE_ID: optionalEnv('DISCORD_VIP_ROLE_ID', merged),
    DISCORD_VIP_PLUS_ROLE_ID: optionalEnv('DISCORD_VIP_PLUS_ROLE_ID', merged),
    DISCORD_TRIAL_ROLE_ID: optionalEnv('DISCORD_TRIAL_ROLE_ID', merged),
    DISCORD_CAPPER_CHANNEL_ID: optionalEnv('DISCORD_CAPPER_CHANNEL_ID', merged),
    DISCORD_ANNOUNCEMENT_CHANNEL_ID: optionalEnv('DISCORD_ANNOUNCEMENT_CHANNEL_ID', merged),
    UNIT_TALK_API_URL: optionalEnv('UNIT_TALK_API_URL', merged),
    UNIT_TALK_QA_API_URL: optionalEnv('UNIT_TALK_QA_API_URL', merged),
    UNIT_TALK_QA_SEED_ENABLED: optionalEnv('UNIT_TALK_QA_SEED_ENABLED', merged),
    UNIT_TALK_API_KEY_SUBMITTER: optionalEnv('UNIT_TALK_API_KEY_SUBMITTER', merged),
    UNIT_TALK_INGESTOR_API_KEY: optionalEnv('UNIT_TALK_INGESTOR_API_KEY', merged),
    UNIT_TALK_BOT_API_KEY: optionalEnv('UNIT_TALK_BOT_API_KEY', merged),
    OPENAI_API_KEY: optionalEnv('OPENAI_API_KEY', merged),
    NOTION_TOKEN: optionalEnv('NOTION_TOKEN', merged),
    SLACK_BOT_TOKEN: optionalEnv('SLACK_BOT_TOKEN', merged),
    SLACK_SIGNING_SECRET: optionalEnv('SLACK_SIGNING_SECRET', merged),
    ALERT_AGENT_ENABLED: optionalEnv('ALERT_AGENT_ENABLED', merged),
    ALERT_DRY_RUN: optionalEnv('ALERT_DRY_RUN', merged),
    HEDGE_AGENT_ENABLED: optionalEnv('HEDGE_AGENT_ENABLED', merged),
    HEDGE_DRY_RUN: optionalEnv('HEDGE_DRY_RUN', merged),
    SYSTEM_PICK_SCANNER_ENABLED: optionalEnv('SYSTEM_PICK_SCANNER_ENABLED', merged),
    SYSTEM_PICK_SCANNER_LOOKBACK_HOURS: optionalEnv('SYSTEM_PICK_SCANNER_LOOKBACK_HOURS', merged),
    SYSTEM_PICK_SCANNER_MAX_PICKS: optionalEnv('SYSTEM_PICK_SCANNER_MAX_PICKS', merged),
    SYSTEM_PICK_SCANNER_DEGRADED_CONFIDENCE_FACTOR: optionalEnv('SYSTEM_PICK_SCANNER_DEGRADED_CONFIDENCE_FACTOR', merged),
    SYNDICATE_MACHINE_ENABLED: optionalEnv('SYNDICATE_MACHINE_ENABLED', merged),
    BOARD_PICK_WRITER_ENABLED: optionalEnv('BOARD_PICK_WRITER_ENABLED', merged),
    UNIT_TALK_OPS_ALERT_WEBHOOK_URL: optionalEnv('UNIT_TALK_OPS_ALERT_WEBHOOK_URL', merged),
  };

  return env;
}

export type SupabaseRole = 'anon' | 'service_role';

/**
 * The credential a caller will actually open the connection with, and the
 * assertion that it is present.
 *
 * UTV2-1923: this demanded all three values regardless of which one the caller
 * would use. A service-role consumer was therefore refused for lacking an anon
 * key it never reads -- which is what stopped Command Center starting from its
 * canonical production env file. `deploy/production/nextjs-entrypoint.sh` states
 * the intent this now matches: "Both halves are required; the anon key is not a
 * substitute and is not used."
 *
 * This narrows *which* credential is demanded, never *whether* one is. Each role
 * still fails closed on a missing URL or a missing key of its own role, and the
 * key for a role is never substituted by the key for the other. The effect is
 * that a service-role-only surface is no longer handed an anon key it has no use
 * for -- a smaller secret distribution, not a weaker check.
 */
export function requireSupabaseEnvironment(env: AppEnv, role: SupabaseRole) {
  const key = role === 'service_role' ? env.SUPABASE_SERVICE_ROLE_KEY : env.SUPABASE_ANON_KEY;
  const keyName = role === 'service_role' ? 'SUPABASE_SERVICE_ROLE_KEY' : 'SUPABASE_ANON_KEY';

  if (!env.SUPABASE_URL || !key) {
    throw new Error(
      `SUPABASE_URL and ${keyName} are required for Supabase ${role} access.`,
    );
  }

  return { url: env.SUPABASE_URL, key, role };
}

export type RuntimeMode = 'fail_open' | 'fail_closed';
export type RuntimePersistenceMode =
  | 'database'
  | 'in_memory'
  | 'in-memory'
  | 'not_applicable';

export type RuntimeConfigErrorCode =
  | 'RUNTIME_MODE_REQUIRED'
  | 'RUNTIME_MODE_INVALID'
  | 'RUNTIME_MODE_MUST_FAIL_CLOSED'
  | 'RUNTIME_REQUIRED_ENV_MISSING'
  | 'RUNTIME_REQUIRED_ENV_GROUP_MISSING'
  | 'RUNTIME_IN_MEMORY_FORBIDDEN'
  | 'RUNTIME_DRY_RUN_FORBIDDEN'
  | 'RUNTIME_AUTORUN_SINGLE_CYCLE_AMBIGUOUS';

export type RuntimeConfigFailureCategory =
  | 'runtime_mode'
  | 'database_credentials'
  | 'service_auth'
  | 'persistence_mode'
  | 'dry_run'
  | 'execution_mode'
  | 'required_env';

export interface RuntimeRequiredKeyGroup {
  name: string;
  keys: readonly string[];
}

export interface AssertProductionRuntimeConfigOptions {
  service: string;
  runtimeModeKey: string;
  requiredKeys?: readonly string[] | undefined;
  requiredKeyGroups?: readonly RuntimeRequiredKeyGroup[] | undefined;
  persistenceMode?: RuntimePersistenceMode | undefined;
  dryRun?: boolean | undefined;
  workerTargets?: readonly string[] | undefined;
  appVersion?: string | undefined;
  defaultRuntimeMode?: RuntimeMode | undefined;
  prohibitDryRunInProduction?: boolean | undefined;
  autorun?: boolean | undefined;
  maxCyclesPerRun?: number | undefined;
  maxCyclesKey?: string | undefined;
  prohibitSingleCycleAutorunInProduction?: boolean | undefined;
}

export interface RuntimeStartupLogFields {
  service: string;
  runtimeMode: RuntimeMode;
  persistenceMode: RuntimePersistenceMode;
  dryRun: boolean;
  workerTargets: string[];
  appVersion: string;
  productionLike: boolean;
}

export interface RuntimeConfigValidationResult
  extends RuntimeStartupLogFields {
  runtimeModeKey: string;
}

export interface RuntimeConfigFailureLogFields {
  event: 'startup_config_invalid';
  service: string;
  category: RuntimeConfigFailureCategory;
  runtimeModeKey: string;
  runtimeMode: string;
  productionLike: boolean;
  persistenceMode: RuntimePersistenceMode;
  dryRun: boolean;
  autorun: boolean | null;
  maxCyclesPerRun: number | null;
  missingKeys: string[];
  message: string;
}

export class RuntimeConfigError extends Error {
  readonly code: RuntimeConfigErrorCode;
  readonly service: string;
  readonly missingKeys: string[];

  constructor(input: {
    code: RuntimeConfigErrorCode;
    service: string;
    message: string;
    missingKeys?: readonly string[] | undefined;
  }) {
    super(input.message);
    this.name = 'RuntimeConfigError';
    this.code = input.code;
    this.service = input.service;
    this.missingKeys = [...(input.missingKeys ?? [])];
  }
}

export function assertProductionRuntimeConfig(
  env: AppEnv,
  options: AssertProductionRuntimeConfigOptions,
): RuntimeConfigValidationResult {
  const productionLike = isProductionLikeRuntime(env);
  const runtimeMode = resolveRuntimeMode(env, options, productionLike);
  const persistenceMode = options.persistenceMode ?? 'not_applicable';
  const dryRun = options.dryRun ?? false;
  const workerTargets = [...(options.workerTargets ?? [])];
  const appVersion = options.appVersion ?? resolveAppVersion(env);

  if (!productionLike) {
    return {
      service: options.service,
      runtimeMode,
      runtimeModeKey: options.runtimeModeKey,
      persistenceMode,
      dryRun,
      workerTargets,
      appVersion,
      productionLike,
    };
  }

  if (runtimeMode !== 'fail_closed') {
    throw new RuntimeConfigError({
      code: 'RUNTIME_MODE_MUST_FAIL_CLOSED',
      service: options.service,
      message: `${options.service} production runtime requires ${options.runtimeModeKey}=fail_closed.`,
    });
  }

  const missingRequiredKeys = collectMissingRequiredKeys(
    env,
    options.requiredKeys ?? [],
  );
  if (missingRequiredKeys.length > 0) {
    throw new RuntimeConfigError({
      code: 'RUNTIME_REQUIRED_ENV_MISSING',
      service: options.service,
      missingKeys: missingRequiredKeys,
      message: `${options.service} production runtime is missing required env vars: ${missingRequiredKeys.join(', ')}.`,
    });
  }

  for (const group of options.requiredKeyGroups ?? []) {
    if (!hasAnyEnvValue(env, group.keys)) {
      throw new RuntimeConfigError({
        code: 'RUNTIME_REQUIRED_ENV_GROUP_MISSING',
        service: options.service,
        missingKeys: group.keys,
        message: `${options.service} production runtime requires at least one ${group.name} env var: ${group.keys.join(', ')}.`,
      });
    }
  }

  if (persistenceMode === 'in_memory' || persistenceMode === 'in-memory') {
    throw new RuntimeConfigError({
      code: 'RUNTIME_IN_MEMORY_FORBIDDEN',
      service: options.service,
      message: `${options.service} production runtime cannot use in-memory persistence.`,
    });
  }

  if (dryRun && options.prohibitDryRunInProduction !== false) {
    throw new RuntimeConfigError({
      code: 'RUNTIME_DRY_RUN_FORBIDDEN',
      service: options.service,
      message: `${options.service} production runtime cannot start in dry-run mode.`,
    });
  }

  if (
    options.prohibitSingleCycleAutorunInProduction &&
    options.autorun &&
    options.maxCyclesPerRun === 1
  ) {
    const maxCyclesKey = options.maxCyclesKey ?? 'MAX_CYCLES';
    throw new RuntimeConfigError({
      code: 'RUNTIME_AUTORUN_SINGLE_CYCLE_AMBIGUOUS',
      service: options.service,
      missingKeys: [maxCyclesKey],
      message:
        `${options.service} production autorun cannot use ${maxCyclesKey}=1 because one-cycle startup is ambiguous. ` +
        `Set ${maxCyclesKey}=0 for continuous mode or >1 for an explicit bounded run.`,
    });
  }

  return {
    service: options.service,
    runtimeMode,
    runtimeModeKey: options.runtimeModeKey,
    persistenceMode,
    dryRun,
    workerTargets,
    appVersion,
    productionLike,
  };
}

export function isProductionLikeRuntime(env: Pick<AppEnv, 'NODE_ENV' | 'UNIT_TALK_APP_ENV'>) {
  return (
    env.UNIT_TALK_APP_ENV === 'production' ||
    env.UNIT_TALK_APP_ENV === 'staging' ||
    env.NODE_ENV === 'production'
  );
}

export function resolveAppVersion(
  env: Pick<
    AppEnv,
    | 'UNIT_TALK_DEPLOYMENT_ID'
    | 'UNIT_TALK_GIT_SHA'
    | 'UNIT_TALK_SCORER_RUNTIME_VERSION'
  >,
) {
  return (
    env.UNIT_TALK_DEPLOYMENT_ID?.trim() ||
    env.UNIT_TALK_GIT_SHA?.trim() ||
    env.UNIT_TALK_SCORER_RUNTIME_VERSION?.trim() ||
    'unknown'
  );
}

export function createRuntimeConfigFailureLogFields(
  env: AppEnv,
  options: AssertProductionRuntimeConfigOptions,
  error: RuntimeConfigError,
): RuntimeConfigFailureLogFields {
  return {
    event: 'startup_config_invalid',
    service: error.service,
    category: categorizeRuntimeConfigError(error),
    runtimeModeKey: options.runtimeModeKey,
    runtimeMode: readEnvString(env, options.runtimeModeKey)?.trim().toLowerCase() || 'unset',
    productionLike: isProductionLikeRuntime(env),
    persistenceMode: options.persistenceMode ?? 'not_applicable',
    dryRun: options.dryRun ?? false,
    autorun: options.autorun ?? null,
    maxCyclesPerRun: options.maxCyclesPerRun ?? null,
    missingKeys: [...error.missingKeys],
    message: error.message,
  };
}

function categorizeRuntimeConfigError(
  error: Pick<RuntimeConfigError, 'code' | 'missingKeys'>,
): RuntimeConfigFailureCategory {
  switch (error.code) {
    case 'RUNTIME_MODE_REQUIRED':
    case 'RUNTIME_MODE_INVALID':
    case 'RUNTIME_MODE_MUST_FAIL_CLOSED':
      return 'runtime_mode';
    case 'RUNTIME_IN_MEMORY_FORBIDDEN':
      return 'persistence_mode';
    case 'RUNTIME_DRY_RUN_FORBIDDEN':
      return 'dry_run';
    case 'RUNTIME_AUTORUN_SINGLE_CYCLE_AMBIGUOUS':
      return 'execution_mode';
    case 'RUNTIME_REQUIRED_ENV_GROUP_MISSING':
      return 'service_auth';
    case 'RUNTIME_REQUIRED_ENV_MISSING':
      return error.missingKeys.every(isSupabaseKey)
        ? 'database_credentials'
        : error.missingKeys.some(isServiceAuthKey)
          ? 'service_auth'
          : 'required_env';
  }
}

function resolveRuntimeMode(
  env: AppEnv,
  options: AssertProductionRuntimeConfigOptions,
  productionLike: boolean,
): RuntimeMode {
  const configured = readEnvString(env, options.runtimeModeKey)?.trim().toLowerCase();

  if (!configured) {
    if (productionLike) {
      throw new RuntimeConfigError({
        code: 'RUNTIME_MODE_REQUIRED',
        service: options.service,
        missingKeys: [options.runtimeModeKey],
        message: `${options.service} production runtime requires explicit ${options.runtimeModeKey}=fail_closed.`,
      });
    }

    return options.defaultRuntimeMode ?? 'fail_open';
  }

  if (configured === 'fail_closed' || configured === 'fail_open') {
    return configured;
  }

  throw new RuntimeConfigError({
    code: 'RUNTIME_MODE_INVALID',
    service: options.service,
    message: `${options.service} runtime mode ${options.runtimeModeKey} must be fail_open or fail_closed.`,
  });
}

function collectMissingRequiredKeys(env: AppEnv, keys: readonly string[]) {
  return keys.filter((key) => !readEnvString(env, key)?.trim());
}

function hasAnyEnvValue(env: AppEnv, keys: readonly string[]) {
  return keys.some((key) => Boolean(readEnvString(env, key)?.trim()));
}

function isSupabaseKey(key: string) {
  return (
    key === 'SUPABASE_URL' ||
    key === 'SUPABASE_ANON_KEY' ||
    key === 'SUPABASE_SERVICE_ROLE_KEY'
  );
}

function isServiceAuthKey(key: string) {
  return (
    key.startsWith('UNIT_TALK_API_KEY_') ||
    key === 'UNIT_TALK_CC_API_KEY' ||
    key === 'UNIT_TALK_INGESTOR_API_KEY' ||
    key === 'UNIT_TALK_BOT_API_KEY'
  );
}

function readEnvString(env: AppEnv, key: string) {
  const value = (env as unknown as Record<string, string | string[] | undefined>)[key];
  if (Array.isArray(value)) {
    return value.length > 0 ? value.join(',') : undefined;
  }

  return value;
}

function optionalEnv(key: string, merged: Map<string, string>) {
  const value = readEnvValue(key, merged);
  return value && value.length > 0 ? value : undefined;
}

function readEnvValue(key: string, merged: Map<string, string>) {
  const processValue = process.env[key];
  if (processValue && processValue.length > 0) {
    return processValue;
  }

  return merged.get(key);
}

function normalizeNodeEnv(value: string | undefined): AppEnv['NODE_ENV'] {
  if (value === 'test' || value === 'production') {
    return value;
  }

  return 'development';
}

function normalizeAppEnv(value: string | undefined): AppEnv['UNIT_TALK_APP_ENV'] {
  if (value === 'ci' || value === 'staging' || value === 'production') {
    return value;
  }

  return 'local';
}

function collectConfiguredSgoApiKeys(
  ...sources: Array<Array<[string, string]> | string | undefined>
) {
  const configured: string[] = [];
  const seen = new Set<string>();

  for (const source of sources) {
    if (typeof source === 'string') {
      for (const value of source.split(',')) {
        pushUniqueSgoKey(configured, seen, value);
      }
      continue;
    }

    for (const [key, value] of source ?? []) {
      if (key !== 'SGO_API_KEY' && key !== 'SGO_API_KEY_FALLBACK') {
        continue;
      }
      pushUniqueSgoKey(configured, seen, value);
    }
  }

  return configured;
}

function pushUniqueSgoKey(target: string[], seen: Set<string>, rawValue: string) {
  const value = rawValue.trim();
  if (!value || seen.has(value)) {
    return;
  }

  seen.add(value);
  target.push(value);
}

/**
 * How often games with an open pick are checked, or null when that is off. The collector reads
 * their prices and the API judges them at this pace. Anything but 60000 to 300000 is off.
 */
export function openPickCheckMs(env: Pick<AppEnv, 'UNIT_TALK_OPEN_PICK_CHECK_MS'>): number | null {
  const raw = env.UNIT_TALK_OPEN_PICK_CHECK_MS?.trim() ?? '';
  const ms = Number(raw);
  return /^\d+$/.test(raw) && ms >= 60_000 && ms <= 300_000 ? ms : null;
}
