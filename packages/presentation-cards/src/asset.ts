import { createHash } from 'node:crypto';
import {
  mkdir,
  readFile,
  writeFile,
  readdir,
  stat,
  unlink,
  rename,
} from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  admittedUrl,
  ART_DEPLOYMENT_SCOPE,
  parseRightsPolicy,
  type RightsPolicy,
  type RightsStatus,
} from './art-rights.js';
export const sha256 = (bytes: string | Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');
export interface CachedArt {
  participantId: string;
  sourceUrl: string;
  dataUri: string;
  sha256: string;
  rightsStatus: RightsStatus;
}
export interface AssetOptions {
  cacheDir: string;
  rightsPolicy: RightsPolicy;
  scope?: string;
  ttlMs?: number;
  timeoutMs?: number;
  byteCap?: number;
  now?: number;
  fetchImpl?: typeof fetch;
  logo?: boolean;
  /** Longest side of the saved copy. Default 400. */
  maxSide?: number;
  /** Refuse a larger picture before it is unpacked. Default 4096. */
  maxSourceSide?: number;
  /** Files to treat as "no photo", by the sha256 of the bytes as downloaded. */
  refusedSha256?: readonly string[];
  /** Count `timeoutMs` from the start of the call, so a slow saved copy is covered too. */
  timeFromStart?: boolean;
  /** Receives a promise that settles, and never rejects, once all work has really finished, even after the time limit. */
  onWork?: (work: Promise<void>) => void;
}
const artKey = (
  participantId: string,
  url: string,
  opts: AssetOptions,
): string =>
  sha256(
    `${participantId}|${url}${opts.maxSide === undefined ? '' : `|${opts.maxSide}`}`,
  );
interface Sidecar {
  participantId: string;
  sourceUrl: string;
  fetchedAt: number;
  accessedAt: number;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  extension: string;
}
export function magic(bytes: Uint8Array): 'png' | 'jpeg' | 'webp' | null {
  const b = Buffer.from(bytes);
  if (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return 'png';
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return 'jpeg';
  if (
    b.toString('ascii', 0, 4) === 'RIFF' &&
    b.toString('ascii', 8, 12) === 'WEBP'
  )
    return 'webp';
  return null;
}
export async function validatedArt(
  participantId: string,
  sourceUrl: string,
  bytes: Buffer,
  rightsPolicy: RightsPolicy,
  scope: string = ART_DEPLOYMENT_SCOPE,
  maxSourceSide = 4096,
): Promise<CachedArt | null> {
  parseRightsPolicy(rightsPolicy);
  try {
    const rightsStatus = admittedUrl(sourceUrl, rightsPolicy, scope);
    const kind = magic(bytes);
    if (!rightsStatus || !kind || bytes.length > 2 * 1024 * 1024) return null;
    const meta = await sharp(bytes, {
      limitInputPixels: 4096 * 4096,
    }).metadata();
    if (
      !meta.width ||
      !meta.height ||
      Math.min(meta.width, meta.height) < 64 ||
      Math.max(meta.width, meta.height) > maxSourceSide
    )
      return null;
    await sharp(bytes).raw().toBuffer();
    // librsvg's embedded-image support is portable for PNG; keep WebP on disk, embed decoded PNG.
    const embedded =
      kind === 'webp' ? await sharp(bytes).png().toBuffer() : bytes;
    const embeddedKind = kind === 'webp' ? 'png' : kind;
    return {
      participantId,
      sourceUrl,
      dataUri: `data:image/${embeddedKind};base64,${embedded.toString('base64')}`,
      sha256: sha256(embedded),
      rightsStatus,
    };
  } catch {
    return null;
  }
}
/** Pure final gate: even a valid cache entry may belong to a different participant or policy. */
export function usableArt(
  asset: CachedArt | undefined,
  participantId: string,
  rightsPolicy: RightsPolicy,
  scope: string = ART_DEPLOYMENT_SCOPE,
): CachedArt | null {
  parseRightsPolicy(rightsPolicy);
  if (
    !asset ||
    asset.participantId !== participantId ||
    admittedUrl(asset.sourceUrl, rightsPolicy, scope) !== asset.rightsStatus
  )
    return null;
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(
    asset.dataUri,
  );
  if (!match) return null;
  const bytes = Buffer.from(match[2]!, 'base64');
  return magic(bytes) && sha256(bytes) === asset.sha256 ? asset : null;
}
// Serializes disk mutations, including concurrent inserts and eviction.
let diskQueue: Promise<unknown> = Promise.resolve();
function serialized<T>(action: () => Promise<T>): Promise<T> {
  const result = diskQueue.then(action);
  diskQueue = result.catch(() => undefined);
  return result;
}
async function entries(
  dir: string,
): Promise<{ name: string; meta: Sidecar }[]> {
  const result: { name: string; meta: Sidecar }[] = [];
  for (const name of await readdir(dir))
    if (name.endsWith('.json')) {
      try {
        result.push({
          name: name.slice(0, -5),
          meta: JSON.parse(await readFile(join(dir, name), 'utf8')) as Sidecar,
        });
      } catch {
        /* Invalid sidecars are never served. */
      }
    }
  return result;
}
export async function artCacheSize(cacheDir: string): Promise<number> {
  try {
    return (
      await Promise.all(
        (await readdir(cacheDir)).map(
          async (name) => (await stat(join(cacheDir, name))).size,
        ),
      )
    ).reduce((a, b) => a + b, 0);
  } catch {
    return 0;
  }
}
async function evict(dir: string, cap: number): Promise<void> {
  for (const entry of (await entries(dir)).sort(
    (a, b) =>
      a.meta.accessedAt - b.meta.accessedAt || a.name.localeCompare(b.name),
  )) {
    if ((await artCacheSize(dir)) <= cap) break;
    await unlink(join(dir, `${entry.name}.${entry.meta.extension}`)).catch(
      () => undefined,
    );
    await unlink(join(dir, `${entry.name}.json`)).catch(() => undefined);
  }
}
export async function loadCachedArt(
  participantId: string,
  url: string,
  opts: AssetOptions,
): Promise<CachedArt | null> {
  parseRightsPolicy(opts?.rightsPolicy);
  return serialized(async () => {
    try {
      const key = artKey(participantId, url, opts),
        now = opts.now ?? Date.now();
      const path = join(opts.cacheDir, key + '.json');
      const meta = JSON.parse(await readFile(path, 'utf8')) as Sidecar;
      if (
        meta.participantId !== participantId ||
        meta.sourceUrl !== url ||
        now - meta.fetchedAt > 2 * (opts.ttlMs ?? 30 * 86400000)
      )
        return null;
      const bytes = await readFile(
        join(opts.cacheDir, `${key}.${meta.extension}`),
      );
      if (sha256(bytes) !== meta.sha256) return null;
      const art = await validatedArt(
        participantId,
        url,
        bytes,
        opts.rightsPolicy,
        opts.scope,
      );
      if (art) {
        meta.accessedAt = now;
        await writeFile(path, JSON.stringify(meta));
        await evict(opts.cacheDir, opts.byteCap ?? 250 * 1024 * 1024);
      }
      return art;
    } catch {
      return null;
    }
  });
}
export async function fetchAndCacheArt(
  participantId: string,
  url: string,
  opts: AssetOptions,
): Promise<CachedArt | null> {
  const started = performance.now();
  const background: Promise<unknown>[] = [];
  const call = fetchArt(participantId, url, opts, started, (work) =>
    background.push(work),
  );
  opts?.onWork?.(
    call
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => Promise.allSettled(background))
      .then(() => undefined),
  );
  if (!opts?.timeFromStart) return call;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), opts.timeoutMs ?? 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function fetchArt(
  participantId: string,
  url: string,
  opts: AssetOptions,
  started: number,
  track: (work: Promise<unknown>) => void,
): Promise<CachedArt | null> {
  const rightsPolicy = parseRightsPolicy(opts?.rightsPolicy),
    scope = opts.scope ?? ART_DEPLOYMENT_SCOPE;
  if (!admittedUrl(url, rightsPolicy, scope)) return null;
  const old = await loadCachedArt(participantId, url, opts);
  const key = artKey(participantId, url, opts),
    now = opts.now ?? Date.now(),
    ttl = opts.ttlMs ?? 30 * 86400000;
  try {
    const meta = JSON.parse(
      await readFile(join(opts.cacheDir, key + '.json'), 'utf8'),
    ) as Sidecar;
    if (old && now - meta.fetchedAt < ttl) return old;
  } catch {
    /* First fetch. */
  }
  const limit =
    (opts.timeoutMs ?? 5000) -
    (opts.timeFromStart ? performance.now() - started : 0);
  if (limit <= 0) return null;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = (async () => {
      const response = await (opts.fetchImpl ?? fetch)(url, {
        signal: controller.signal,
        redirect: 'error',
      });
      if (
        !response.ok ||
        !response.body ||
        Number(response.headers.get('content-length')) > 2 * 1024 * 1024
      )
        return old;
      const reader = response.body.getReader();
      const chunks: Buffer[] = [];
      let length = 0;
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          length += next.value.length;
          if (length > 2 * 1024 * 1024) {
            await reader.cancel();
            return old;
          }
          chunks.push(Buffer.from(next.value));
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = Buffer.concat(chunks),
        kind = magic(bytes);
      // The host now says it has no photo, so an older saved copy is not used either.
      if (opts.refusedSha256?.includes(sha256(bytes))) return null;
      if (
        !kind ||
        response.headers.get('content-type')?.split(';')[0] !== `image/${kind}`
      )
        return old;
      if (
        !(await validatedArt(
          participantId,
          url,
          bytes,
          rightsPolicy,
          scope,
          opts.maxSourceSide,
        ))
      )
        return old;
      const meta = await sharp(bytes).metadata();
      const extension = opts.logo && meta.hasAlpha ? 'png' : 'webp';
      const encoded = await sharp(bytes)
        .resize({
          width: opts.maxSide ?? 400,
          height: opts.maxSide ?? 400,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .toFormat(extension)
        .toBuffer({ resolveWithObject: true });
      if (controller.signal.aborted) return old;
      return serialized(async () => {
        await mkdir(opts.cacheDir, { recursive: true });
        const sidecar: Sidecar = {
          participantId,
          sourceUrl: url,
          fetchedAt: now,
          accessedAt: now,
          width: encoded.info.width,
          height: encoded.info.height,
          bytes: encoded.data.length,
          sha256: sha256(encoded.data),
          extension,
        };
        const dest = join(opts.cacheDir, `${key}.${extension}`);
        await writeFile(dest + '.tmp', encoded.data);
        await rename(dest + '.tmp', dest);
        await writeFile(
          join(opts.cacheDir, key + '.json'),
          JSON.stringify(sidecar),
        );
        // A refresh may change alpha-logo encoding; do not leave the prior format outside LRU accounting.
        await unlink(
          join(opts.cacheDir, `${key}.${extension === 'png' ? 'webp' : 'png'}`),
        ).catch(() => undefined);
        await evict(opts.cacheDir, opts.byteCap ?? 250 * 1024 * 1024);
        try {
          await stat(dest);
        } catch {
          return null;
        }
        return validatedArt(
          participantId,
          url,
          encoded.data,
          rightsPolicy,
          scope,
        );
      });
    })();
    track(work);
    return await Promise.race([
      work,
      new Promise<CachedArt | null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(old);
        }, limit);
      }),
    ]);
  } catch {
    return old;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export async function loadLeagueLogos(
  rightsPolicy: RightsPolicy,
  scope: string = ART_DEPLOYMENT_SCOPE,
  directory = fileURLToPath(new URL('../assets/leagues/', import.meta.url)),
  /** Load only these leagues. Default: all of them. */
  only?: readonly string[],
): Promise<Record<string, CachedArt>> {
  parseRightsPolicy(rightsPolicy);
  const result: Record<string, CachedArt> = {};
  try {
    const manifest = JSON.parse(
      await readFile(join(directory, 'league-logos.json'), 'utf8'),
    ) as Record<string, { source: string; cached_sha256: string }>;
    for (const [key, entry] of Object.entries(manifest)) {
      if (only && !only.includes(key)) continue;
      try {
        const bytes = await readFile(join(directory, key + '.png'));
        if (sha256(bytes) !== entry.cached_sha256) continue;
        const art = await validatedArt(
          `league:${key}`,
          entry.source,
          bytes,
          rightsPolicy,
          scope,
        );
        if (art) result[key] = art;
      } catch {
        /* Missing logo gets a text badge. */
      }
    }
  } catch {
    /* No manifest means no third-party marks. */
  }
  return result;
}
