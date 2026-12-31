import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  type ObjectStoreConfig,
  resolveObjectStoreConfig,
  resolveResearchObjectStoreConfig,
  researchForbiddenPresent,
  WAREHOUSE_ENV_KEYS,
} from './config.js';

/**
 * The object-storage boundary.
 *
 * Two implementations satisfy one interface: `S3ObjectStore` for Hetzner Object
 * Storage (or any S3-compatible endpoint), and `LocalObjectStore` for tests and
 * for `--dry-run`. They are interchangeable on purpose -- every fail-closed
 * verification test in this lane runs against the local store, so the
 * verification logic is proven without a bucket, and the S3 implementation is
 * then the only thing left needing live credentials.
 *
 * Writes are whole-object PUTs. That matters for retry safety: a single-part PUT
 * is atomic at the object level, so a conveyor run interrupted mid-upload leaves
 * either the previous object or no object -- never a truncated one that a later
 * checksum would have to catch.
 */

export interface ObjectHead {
  key: string;
  size: number;
  /** Changes whenever the stored bytes change. */
  etag: string;
}

/** What has to be stored at a key for a write to go ahead: nothing, or exactly the object with this etag. */
export type PutCondition = { etag: string | null };

/** The object at the key isn't the one the write was allowed to replace. Nothing was written. */
export class ObjectChangedError extends Error {
  constructor(key: string) {
    super(`${key} was written by someone else; nothing was replaced`);
    this.name = 'ObjectChangedError';
  }
}

export interface ObjectStore {
  readonly bucket: string;
  describe(): { kind: 's3' | 'local'; bucket: string; endpoint: string | null };
  /**
   * Returns the new object's etag. With a condition, the check and the write are one step in the store,
   * so another writer can't get in between.
   */
  put(key: string, body: Buffer, contentType: string, condition?: PutCondition): Promise<string>;
  head(key: string): Promise<ObjectHead | null>;
  get(key: string): Promise<Buffer | null>;
  list(prefix: string): Promise<string[]>;
  /** A URI the DuckDB read path can glob over. */
  uriFor(key: string): string;
  /** The base URI of the bucket, without a trailing slash. */
  baseUri(): string;
}

export function sha256Hex(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

export function sha256File(filePath: string): { sha256: string; size: number } {
  const body = fs.readFileSync(filePath);
  return { sha256: sha256Hex(body), size: body.byteLength };
}

/** Rejects keys that could escape the bucket prefix or address a parent path. */
function assertSafeKey(key: string): string {
  if (typeof key !== 'string' || key.length === 0) {
    throw new Error('object key must be a non-empty string');
  }
  if (key.startsWith('/') || key.includes('..') || key.includes('//') || /\\/.test(key)) {
    throw new Error(`unsafe object key: ${JSON.stringify(key)}`);
  }
  return key;
}

function localEtag(body: Buffer): string {
  return `"${sha256Hex(body)}"`;
}

export class LocalObjectStore implements ObjectStore {
  readonly bucket: string;
  private readonly root: string;

  constructor(root: string, bucket = 'local') {
    this.root = path.resolve(root);
    this.bucket = bucket;
  }

  describe(): { kind: 'local'; bucket: string; endpoint: string | null } {
    return { kind: 'local', bucket: this.bucket, endpoint: null };
  }

  private pathFor(key: string): string {
    return path.join(this.root, assertSafeKey(key));
  }

  // `contentType` is part of the `ObjectStore` contract and is ignored here: a
  // directory has nowhere to record it. Accepting it keeps every caller's call
  // shape identical across the local and S3 stores, so a test written against
  // one is a test of the other.
  async put(key: string, body: Buffer, _contentType?: string, condition?: PutCondition): Promise<string> {
    const target = this.pathFor(key);
    // Nothing below awaits, so the check and the write are one step within this process.
    if (condition) {
      const stored = fs.existsSync(target) ? localEtag(fs.readFileSync(target)) : null;
      if (stored !== condition.etag) throw new ObjectChangedError(key);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // Write-then-rename so a local run has the same atomicity story as a
    // single-part S3 PUT; a partially written file is never observable at the key.
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, target);
    return localEtag(body);
  }

  async head(key: string): Promise<ObjectHead | null> {
    const target = this.pathFor(key);
    if (!fs.existsSync(target)) {
      return null;
    }
    const body = fs.readFileSync(target);
    return { key, size: body.byteLength, etag: localEtag(body) };
  }

  async get(key: string): Promise<Buffer | null> {
    const target = this.pathFor(key);
    return fs.existsSync(target) ? fs.readFileSync(target) : null;
  }

  async list(prefix: string): Promise<string[]> {
    const base = path.join(this.root, prefix.replace(/^\/+/, ''));
    const out: string[] = [];
    const walk = (dir: string): void => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else out.push(path.relative(this.root, full).split(path.sep).join('/'));
      }
    };
    walk(base);
    return out.sort();
  }

  uriFor(key: string): string {
    return this.pathFor(key);
  }

  baseUri(): string {
    return this.root;
  }
}

interface S3ClientLike {
  send(command: unknown): Promise<unknown>;
}

/**
 * S3-compatible store. The AWS SDK is imported lazily so that every pure test
 * in this lane -- layout, manifest, verification, conveyor planning -- runs
 * without loading it, and so a checkout with no warehouse credentials can still
 * run `pnpm test`.
 */
export class S3ObjectStore implements ObjectStore {
  readonly bucket: string;
  private readonly config: ObjectStoreConfig;
  private client: S3ClientLike | null = null;
  private commands: Record<string, new (input: unknown) => unknown> | null = null;

  constructor(config: ObjectStoreConfig) {
    this.config = config;
    this.bucket = config.bucket;
  }

