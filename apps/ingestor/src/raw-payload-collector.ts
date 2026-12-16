import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  resolveMaxArchivePayloadBytes,
  serializedPayloadBytes,
} from './archive-payload-guard.js';
import {
  closeSpoolFile,
  DEFAULT_SPOOL_LIMITS,
  makeRoomInSpool,
  warnReplyNotSaved,
  type ArchiveLogger,
  type SpoolLimits,
} from './raw-provider-payload-archive.js';

/** Where the disk copy goes. */
export interface ReplySpool {
  /** The folder the limits apply to. */
  dir: string;
  /** The copy's final name, inside `dir`. */
  file: string;
  /** Names the reply in a warning, for example `sgo/NBA/odds`. */
  label: string;
  logger?: ArchiveLogger;
  /** Override the limits on the saved reply files (for tests). */
  limits?: SpoolLimits;
}

/** What the archive needs to know about a fetch whose pages were not kept. */
export interface CollectedRawPayload {
  /** SHA-256 and size of the raw response bodies joined with a newline. */
  payloadHash: string;
  payloadBytes: number;
  /** SHA-256 and size of `JSON.stringify(pages)`. Meaningless unless `measureJson`. */
  jsonHash: string;
  jsonBytes: number;
  /** Every page, or null once the pages are too large to store in the database. */
  pages: unknown[] | null;
}

/**
 * Measures SGO pages one at a time so the raw text of a whole slate is never held in
 * memory. (WORK-2026121527)
 *
 * The archive record is the same as if every page had been kept: one record per fetch
 * phase, hashed over every raw byte, with the pages themselves when they fit under the
 * database cap. The disk copy is written as the pages arrive and only gets its final
 * name once the database record is stored. It stays inside the limits on saved reply
 * files while it grows, not only once it is finished.
 */
export class RawPayloadCollector {
  private readonly bodyHash = crypto.createHash('sha256');
  private readonly jsonHash = crypto.createHash('sha256').update('[');
  private readonly maxPayloadBytes = resolveMaxArchivePayloadBytes();
  private bodyBytes = 0;
  private jsonBytes = 2;
  private pageCount = 0;
  private pages: unknown[] | null = [];
  private spooledBytes = 0;
  private reservedBytes = 0;
  private collected: CollectedRawPayload | null = null;

  constructor(
    /** Null once there is nothing left to save, and from the start when no copy is wanted. */
    private target: ReplySpool | null,
    private readonly options: { measureJson: boolean },
  ) {}

  async add(payload: unknown, rawBody: string): Promise<void> {
    if (this.collected) {
      throw new Error('raw payload collector is already closed');
    }
    const separator = this.pageCount > 0;
    this.pageCount += 1;

    const body = separator ? `\n${rawBody}` : rawBody;
    this.bodyHash.update(body);
    this.bodyBytes += serializedPayloadBytes(body);

    if (this.options.measureJson) {
      const json = `${separator ? ',' : ''}${JSON.stringify(payload) ?? 'null'}`;
      this.jsonHash.update(json);
      this.jsonBytes += serializedPayloadBytes(json);
    }

    // The archive record is sized by the raw text and the snapshot by the JSON, so the
    // pages are needed until both are over the cap.
    if (
      this.bodyBytes > this.maxPayloadBytes &&
      (!this.options.measureJson || this.jsonBytes > this.maxPayloadBytes)
    ) {
      this.pages = null;
    }
    this.pages?.push(payload);

    await this.spool(body);
  }

  finish(): CollectedRawPayload {
    this.collected ??= {
      payloadHash: this.bodyHash.digest('hex'),
      payloadBytes: this.bodyBytes,
      jsonHash: this.jsonHash.update(']').digest('hex'),
      jsonBytes: this.jsonBytes,
      pages: this.pages,
    };
    this.pages = null;
    return this.collected;
  }

  /** Gives the disk copy its final name. Best effort, like every disk copy. */
  async keepSpool(): Promise<string | null> {
    await this.spool('\n');
    const target = this.target;
    if (!target) {
      return null;
    }
    const partial = `${target.file}.partial`;
    try {
      await fs.promises.rename(partial, target.file);
      this.target = null;
      closeSpoolFile(partial);
      return target.file;
    } catch (error) {
      await this.abandonSpool(error);
      return null;
    }
  }

  /** Removes the disk copy of a fetch that was never archived. */
  async discardSpool(): Promise<void> {
    const target = this.target;
    this.target = null;
    if (target) {
      const partial = `${target.file}.partial`;
      await fs.promises.rm(partial, { force: true }).catch(() => undefined);
      closeSpoolFile(partial);
    }
  }

  private async spool(text: string): Promise<void> {
    const target = this.target;
    if (!target) {
      return;
    }
    const partial = `${target.file}.partial`;
    const limits = target.limits ?? DEFAULT_SPOOL_LIMITS;
    const size = this.spooledBytes + Buffer.byteLength(text);
    try {
      await fs.promises.mkdir(path.dirname(partial), { recursive: true });
      if (size > this.reservedBytes) {
        // Making room lists every saved file, so ask for 1% of the limit more than needed
        // and do it once every few pages.
        const ahead = Math.min(size + Math.floor(limits.maxBytes / 100), limits.maxBytes);
        const reserve = Math.max(size, ahead);
        await makeRoomInSpool(target.dir, partial, reserve, limits);
        this.reservedBytes = reserve;
      }
      await fs.promises.appendFile(partial, text, 'utf8');
      this.spooledBytes = size;
    } catch (error) {
      await this.abandonSpool(error);
    }
  }

  private async abandonSpool(error: unknown): Promise<void> {
    if (this.target) {
      warnReplyNotSaved(this.target.label, error, this.target.logger);
    }
    await this.discardSpool();
  }
}
