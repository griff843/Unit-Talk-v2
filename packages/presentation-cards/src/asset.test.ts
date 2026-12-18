import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import {
  fetchAndCacheArt,
  loadCachedArt,
  artCacheSize,
  sha256,
  validatedArt,
} from './asset.js';
import { pickCard } from './templates.js';
import { basePick } from './fixtures.js';
const source = await readFile(
  new URL('../assets/fixtures/nba-1628369.png', import.meta.url),
);
const url = 'https://cdn.nba.com/tatum.png';
const response = (bytes: Buffer = source): Response =>
  new Response(new Uint8Array(bytes), {
    headers: { 'content-type': 'image/png' },
  });
for (const policy of ['owner-accepted', 'documented-only'] as const) {
  for (const failure of [
    'invalid magic number',
    'oversized download',
    'timeout',
  ] as const)
    test(`${policy}: ${failure} produces MATCHUP fallback`, async (t) => {
      const cacheDir = await mkdtemp(join(tmpdir(), 'ut-art-'));
      t.after(() => rm(cacheDir, { recursive: true, force: true }));
      let fetchImpl: typeof fetch;
      if (failure === 'invalid magic number')
        fetchImpl = async () => response(Buffer.from('not an image'));
      else if (failure === 'oversized download')
        fetchImpl = async () => response(Buffer.alloc(2 * 1024 * 1024 + 1));
      else fetchImpl = async () => new Promise<Response>(() => {});
      const start = performance.now();
      const art = await fetchAndCacheArt(basePick.participantId, url, {
        cacheDir,
        rightsPolicy: policy,
        fetchImpl,
        timeoutMs: 20,
      });
      assert.equal(art, null);
      assert.ok(performance.now() - start < 500);
      assert.match(
        pickCard(
          { ...basePick, ...(art ? { art } : {}) },
          { rightsPolicy: policy },
        ).svg,
        /MATCHUP/,
      );
    });
}
test('asset validation rejects MIME mismatch, out-of-range dimensions, corrupt decode and redirects', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'ut-art-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  for (const fetchImpl of [
    async () =>
      new Response(new Uint8Array(source), {
        headers: { 'content-type': 'text/html' },
      }),
    async () =>
      response(
        await sharp({
          create: { width: 63, height: 100, channels: 4, background: 'red' },
        })
          .png()
          .toBuffer(),
      ),
    async () => response(source.subarray(0, 40)),
    async (_url: unknown, opts?: RequestInit) => {
      assert.equal(opts?.redirect, 'error');
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.test/a.png' },
      });
    },
  ])
    assert.equal(
      await fetchAndCacheArt('p', url, {
        cacheDir,
        rightsPolicy: 'owner-accepted' as const,
        fetchImpl,
      }),
      null,
    );
  assert.equal(
    await validatedArt('p', url, Buffer.from('nope'), 'owner-accepted'),
    null,
  );
});
test('cache downscales, records sidecar integrity, uses fresh bytes without fetching and rejects tampering', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'ut-art-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls++;
    return response();
  };
  const opts = {
    cacheDir,
    rightsPolicy: 'owner-accepted' as const,
    fetchImpl,
    now: 1000,
  };
  const art = await fetchAndCacheArt('p', url, opts);
  assert.ok(art);
  assert.equal(calls, 1);
  assert.match(art.dataUri, /image\/png/);
  const key = sha256('p|' + url),
    meta = JSON.parse(
      await readFile(join(cacheDir, key + '.json'), 'utf8'),
    ) as {
      width: number;
      height: number;
      bytes: number;
      sha256: string;
      sourceUrl: string;
    };
  assert.ok(meta.width <= 400 && meta.height <= 400);
  assert.equal(meta.sourceUrl, url);
  const encoded = await readFile(join(cacheDir, key + '.webp'));
  assert.equal(meta.bytes, encoded.length);
  assert.equal(meta.sha256, sha256(encoded));
  assert.deepEqual(
    await fetchAndCacheArt('p', url, { ...opts, now: 1001 }),
    art,
  );
  assert.equal(calls, 1);
  await writeFile(join(cacheDir, key + '.webp'), 'tampered');
  assert.equal(await loadCachedArt('p', url, opts), null);
});
test('failed TTL refresh serves last good bytes up to two TTLs, then falls back', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'ut-art-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  assert.ok(
    await fetchAndCacheArt('p', url, {
      cacheDir,
      rightsPolicy: 'owner-accepted' as const,
      fetchImpl: async () => response(),
      now: 100,
      ttlMs: 100,
    }),
  );
  const fetchImpl: typeof fetch = async () => {
    throw new Error('offline');
  };
  assert.ok(
    await fetchAndCacheArt('p', url, {
      cacheDir,
      rightsPolicy: 'owner-accepted' as const,
      fetchImpl,
      now: 250,
      ttlMs: 100,
    }),
  );
  assert.equal(
    await fetchAndCacheArt('p', url, {
      cacheDir,
      rightsPolicy: 'owner-accepted' as const,
      fetchImpl,
      now: 301,
      ttlMs: 100,
    }),
    null,
  );
});
test('art-cache 300 inserts stay within disk byte cap and evict the least recently used', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'ut-art-load-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const small = await sharp(source).resize(128, 128).png().toBuffer();
  const fetchImpl: typeof fetch = async () => response(small);
  const byteCap = 18000,
    opts = {
      cacheDir,
      rightsPolicy: 'owner-accepted' as const,
      fetchImpl,
      byteCap,
    };
  for (let i = 0; i < 300; i++) {
    await fetchAndCacheArt('p' + i, url, { ...opts, now: 1000 + i });
    assert.ok((await artCacheSize(cacheDir)) <= byteCap);
  }
  assert.equal(await loadCachedArt('p0', url, { ...opts, now: 1400 }), null);
  assert.ok(await loadCachedArt('p299', url, { ...opts, now: 1400 }));
  assert.ok((await readdir(cacheDir)).length < 600);
});
test('LRU access protects a recently read asset during subsequent inserts', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'ut-art-lru-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const opts = {
    cacheDir,
    rightsPolicy: 'owner-accepted' as const,
    fetchImpl: async () => response(),
  };
  await fetchAndCacheArt('first', url, { ...opts, now: 1000 });
  const oneSize = await artCacheSize(cacheDir);
  const byteCap = oneSize * 2 + 100;
  await fetchAndCacheArt('second', url, { ...opts, byteCap, now: 2000 });
  await loadCachedArt('first', url, { ...opts, now: 3000 });
  await fetchAndCacheArt('third', url, { ...opts, byteCap, now: 4000 });
  assert.ok(await loadCachedArt('first', url, { ...opts, now: 4001 }));
  assert.equal(
    await loadCachedArt('second', url, { ...opts, now: 4001 }),
    null,
  );
});