  describe(): { kind: 's3'; bucket: string; endpoint: string } {
    return { kind: 's3', bucket: this.bucket, endpoint: this.config.endpoint };
  }

  private async ensureClient(): Promise<{
    client: S3ClientLike;
    commands: Record<string, new (input: unknown) => unknown>;
  }> {
    if (this.client && this.commands) {
      return { client: this.client, commands: this.commands };
    }
    const mod = (await import('@aws-sdk/client-s3')) as unknown as Record<
      string,
      new (input: unknown) => unknown
    >;
    const S3Client = mod.S3Client;
    this.client = new S3Client({
      endpoint: this.config.endpoint,
      region: this.config.region,
      forcePathStyle: this.config.forcePathStyle,
      credentials: {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
      },
    }) as unknown as S3ClientLike;
    this.commands = mod;
    return { client: this.client, commands: this.commands };
  }

  async put(key: string, body: Buffer, contentType: string, condition?: PutCondition): Promise<string> {
    assertSafeKey(key);
    const { client, commands } = await this.ensureClient();
    try {
      const response = (await client.send(
        new commands.PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          // Let the service reject a corrupted transfer rather than discovering
          // it later during checksum verification.
          ChecksumSHA256: createHash('sha256').update(body).digest('base64'),
          ...(condition && (condition.etag === null ? { IfNoneMatch: '*' } : { IfMatch: bareEtag(condition.etag) })),
        }),
      )) as { ETag?: string };
      return requireEtag(response.ETag, key);
    } catch (error) {
      if (condition && isConditionFailure(error)) throw new ObjectChangedError(key);
      throw error;
    }
  }

  async head(key: string): Promise<ObjectHead | null> {
    assertSafeKey(key);
    const { client, commands } = await this.ensureClient();
    try {
      const response = (await client.send(
        new commands.HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      )) as { ContentLength?: number; ETag?: string };
      return { key, size: Number(response.ContentLength ?? 0), etag: requireEtag(response.ETag, key) };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async get(key: string): Promise<Buffer | null> {
    assertSafeKey(key);
    const { client, commands } = await this.ensureClient();
    try {
      const response = (await client.send(
        new commands.GetObjectCommand({ Bucket: this.bucket, Key: key }),
      )) as { Body?: { transformToByteArray(): Promise<Uint8Array> } };
      if (!response.Body) return null;
      return Buffer.from(await response.Body.transformToByteArray());
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async list(prefix: string): Promise<string[]> {
    const { client, commands } = await this.ensureClient();
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const response = (await client.send(
        new commands.ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      )) as {
        Contents?: Array<{ Key?: string }>;
        NextContinuationToken?: string;
        IsTruncated?: boolean;
      };
      for (const entry of response.Contents ?? []) {
        if (entry.Key) keys.push(entry.Key);
      }
      token = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (token);
    return keys.sort();
  }

  uriFor(key: string): string {
    return `s3://${this.bucket}/${assertSafeKey(key)}`;
  }

  baseUri(): string {
    return `s3://${this.bucket}`;
  }
}

function requireEtag(etag: string | undefined, key: string): string {
  if (!etag) throw new Error(`the object store returned no etag for ${key}`);
  return etag;
}

/**
 * Hetzner (Ceph) compares a PUT's If-Match with the etag without its quotes, so the quoted form it returns itself never
 * matches. A store that wants the quotes refuses the write: the conveyor's check then stops the run, nothing is replaced.
 */
function bareEtag(etag: string): string {
  return etag.replace(/^"(.*)"$/, '$1');
}

/** 412: the stored object differs. 409: another write is in progress. 404: the object to replace is gone. */
function isConditionFailure(error: unknown): boolean {
  const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
  return status === 412 || status === 409 || status === 404;
}

function isNotFound(error: unknown): boolean {
  const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NotFound' || e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404;
}

export type StoreResolution =
  | { ok: true; store: ObjectStore }
  | { ok: false; code: string; missing: string[]; message: string };

/**
 * Resolve the store the current environment is configured for. A local root is
 * honoured only when it is set explicitly -- there is no implicit fallback from
 * "S3 not configured" to "write it to a directory", because that fallback is
 * precisely how an archive comes to exist nowhere while a manifest says it does.
 */
export function createObjectStoreFromEnv(env: NodeJS.ProcessEnv = process.env): StoreResolution {
  const localRoot = env[WAREHOUSE_ENV_KEYS.localRoot];
  if (typeof localRoot === 'string' && localRoot.trim().length > 0) {
    return { ok: true, store: new LocalObjectStore(localRoot.trim(), 'local-warehouse') };
  }
  const resolved = resolveObjectStoreConfig(env);
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code,
      missing: resolved.missing,
      message: resolved.message,
    };
  }
  return { ok: true, store: new S3ObjectStore(resolved.config) };
}

/**
 * The store a research or read command reads through: the reader key only.
 * The refusal comes first, ahead of the local-root branch too, so a research
 * command started beside the writer does not run even against a directory.
 */
export function createResearchObjectStoreFromEnv(env: NodeJS.ProcessEnv = process.env): StoreResolution {
  const forbidden = researchForbiddenPresent(env);
  const localRoot = env[WAREHOUSE_ENV_KEYS.localRoot];
  if (forbidden.length === 0 && typeof localRoot === 'string' && localRoot.trim().length > 0) {
    return { ok: true, store: new LocalObjectStore(localRoot.trim(), 'local-warehouse') };
  }
  const resolved = resolveResearchObjectStoreConfig(env);
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code,
      missing: resolved.missing,
      message: resolved.message,
    };
  }
  return { ok: true, store: new S3ObjectStore(resolved.config) };
}
