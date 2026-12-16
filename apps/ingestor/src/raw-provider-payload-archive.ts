import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { RawPayloadRepository } from '@unit-talk/db';

import type { ProviderPayloadArchiveMode } from './provider-ingestion-policy.js';
import type { RawPayloadCollector } from './raw-payload-collector.js';
import {
  buildOversizedArchiveMetadata,
  isPayloadOversized,
  resolveArchiveWriteTimeoutMs,
  resolveMaxArchivePayloadBytes,
  serializedPayloadBytes,
  withArchiveWriteTimeout,
} from './archive-payload-guard.js';

/**
 * The most the saved reply files may take up, together. They sit on the production host's own disk,
 * next to the API and worker, and nothing else deletes them between deploys. (WORK-2026121520)
 */
export const SPOOL_MAX_BYTES = 5_000_000_000;
/** Every save lists the files, so a long run of small ones is limited by number. */
export const SPOOL_MAX_FILES = 10_000;

export interface SpoolLimits {
  maxBytes: number;
  maxFiles: number;
}

export const DEFAULT_SPOOL_LIMITS: SpoolLimits = {
  maxBytes: SPOOL_MAX_BYTES,
  maxFiles: SPOOL_MAX_FILES,
};

/**
 * Only files named the way this module names them are ever counted or deleted. A crash can leave
 * a `.partial` one behind. (WORK-2026121527)
 */
const SPOOL_FILE_NAME = /-(?:odds|results)-\d{4}-\d{2}-\d{2}T[\dZ-]+\.json(?:\.partial)?$/;