test('cached WebP becomes a visible PNG image in sharp SVG rasterization', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'ut-art-raster-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const art = await fetchAndCacheArt(basePick.participantId, url, {
    cacheDir,
    rightsPolicy: 'owner-accepted' as const,
    fetchImpl: async () => response(),
  });
  assert.ok(art);
  const card = pickCard(
    { ...basePick, art },
    { rightsPolicy: 'owner-accepted' },
  );
  const patch = await sharp(Buffer.from(card.svg))
    .extract({ left: 830, top: 320, width: 250, height: 180 })
    .removeAlpha()
    .raw()
    .toBuffer();
  const colours = new Set<string>();
  for (let i = 0; i < patch.length; i += 3)
    colours.add(patch.subarray(i, i + 3).toString('hex'));
  assert.ok(
    colours.size > 200,
    'portrait must render, rather than a flat empty panel',
  );
});

test('format-changing refresh removes prior bytes from disk cache accounting', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'ut-art-format-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const opts = {
    cacheDir,
    rightsPolicy: 'owner-accepted' as const,
    fetchImpl: async () => response(),
    ttlMs: 100,
  };
  assert.ok(await fetchAndCacheArt('p', url, { ...opts, now: 100 }));
  assert.ok(
    await fetchAndCacheArt('p', url, { ...opts, now: 250, logo: true }),
  );
  const names = await readdir(cacheDir);
  assert.equal(names.length, 2);
  assert.ok(names.some((name) => name.endsWith('.png')));
  assert.ok(!names.some((name) => name.endsWith('.webp')));
});

test('WORK-2026121553 card photo options: 800 px copies, while other users keep 400', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'ut-art-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const large = await sharp(source).resize(1600).png().toBuffer();
  const width = async (maxSide?: number): Promise<number> => {
    const art = await fetchAndCacheArt('p', url, {
      cacheDir,
      rightsPolicy: 'owner-accepted',
      fetchImpl: async () => response(large),
      ...(maxSide ? { maxSide } : {}),
    });
    assert.ok(art);
    return (
      await sharp(Buffer.from(art.dataUri.split(',')[1]!, 'base64')).metadata()
    ).width;
  };
  assert.equal(await width(800), 800);
  assert.equal(await width(), 400);
  assert.equal(await width(800), 800);
});
test('WORK-2026121553 a photo over the source limit and a stand-in picture are refused', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'ut-art-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const picture = (side: number): Promise<Buffer> =>
    sharp({
      create: { width: side, height: side, channels: 3, background: 'red' },
    })
      .png()
      .toBuffer();
  const get = async (bytes: Buffer, extra: object) =>
    fetchAndCacheArt(sha256(bytes), url, {
      cacheDir,
      rightsPolicy: 'owner-accepted',
      fetchImpl: async () => response(bytes),
      ...extra,
    });
  assert.ok(await get(await picture(2048), { maxSourceSide: 2048 }));
  assert.equal(await get(await picture(2049), { maxSourceSide: 2048 }), null);
  assert.ok(await get(await picture(2050), {}));
  assert.equal(await get(source, { refusedSha256: [sha256(source)] }), null);
  assert.ok(await get(source, { refusedSha256: [sha256('other')] }));
});
test('WORK-2026121553 an expired saved photo is not used once the host sends its stand-in', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'ut-art-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const opts = { cacheDir, rightsPolicy: 'owner-accepted' as const, ttlMs: 10 };
  assert.ok(
    await fetchAndCacheArt('p', url, {
      ...opts,
      now: 1000,
      fetchImpl: async () => response(),
    }),
  );
  const standIn = await sharp(source).resize(100).png().toBuffer();
  assert.equal(
    await fetchAndCacheArt('p', url, {
      ...opts,
      now: 1015,
      fetchImpl: async () => response(standIn),
      refusedSha256: [sha256(standIn)],
    }),
    null,
  );
});
test('WORK-2026121553 the photo hook settles only when late work has really finished', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'ut-art-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  for (const fails of [false, true]) {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    let done = false;
    let work: Promise<void> | undefined;
    const start = performance.now();
    const art = await fetchAndCacheArt('p', url, {
      cacheDir,
      rightsPolicy: 'owner-accepted',
      timeoutMs: 30,
      timeFromStart: true,
      // Ignores the abort signal, like a decode that cannot be stopped.
      fetchImpl: async () => {
        await held;
        if (fails) throw new Error('late');
        return response();
      },
      onWork: (value) => {
        work = value.then(() => {
          done = true;
        });
      },
    });
    assert.equal(art, null);
    assert.ok(performance.now() - start < 500);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(done, false);
    finish();
    await work;
    assert.equal(done, true);
  }
});
test('WORK-2026121553 the time limit covers a slow saved copy, and nothing is fetched after it', async (t) => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'ut-art-'));
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  let calls = 0;
  let work: Promise<void> | undefined;
  const art = await fetchAndCacheArt('p', url, {
    cacheDir,
    rightsPolicy: 'owner-accepted',
    timeoutMs: 0,
    timeFromStart: true,
    fetchImpl: async () => {
      calls++;
      return response();
    },
    onWork: (value) => {
      work = value;
    },
  });
  await work;
  assert.equal(art, null);
  assert.equal(calls, 0);
});