export interface ArchiveLogger {
  warn?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface RawProviderPayloadArchiveInput {
  providerKey: string;
  league: string;
  runId: string;
  snapshotAt: string;
  kind: 'odds' | 'results';
  /** The pages, when they were kept. Otherwise pass `collector`. */
  payload?: unknown;
  /** Measured the pages as they arrived, without keeping them. (WORK-2026121527) */
  collector?: RawPayloadCollector;
  spoolDir: string;
  rawPayloadsRepository: RawPayloadRepository;
  /** Raw HTTP response text captured before JSON.parse — used as the hash source. */
  rawBody?: string;
  /** Provider event IDs for this snapshot, recorded in compact metadata when oversized. */
  eventIds?: string[];
  /** Override the oversize cap (defaults to env / 1 MB). */
  maxPayloadBytes?: number;
  /** Override the per-write timeout (defaults to env / 5 s). */
  writeTimeoutMs?: number;
  /** Override the limits on the saved reply files (for tests). */
  spoolLimits?: SpoolLimits;
  logger?: ArchiveLogger;
}

export interface RawProviderPayloadArchiveResult {
  archivePath: string | null;
  archivedAt: string;
  payloadHash: string;
  /** True when the payload exceeded the cap and only compact metadata was written. */
  oversized: boolean;
  payloadBytes: number;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** Reply files being written now, and the size each may reach. Counted, never deleted. */
const openSpoolFiles = new Map<string, number>();

/**
 * Lets `file` grow to `bytes`, deleting the oldest files until it fits. Throws when it cannot, so
 * the caller saves nothing. The caller must call `closeSpoolFile` when it stops writing.
 */
export async function makeRoomInSpool(
  spoolDir: string,
  file: string,
  bytes: number,
  limits: SpoolLimits,
): Promise<void> {
  if (bytes > limits.maxBytes) {
    throw new Error(`reply of ${bytes}B is larger than the ${limits.maxBytes}B limit`);
  }
  const root = path.resolve(spoolDir);
  openSpoolFiles.set(path.resolve(file), bytes);
  let totalBytes = 0;
  let count = 0;
  for (const [open, size] of openSpoolFiles) {
    if (open.startsWith(root + path.sep)) {
      totalBytes += size;
      count += 1;
    }
  }

  const files: { file: string; bytes: number; savedAt: number }[] = [];
  for (const entry of await fs.promises.readdir(root, { recursive: true, withFileTypes: true })) {
    const saved = path.join(entry.parentPath, entry.name);
    if (entry.isFile() && SPOOL_FILE_NAME.test(entry.name) && !openSpoolFiles.has(saved)) {
      const stat = await fs.promises.lstat(saved);
      files.push({ file: saved, bytes: stat.size, savedAt: stat.mtimeMs });
      totalBytes += stat.size;
      count += 1;
    }
  }
  files.sort((a, b) => a.savedAt - b.savedAt);

  for (const oldest of files) {
    if (totalBytes <= limits.maxBytes && count <= limits.maxFiles) {
      return;
    }
    await fs.promises.unlink(oldest.file);
    totalBytes -= oldest.bytes;
    count -= 1;
  }
  if (totalBytes > limits.maxBytes || count > limits.maxFiles) {
    throw new Error('the replies being saved now already fill the limit');
  }
}

export function closeSpoolFile(file: string): void {
  openSpoolFiles.delete(path.resolve(file));
}

/** Not every caller has a logger, and an unsaved reply must never be silent. */
export function warnReplyNotSaved(label: string, error: unknown, logger?: ArchiveLogger): void {
  (logger ?? console).warn?.(
    `[ingestor] reply file not saved for ${label}: ` +
      (error instanceof Error ? error.message : String(error)),
  );
}

export function resolveArchiveSpoolPath(input: {
  spoolDir: string;
  providerKey: string;
  league: string;
  runId: string;
  kind: 'odds' | 'results';
  snapshotAt: string;
}): string {
  const stamp = input.snapshotAt.replace(/[:.]/g, '-');
  return path.join(
    input.spoolDir,
    input.providerKey,
    input.league,
    `${input.runId}-${input.kind}-${stamp}.json`,
  );
}

export async function archiveRawProviderPayload(
  input: RawProviderPayloadArchiveInput,
): Promise<RawProviderPayloadArchiveResult> {
  // Hash the raw provider response bytes before any transformation.
  // rawBody is the unparsed HTTP response text; fall back to JSON.stringify only
  // when rawBody is unavailable (e.g. in tests that don't go through the HTTP layer).
  const collected = input.collector?.finish();
  const serialized = collected
    ? null
    : input.rawBody ?? JSON.stringify(input.payload);
  const payloadHash = collected?.payloadHash ?? sha256Hex(serialized ?? '');
  const payloadBytes =
    collected?.payloadBytes ?? serializedPayloadBytes(serialized ?? '');

  const maxPayloadBytes = input.maxPayloadBytes ?? resolveMaxArchivePayloadBytes();
  const writeTimeoutMs = input.writeTimeoutMs ?? resolveArchiveWriteTimeoutMs();
  const payload = collected ? collected.pages : input.payload;
  // Pages that were not kept can only be recorded as too large.
  const oversized =
    isPayloadOversized(payloadBytes, maxPayloadBytes) ||
    collected?.pages === null;

  // UTV2-1294: never insert an oversized blob as one giant JSON value through PostgREST —
  // it exceeds the 120 s statement_timeout and starves the settlement path. Write compact
  // "payload_too_large" metadata instead (jsonb column, no migration). The full body is
  // still spooled to disk best-effort below for forensics.
  const payloadToWrite: unknown = oversized
    ? buildOversizedArchiveMetadata({
        provider: input.providerKey,
        league: input.league,
        kind: input.kind,
        payloadBytes,
        maxPayloadBytes,
        payloadHash,
        snapshotAt: input.snapshotAt,
        ...(input.eventIds ? { eventIds: input.eventIds } : {}),
      })
    : payload;

  if (oversized) {
    input.logger?.warn?.(
      `[ingestor] archive payload_too_large for ${input.providerKey}/${input.league}/${input.kind}: ` +
        `${payloadBytes}B > ${maxPayloadBytes}B cap — wrote compact metadata instead of the giant blob`,
      {
        healthCode: 'ARCHIVE_PAYLOAD_TOO_LARGE',
        provider: input.providerKey,
        league: input.league,
        kind: input.kind,
        payloadBytes,
        maxPayloadBytes,
        payloadHash,
      },
    );
  }

  // DB write (primary) is bounded by a short timeout so a slow/hung write can never
  // consume the statement-timeout window. The caller wraps this in fail-open handling
  // (archive/telemetry is never allowed to block the settlement-critical path).
  await withArchiveWriteTimeout(
    () =>
      input.rawPayloadsRepository.insert({
        providerKey: input.providerKey,
        league: input.league,
        runId: input.runId,
        kind: input.kind,
        payloadHash,
        payload: payloadToWrite,
        snapshotAt: input.snapshotAt,
      }),
    writeTimeoutMs,
    `raw_payloads:${input.league}:${input.kind}`,
  );

  // Disk spool is secondary / best-effort — never blocks ingestion. The full body is
  // spooled even when oversized so forensics are not lost when the DB holds only metadata.
  let archivePath: string | null = null;
  if (input.collector) {
    archivePath = await input.collector.keepSpool();
  } else {
    const file = resolveArchiveSpoolPath(input);
    const body = `${serialized}\n`;
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await makeRoomInSpool(
        input.spoolDir,
        file,
        Buffer.byteLength(body),
        input.spoolLimits ?? DEFAULT_SPOOL_LIMITS,
      );
      await fs.promises.writeFile(file, body, 'utf8');
      archivePath = file;
    } catch (error) {
      // A full disk leaves a partial file behind.
      await fs.promises.rm(file, { force: true }).catch(() => undefined);
      warnReplyNotSaved(`${input.providerKey}/${input.league}/${input.kind}`, error, input.logger);
    } finally {
      closeSpoolFile(file);
    }
  }

  return {
    archivePath,
    archivedAt: new Date().toISOString(),
    payloadHash,
    oversized,
    payloadBytes,
  };
}

export function shouldBlockOnArchiveFailure(mode: ProviderPayloadArchiveMode) {
  return mode === 'fail_closed';
}
