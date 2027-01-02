/**
 * WORK-2026121553 tests, imported by worker-runtime.test.ts so CI runs them.
 * They use the worker's own loop and Discord adapter on in-memory storage. No
 * test uses the network, Discord or a real key.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createInMemoryRepositoryBundle, type OutboxRecord, type RepositoryBundle } from '@unit-talk/db';
import {
  humanCapperDeliveryAuthorizationVersion,
  resolveTargetRegistry,
  type CanonicalPick,
} from '@unit-talk/contracts';
import * as realCards from '@unit-talk/presentation-cards';
import {
  buildDiscordMessagePayload,
  createDiscordDeliveryAdapter,
  createStubDeliveryAdapter,
} from './delivery-adapters.js';
import {
  confirmedPhoto,
  createPickCardDrawer,
  findTeams,
  loadCardPackage,
  NoCard,
  PICK_CARD_LIMITS,
  readPickFacts,
  type Cards,
  type PickCardOptions,
} from './pick-card.js';
import { PREVIEW_TEXT, sendPreview, type PreviewImage, type SendPreviewOptions } from './pick-card-preview.js';
import { pickCardsEnabled, runWorkerCycles } from './runner.js';

type Json = Record<string, unknown>;
const TOKEN = 'made-up-token-value';
const CHANNEL = '123456789012345678';
/** The capper's own picks thread, as the API saves it with the queued pick. */
const DESTINATION = {
  version: 'capper-discord-routing/v1',
  guildId: '100000000000000001',
  channelId: CHANNEL,
  capperId: 'griff843',
  source: 'cappers.metadata.discord.picksChannelId',
};
const here = dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const sample = (id: string) =>
  [...realCards.DECEMBER_16, ...realCards.LAYOUT_SAMPLES].find((entry) => entry.id === id)!;
const PHOTO_URL = 'https://cdn.nba.com/headshots/nba/latest/1040x760/1628369.png';
const image = (bytes: Uint8Array) => () =>
  new Response(new Uint8Array(bytes), { headers: { 'content-type': 'image/png' } });
const photoFile = () =>
  readFile(join(here, '../../../packages/presentation-cards/assets/fixtures/nba-1628369.png'));

interface Request {
  method: string;
  url: string;
  body: unknown;
}
interface RigOptions {
  payload?: Json;
  /** The answer to the post with the picture. Default: 200. */
  cardAnswer?: () => Response | Promise<Response>;
  photo?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  step?: Partial<PickCardOptions> | false;
  repositories?: Partial<RepositoryBundle>;
  target?: string;
  followButton?: boolean;
  deliver?: Parameters<typeof runWorkerCycles>[0]['deliver'];
}

const posts = (requests: Request[]) => requests.filter((r) => r.method === 'POST');
/** Posts that carry the picture. */
const cardPosts = (requests: Request[]) => posts(requests).filter((r) => r.body instanceof FormData);
const photos = (requests: Request[]) => requests.filter((r) => !r.url.startsWith('https://discord.com/'));

async function rig(options: RigOptions = {}) {
  const requests: Request[] = [],
    logs: Json[] = [],
    order: string[] = [];
  const base = createInMemoryRepositoryBundle();
  const target = options.target ?? 'discord:official-picks';
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input),
      method = init.method ?? 'GET';
    requests.push({ method, url, body: init.body });
    if (method === 'GET' && url.startsWith('https://discord.com/'))
      return Response.json({
        id: CHANNEL,
        guild_id: DESTINATION.guildId,
        type: 11,
        thread_metadata: { archived: false, locked: true },
      });
    order.push(`${method} ${url.startsWith('https://discord.com/') ? 'discord' : 'photo'}`);
    if (!url.startsWith('https://discord.com/'))
      return options.photo ? options.photo(url, init) : new Response(null, { status: 404 });
    // An edit would make Discord mark the pick "(edited)".
    assert.equal(method, 'POST', 'a pick is posted and never edited');
    if (init.body instanceof FormData && options.cardAnswer) return options.cardAnswer();
    return Response.json({ id: String(9000 + posts(requests).length) });
  }) as typeof fetch;
  const teamRow = (id: string) => {
    const key = id.replace(/^team:/u, '');
    return id.startsWith('team:')
      ? { id, participant_type: 'team', sport: key.split('_').at(-1), external_id: key, metadata: {} }
      : null;
  };
  const record = base.receipts.record.bind(base.receipts);
  base.receipts.record = async (input) => {
    order.push('receipt');
    return record(input);
  };
  const repositories = {
    ...base,
    participants: { findById: async (id: string) => teamRow(id) },
    killSwitch: { isKilled: async () => false },
    ...options.repositories,
  } as unknown as RepositoryBundle;
  const enqueue = async (payload = options.payload ?? realCards.queuedSample(sample('warriors-ml'))) => {
    const id = crypto.randomUUID(),
      now = new Date().toISOString();
    await base.picks.savePick({
      ...payload,
      id,
      submissionId: crypto.randomUUID(),
      approvalStatus: 'approved',
      promotionStatus: 'not_eligible',
      lifecycleState: 'queued',
      metadata: {
        ...(payload['metadata'] as Json),
        distributionMode: 'delivery-eligible',
        deliveryAuthorization: {
          version: humanCapperDeliveryAuthorizationVersion,
          decision: 'authorized',
          capperId: 'griff843',
          authority: 'server-allowlist',
          allowlistSource: 'UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST',
          decidedAt: now,
        },
      },
      createdAt: now,
    } as unknown as CanonicalPick);
    const queued = { ...payload, deliveryDestination: DESTINATION };
    return base.outbox.enqueue({ pickId: id, target, payload: queued, idempotencyKey: crypto.randomUUID() });
  };
  const row = await enqueue();
  const drawCard =
    options.step === false
      ? undefined
      : createPickCardDrawer({
          repositories,
          photoFetchImpl: fetchImpl,
          cacheDir: await mkdtemp(join(tmpdir(), 'pick-card-')),
          log: (line) => void logs.push(line),
          // The first real drawing in a test process is cold: on a busy CI runner it
          // can pass the 2 s drawing limit, and the pick then goes out as text.
          // Tests about the time limits set their own, which replace these.
          limits: { makeMs: 30_000, drawMs: 20_000 },
          ...options.step,
        });
  const run = () =>
    runWorkerCycles({
      repositories,
      workerId: 'card-test',
      targets: [target],
      targetRegistry: resolveTargetRegistry({ UNIT_TALK_ENABLED_TARGETS: 'official-picks,best-bets' }),
      deliver:
        options.deliver ??
        createDiscordDeliveryAdapter({
          dryRun: false,
          botToken: TOKEN,
          targetMap: { [target]: CHANNEL },
          fetchImpl,
          drawCard,
          ...(options.followButton ? { followButton: true } : {}),
        }),
      maxCycles: 1,
      persistenceMode: 'in_memory',
    });
  const rows = async () => ({
    receipt: await base.receipts.findLatestByOutboxId(row.id),
    sent: await base.outbox.findLatestByPick(row.pick_id, ['sent']),
  });
  return { requests, logs, order, enqueue, run, rows, row };
}

/** The real package, with parts replaced. */
const cardsWith = (changes: Partial<Cards>) => async (): Promise<Cards> =>
  ({ ...(await loadCardPackage()), ...changes }) as Cards;
/** A drawing that takes a while and cannot be stopped, like the real one. */
const slowDrawing = (ms: number, done?: () => void) =>
  cardsWith({
    renderCard: (async (...args: Parameters<Cards['renderCard']>) => {
      const work = sleep(ms).then(() => done?.());
      args[4]?.onWork?.(work);
      return Promise.race([work.then(() => SMALL_CARD), sleep(args[4]?.deadlineMs ?? ms).then(() => null)]);
    }) as Cards['renderCard'],
  });
const SMALL_CARD = {
  png: Buffer.from('not really an image'),
  altText: 'Alt text.',
} as unknown as Awaited<ReturnType<Cards['renderCard']>>;
const quickCards = cardsWith({ renderCard: (async () => SMALL_CARD) as Cards['renderCard'] });

async function cardParts(request: Request): Promise<{ json: Json; image: Buffer }> {
  const form = request.body as FormData;
  const file = form.get('files[0]') as File;
  assert.deepEqual([...form.keys()], ['payload_json', 'files[0]']);
  return {
    json: JSON.parse(String(form.get('payload_json'))) as Json,
    image: Buffer.from(await file.arrayBuffer()),
  };
}
async function assertTextOnly(r: Awaited<ReturnType<typeof rig>>, reason: string): Promise<void> {
  const { receipt, sent } = await r.rows();
  assert.equal(posts(r.requests).length, 1, 'exactly one post');
  assert.equal(cardPosts(r.requests).length, 0, 'as text');
  assert.equal(receipt?.receipt_type, 'discord.message');
  assert.equal(receipt?.external_id, '9001');
  assert.ok(!('pickCard' in (receipt?.payload as Json)));
  assert.ok(sent, 'the row is sent');
  assert.deepEqual(
    r.logs.map((line) => line['reason']),
    [reason],
  );
}

// --- A. Switch and the one post --------------------------------------------

test('pick cards: on only for exactly "true"', () => {
  for (const value of [undefined, 'false', 'TRUE', '1', ' true ', ''])
    assert.equal(pickCardsEnabled({ UNIT_TALK_PICK_CARDS_ENABLED: value }), false);
  assert.equal(pickCardsEnabled({ UNIT_TALK_PICK_CARDS_ENABLED: 'true' }), true);
});

test('pick cards: "I\'m on this" is on the one post, with the picture or as text', async () => {
  for (const refused of [false, true]) {
    const r = await rig({
      followButton: true,
      ...(refused ? { cardAnswer: () => new Response('{}', { status: 400 }) } : {}),
    });
    await r.run();
    assert.equal(posts(r.requests).length, refused ? 2 : 1);
    for (const { body } of posts(r.requests)) {
      const json = JSON.parse(String(body instanceof FormData ? body.get('payload_json') : body)) as {
        components?: { components: { custom_id: string }[] }[];
      };
      assert.deepEqual(json.components?.[0]?.components.map((button) => button.custom_id), [`alerts:on:${r.row.pick_id}`]);
    }
  }
  const off = await rig();
  await off.run();
  assert.ok(!('components' in (await cardParts(cardPosts(off.requests)[0]!)).json));
});

test('pick cards: cards on changes only what the one post carries', async () => {
  const payload = realCards.queuedSample(sample('warriors-ml'));
  const off = await rig({ payload, step: false }),
    on = await rig({ payload });
  await off.run();
  await on.run();
  assert.deepEqual([cardPosts(on.requests).length, cardPosts(off.requests).length], [1, 0], JSON.stringify(on.logs));
  assert.deepEqual(
    on.requests.map((q) => [q.method, q.url]),
    off.requests.map((q) => [q.method, q.url]),
  );
  // The same message key, so Discord itself also refuses a second copy.
  const key = async (r: typeof on) => {
    const body = posts(r.requests)[0]!.body;
    const json = JSON.parse(String(body instanceof FormData ? body.get('payload_json') : body)) as Json;
    assert.equal(json['enforce_nonce'], true);
    assert.match(String(json['nonce']), /^[0-9a-f]{20,25}$/u);
  };
  await key(on);
  await key(off);
  const plain = async (r: typeof on) => {
    const { receipt, sent } = await r.rows();
    const { pickCard, ...rest } = receipt?.payload as Json;
    return [
      pickCard,
      JSON.parse(
        JSON.stringify({ type: receipt?.receipt_type, channel: receipt?.channel, rest, status: sent?.status, error: sent?.last_error, attempts: sent?.attempt_count })
          .replaceAll(r.row.id, 'ROW'),
      ) as unknown,
    ];
  };
  const [drawn, saved] = await plain(on);
  assert.deepEqual([undefined, saved], await plain(off));
  assert.equal(drawn, true);
});

test('pick cards: a worker with cards off never loads the card package or sharp', async () => {
  const run = async (extra: string) => {
    const code = `
      import { registerHooks } from 'node:module';
      const seen = new Set();
      registerHooks({ load(url, context, next) {
        if (/presentation-cards|node_modules.sharp/.test(url)) seen.add(url.includes('sharp') ? 'sharp' : 'cards');
        return next(url, context);
      } });
      const runner = await import('./src/runner.ts'), step = await import('./src/pick-card.ts');
      if (runner.pickCardsEnabled({}) || !step.createPickCardDrawer) throw new Error('wrong module');
      ${extra}
      console.log('SEEN' + JSON.stringify([...seen].sort()));`;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', code],
      { cwd: join(here, '..') },
    );
    return /SEEN(.*)/u.exec(stdout)?.[1];
  };
  assert.equal(await run(''), '[]');
  assert.match((await run('await step.loadCardPackage();')) ?? '', /cards/u, 'the check can see a load');
  const index = await readFile(join(here, 'index.ts'), 'utf8');
  assert.doesNotMatch(index, /^import [^;]*pick-card/mu, 'with cards off, the card step itself is not loaded either');
  assert.match(index, /pickCardsEnabled\(loadEnvironment\(\)\) &&[\s\S]{0,200}\? await import\('\.\/pick-card\.js'\)/u);
});

test('pick cards: the picture is ready before the only post', async () => {
  const r = await rig({
    payload: realCards.queuedSample(sample('prop-photo'), PHOTO_URL),
    photo: image(await photoFile()),
    step: {
      loadCards: async () => {
        r.order.push('load');
        return loadCardPackage();
      },
    },
  });
  await r.run();
  assert.deepEqual(r.order, ['load', 'GET photo', 'POST discord', 'receipt']);
});

test('pick cards: nothing is drawn for a dry run, a stub or another target', async () => {
  let loads = 0;
  const loadCards = async () => (loads++, loadCardPackage());
  const drawCard = createPickCardDrawer({ repositories: {} as never, loadCards });
  const cases: Record<string, RigOptions> = {
    'dry run': { deliver: createDiscordDeliveryAdapter({ dryRun: true, targetMap: {}, drawCard }) },
    stub: { deliver: createStubDeliveryAdapter({ dryRun: false }) },
    'another target': { target: 'discord:best-bets', step: { loadCards } },
  };
  for (const [name, options] of Object.entries(cases)) {
    const r = await rig(options);
    await r.run();
    assert.deepEqual([cardPosts(r.requests).length, loads, r.logs.length], [0, 0, 0], name);
  }
});

test('pick cards: a package that cannot load is logged once and picks keep posting', async () => {
  let loads = 0;
  const r = await rig({
    step: {
      loadCards: async () => {
        loads++;
        throw new Error("Cannot find package 'sharp'");
      },
    },
  });
  await r.run();
  await assertTextOnly(r, 'card-package-unavailable');
  await r.enqueue();
  await r.run();
  assert.deepEqual([posts(r.requests).length, loads, r.logs.length], [2, 1, 1]);
});

// --- B. Failures leave one text post ----------------------------------------

test('pick cards: a pick whose card cannot be made goes out as text, once', async () => {
  const warriors = realCards.queuedSample(sample('warriors-ml'));
  const drawn = (value: unknown) => ({
    loadCards: cardsWith({
      renderCard: (async () => {
        if (value instanceof Error) throw value;
        return value;
      }) as Cards['renderCard'],
    }),
  });
  const cases: [string, RigOptions][] = [
    ['odds-missing', { payload: { ...warriors, odds: null } }],
    ['unexpected-error', { step: drawn(new Error('broken')) }],
    ['not-drawn', { step: drawn(null) }],
    ['image-too-large', { step: drawn({ ...SMALL_CARD, png: Buffer.alloc(800 * 1024 + 1) }) }],
  ];
  for (const [reason, options] of cases) {
    const r = await rig(options);
    await r.run();
    await assertTextOnly(r, reason);
    await r.run();
    assert.equal(posts(r.requests).length, 1, `${reason}: nothing is tried again`);
  }
});

test('pick cards: a picture Discord refuses becomes one text post', async () => {
  for (const status of [400, 403, 404, 413]) {
    const r = await rig({ cardAnswer: () => new Response('{}', { status }), step: { loadCards: quickCards } });
    await r.run();
    await r.run();
    assert.deepEqual([posts(r.requests).length, cardPosts(r.requests).length], [2, 1], String(status));
    assert.equal(typeof posts(r.requests)[1]?.body, 'string');
    const { receipt, sent } = await r.rows();
    assert.equal(receipt?.external_id, '9002');
    assert.ok(sent && !('pickCard' in (receipt?.payload as Json)));
  }
});

test('pick cards: the picture and both posts share one time limit, shorter than the watchdog', async () => {
  const payload = { ...realCards.queuedSample(sample('warriors-ml')), deliveryDestination: DESTINATION };
  const deliver = async (drawMs: number, answerMs: number) => {
    const bodies: unknown[] = [];
    const adapter = createDiscordDeliveryAdapter({
      dryRun: false,
      botToken: TOKEN,
      targetMap: {},
      fetchTimeoutMs: 500,
      drawCard: async () => (await sleep(drawMs), { png: Buffer.from('x'), altText: 'x' }),
      fetchImpl: (async (_url: string, init: RequestInit = {}) => {
        if (init.method !== 'POST')
          return Response.json({ id: CHANNEL, guild_id: DESTINATION.guildId, type: 11, thread_metadata: { archived: false, locked: true } });
        bodies.push(init.body);
        if (bodies.length > 1)
          return new Promise<Response>((_, reject) =>
            init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
          );
        await sleep(answerMs);
        return new Response('{}', { status: 400 });
      }) as typeof fetch,
    });
    const start = performance.now();
    const receipt = await adapter({ id: crypto.randomUUID(), pick_id: 'p', target: 'discord:official-picks', payload } as never);
    return { sends: bodies.length, receipt, ms: performance.now() - start };
  };
  const shared = await deliver(50, 150);
  assert.equal(shared.sends, 2);
  assert.ok(shared.ms < 650, `the text post got only the time that was left: ${shared.ms} ms`);
  const late = await deliver(50, 420);
  assert.deepEqual([late.sends, late.receipt.status, late.receipt.dispatch], [1, 'retryable-failure', 'rejected']);
  const slow = await deliver(480, 0);
  assert.deepEqual([slow.sends, slow.receipt.status, slow.receipt.dispatch], [0, 'retryable-failure', 'not-sent']);
});

test('pick cards: a post that may have arrived, or must wait, is not sent again as text', async () => {
  const cases: [string, NonNullable<RigOptions['cardAnswer']>][] = [
    ['429', () => new Response('{"retry_after":1}', { status: 429 })],
    ['500', () => new Response('{}', { status: 500 })],
    ['502', () => new Response('{}', { status: 502 })],
    ['no message id', () => Response.json({})],
    ['dropped', () => Promise.reject(new Error('socket hang up'))],
  ];
  for (const [name, cardAnswer] of cases) {
    const r = await rig({ cardAnswer, step: { loadCards: quickCards } });
    await r.run();
    await r.run();
    assert.equal(posts(r.requests).length, 1, name);
  }
});

test('pick cards: a worker stopped while drawing or posting does not send the pick again', async () => {
  const never = new Promise<never>(() => {});
  const stopped: [number, RigOptions][] = [
    [0, { step: { loadCards: cardsWith({ renderCard: (() => never) as Cards['renderCard'] }) } }],
    [1, { step: { loadCards: quickCards }, cardAnswer: () => never }],
  ];
  for (const [sends, options] of stopped) {
    const r = await rig(options);
    // The first process never gets past this pick. A new one starts on the same data.
    const first = r.run();
    assert.equal(await Promise.race([first, sleep(300).then(() => 'busy')]), 'busy');
    const [cycle] = await r.run();
    assert.equal(cycle?.results[0]?.status, 'idle');
    assert.equal(posts(r.requests).length, sends);
  }
});

test('pick cards: a drawing that cannot log never stops the pick', async () => {
  const r = await rig({
    step: {
      loadCards: quickCards,
      log: () => {
        throw new Error('log store is down');
      },
    },
  });
  assert.equal((await r.run())[0]?.results[0]?.status, 'sent');
  assert.equal(cardPosts(r.requests).length, 1);
});

test('pick cards: work that fails after its time-out never ends the process', async () => {
  const code = `
    const { createPickCardDrawer, loadCardPackage } = await import('./src/pick-card.ts');
    const cards = await loadCardPackage();
    const late = (ms) => new Promise((_, no) => setTimeout(() => no(new Error('late')), ms));
    const { queuedSample, LAYOUT_SAMPLES } = cards;
    const payload = queuedSample(LAYOUT_SAMPLES.find((s) => s.id === 'prop-photo'), '${PHOTO_URL}');
    const team = async (id) => ({ id, participant_type: 'team', sport: 'NBA', external_id: id.slice(5) });
    const ok = { png: Buffer.from('x'), altText: 'x' };
    const quick = async () => ({ ...cards, fetchAndCacheArt: async () => null, renderCard: async () => ok });
    const reasons = [];
    const one = async (change = {}, repos = {}) => {
      const draw = createPickCardDrawer({
        loadCards: quick, log: (l) => reasons.push(l.reason ?? 'drawn'),
        limits: { makeMs: 60, drawMs: 40, photoMs: 30 },
        repositories: { participants: { findById: team }, ...repos }, ...change });
      await draw({ id: 'o', target: 'discord:official-picks', payload });
    };
    await one({ loadCards: () => late(150) });
    await one({}, { participants: { findById: () => late(150) } });
    await one({ loadCards: async () => ({ ...cards, fetchAndCacheArt: (a, b, o) => { const w = late(150); o.onWork(w); return w; }, renderCard: async () => ok }) });
    await one({ loadCards: async () => ({ ...cards, fetchAndCacheArt: async () => null, renderCard: (a, b, c, d, o) => { const w = late(150); o.onWork(w); return w; } }) });
    await new Promise((r) => setTimeout(r, 300));
    await one();
    console.log('REASONS' + reasons.join(','));`;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', code],
    { cwd: join(here, '..') },
  );
  assert.equal(
    /REASONS(.*)/u.exec(stdout)?.[1]?.trim(),
    'too-slow,too-slow,too-slow,too-slow,drawn',
  );
});

test('pick cards: the bot token is never logged', async () => {
  const r = await rig({
    step: { loadCards: quickCards },
    cardAnswer: () => Promise.reject(new Error(`failed with Bot ${TOKEN}`)),
  });
  const printed: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => void printed.push(args.map(String).join(' '));
  try {
    await r.run();
  } finally {
    console.log = original;
  }
  assert.equal(cardPosts(r.requests).length, 1);
  assert.ok(!JSON.stringify([r.logs, printed]).includes(TOKEN));
});

// --- C. Time limits ---------------------------------------------------------

test('pick cards: a slow drawing never holds the pick, and the next one is not drawn beside it', async () => {
  let finish = (): void => {};
  let drawings = 0;
  const r = await rig({
    step: {
      loadCards: cardsWith({
        renderCard: (async (...args: Parameters<Cards['renderCard']>) => {
          if (drawings++ > 0) return SMALL_CARD;
          args[4]?.onWork?.(new Promise<void>((resolve) => (finish = resolve)));
          return new Promise(() => {});
        }) as Cards['renderCard'],
      }),
      limits: { makeMs: 200 },
    },
  });
  await r.run();
  await assertTextOnly(r, 'too-slow');
  await r.enqueue();
  await r.run();
  assert.deepEqual([posts(r.requests).length, drawings, r.logs[1]?.['reason']], [2, 1, 'still-drawing']);
  finish();
  await r.enqueue();
  await r.run();
  assert.deepEqual([posts(r.requests).length, cardPosts(r.requests).length], [3, 1], 'then cards are back');
});

test('pick cards: a drawing that fits the whole time but not its own limit gives a text post', async () => {
  const r = await rig({ step: { loadCards: slowDrawing(300), limits: { drawMs: 100, makeMs: 3000 } } });
  await r.run();
  await assertTextOnly(r, 'not-drawn');
});

test('pick cards: a package load that outlasts the time starts nothing after it', async () => {
  let loaded = false,
    reads = 0;
  const r = await rig({
    repositories: {
      participants: { findById: async () => (reads++, null) },
    } as unknown as Partial<RepositoryBundle>,
    step: {
      loadCards: async () => {
        const cards = await loadCardPackage();
        await sleep(400);
        loaded = true;
        return cards;
      },
      limits: { makeMs: 100 },
    },
  });
  await r.run();
  assert.equal(loaded, false, 'the pick did not wait for it');
  await sleep(500);
  assert.deepEqual([loaded, reads], [true, 0]);
  await assertTextOnly(r, 'too-slow');
});

test('pick cards: after a slow photo, the drawing starts only when the photo work has finished', async () => {
  const order: string[] = [];
  const cards = (photoWork: number) =>
    cardsWith({
      fetchAndCacheArt: (async (...args: Parameters<Cards['fetchAndCacheArt']>) => {
        args[2].onWork?.(sleep(photoWork).then(() => void order.push('photo finished')));
        await sleep(50);
        return null;
      }) as Cards['fetchAndCacheArt'],
      renderCard: (async () => (order.push('drawing'), SMALL_CARD)) as Cards['renderCard'],
    });
  const payload = realCards.queuedSample(sample('prop-photo'), PHOTO_URL);
  const r = await rig({ payload, step: { loadCards: cards(250) } });
  await r.run();
  assert.deepEqual(order.splice(0), ['photo finished', 'drawing']);
  assert.equal(cardPosts(r.requests).length, 1);
  const late = await rig({ payload, step: { loadCards: cards(400), limits: { makeMs: 200 } } });
  await late.run();
  assert.deepEqual(order, [], 'the pick did not wait for the photo');
  await sleep(500);
  assert.deepEqual(order, ['photo finished'], 'and no drawing starts later');
  await assertTextOnly(late, 'too-slow');
});

test('pick cards: a slow team lookup gives a text post, starts nothing later and keeps cards on', async () => {
  let slow = true,
    drawings = 0;
  const r = await rig({
    repositories: {
      participants: {
        findById: async (id: string) => {
          if (slow) await sleep(300);
          return { id, participant_type: 'team', sport: 'NBA', external_id: id.slice(5) };
        },
      },
    } as unknown as Partial<RepositoryBundle>,
    step: {
      loadCards: cardsWith({ renderCard: (async () => (drawings++, SMALL_CARD)) as Cards['renderCard'] }),
      limits: { makeMs: 150 },
    },
  });
  await r.run();
  await sleep(400);
  assert.equal(drawings, 0);
  await assertTextOnly(r, 'too-slow');
  slow = false;
  await r.enqueue();
  await r.run();
  assert.equal(cardPosts(r.requests).length, 1);
});

test('pick cards: a card holds its pick for 5 seconds at most', async (t) => {
  assert.deepEqual(PICK_CARD_LIMITS, { makeMs: 5000, drawMs: 2000, photoMs: 1500 });
  const never = new Promise<never>(() => {});
  const outbox = outboxOf(realCards.queuedSample(sample('warriors-ml')));
  const stuck: Record<string, Partial<PickCardOptions>> = {
    'the package': { loadCards: () => never },
    'the teams': { repositories: { participants: { findById: () => never } } as never },
    'the drawing': { loadCards: async () => ({ ...realCards, renderCard: () => never }) as unknown as Cards },
  };
  for (const [name, change] of Object.entries(stuck)) {
    const draw = createPickCardDrawer({
      repositories: { participants: { findById: async () => null }, referenceData: {} } as never,
      log: () => {},
      loadCards: async () => realCards,
      ...change,
    });
    let now = 0,
      result: unknown = 'waiting';
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(performance, 'now', () => now);
    void draw(outbox).then((value) => (result = value));
    while (result === 'waiting' && now < 20_000) {
      for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
      if (result !== 'waiting') break;
      now += 100;
      t.mock.timers.tick(100);
    }
    t.mock.timers.reset();
    t.mock.restoreAll();
    assert.deepEqual([result, now], [null, 5000], name);
  }
});

test('pick cards: the card is drawn inside the delivery, so its own watchdog covers it', async () => {
  const index = await readFile(join(here, 'index.ts'), 'utf8');
  assert.match(index, /createDeliveryAdapter\(\{[^}]*drawCard,\s*\}\)/u);
  assert.match(index, /pollIntervalMs: runtime\.pollIntervalMs,/u);
});

// --- D. The post ------------------------------------------------------------

test('pick cards: the pick is one post of one image with its alt text', async () => {
  const r = await rig();
  await r.run();
  assert.equal(posts(r.requests).length, 1);
  const post = posts(r.requests)[0]!;
  assert.equal(post.url, `https://discord.com/api/v10/channels/${CHANNEL}/messages`);
  const { json, image } = await cardParts(post);
  assert.deepEqual(Object.keys(json).sort(), ['allowed_mentions', 'attachments', 'enforce_nonce', 'nonce']);
  assert.deepEqual(json['allowed_mentions'], { parse: [] });
  assert.deepEqual(json['attachments'], [
    { id: 0, filename: 'official-pick.png', description: (json['attachments'] as Json[])[0]?.['description'] },
  ]);
  assert.match(String((json['attachments'] as Json[])[0]?.['description']), /Golden State Warriors/u);
  assert.deepEqual(image.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
});

test('pick cards: a breakdown is posted under the card, in the same post', async () => {
  const sample = realCards.queuedSample(realCards.DECEMBER_16[0]!) as Json;
  const payload = { ...sample, stakeUnits: 5, metadata: { ...(sample['metadata'] as Json), breakdown: { why: 'Boston starts a rookie.' } } };
  const r = await rig({ payload });
  await r.run();
  assert.equal(posts(r.requests).length, 1);
  const [under, ...more] = (await cardParts(cardPosts(r.requests)[0]!)).json['embeds'] as Json[];
  assert.equal(more.length, 0);
  assert.equal(under?.['title'], 'Best Bet · Why we like it');
  assert.equal(under?.['description'], 'Boston starts a rookie.');
});

test('pick cards: the card says what the text post would say, for every bet type', async () => {
  const all = [...realCards.DECEMBER_16, ...realCards.LAYOUT_SAMPLES].filter((entry) => !entry.noLogo);
  for (const entry of all) {
    const payload = realCards.queuedSample(entry);
    const r = await rig({ payload });
    await r.run();
    assert.equal(cardPosts(r.requests).length, 1, entry.id);
    const { json } = await cardParts(cardPosts(r.requests)[0]!);
    const alt = String((json['attachments'] as Json[])[0]?.['description']);
    const text = JSON.stringify(buildDiscordMessagePayload(r.row));
    const odds = `${entry.odds > 0 ? '+' : ''}${entry.odds}`;
    assert.ok(text.includes(odds) && alt.includes(odds), `${entry.id}: odds in ${alt}`);
    assert.ok(text.includes(String(payload['selection'])), entry.id);
    for (const part of [entry.name, entry.stat, entry.line === undefined ? '' : String(Math.abs(entry.line))])
      assert.ok(alt.includes(part ?? ''), `${entry.id}: ${part} in ${alt}`);
    assert.ok(alt.includes(`${entry.stakeUnits} unit`), `${entry.id}: units in ${alt}`);
    assert.ok(alt.includes(entry.capper ?? 'griff843'), `${entry.id}: capper in ${alt}`);
    assert.doesNotMatch(alt, /GAME-TOTAL|\.00u|team:|player:/u);
  }
});

// --- Facts ------------------------------------------------------------------

const outboxOf = (payload: Json) =>
  ({ id: 'o', target: 'discord:official-picks', payload }) as unknown as OutboxRecord;
const withMeta = (payload: Json, change: Json): Json => ({
  ...payload,
  metadata: { ...(payload['metadata'] as Json), ...change },
});

test('pick cards: a missing, unclear or contradicted value means no card', () => {
  const ml = realCards.queuedSample(sample('warriors-ml')),
    total = realCards.queuedSample(sample('clippers-hornets-over')),
    spread = realCards.queuedSample(sample('spread')),
    prop = realCards.queuedSample(sample('prop-no-photo')),
    half = realCards.queuedSample(sample('first-half-spread'));
  const cases: [string, Json][] = [
    ['odds-missing', { ...ml, odds: null }],
    ['odds-missing', { ...ml, odds: 50 }],
    ['odds-missing', { ...ml, odds: '-167' }],
    ['units-missing', { ...ml, stakeUnits: null }],
    ['units-missing', { ...ml, stakeUnits: 0 }],
    ['units-missing', { ...ml, stakeUnits: 1.234 }],
    ['capper-missing', withMeta(ml, { capper: ' ' })],
    ['league-missing', withMeta(ml, { sport: null })],
    ['name-missing', withMeta(ml, { team: null })],
    ['line-missing', { ...total, line: null }],
    ['side-missing', withMeta(total, { overUnder: null })],
    ['stat-missing', withMeta(prop, { statType: null })],
    ['parlay', withMeta(ml, { ticketType: 'parlay' })],
    ['parlay', withMeta(ml, { legs: [] })],
    ['market-unclear', withMeta(ml, { marketType: 'alternate' })],
    ['market-unclear', withMeta(ml, { marketType: null })],
    ['market-unclear', { ...ml, market: 'spread' }],
    ['market-unclear', { ...half, market: 'spread' }],
    ['market-unclear', { ...spread, market: '1h_spread' }],
    ...['h1_moneyline', 'firsthalf_moneyline', '1h-moneyline', 'NBA Moneyline'].map(
      (market): [string, Json] => ['market-unclear', { ...ml, market }],
    ),
    ...['1i_spread', 'h1_spread', 'spread_1h', 'run_line'].map(
      (market): [string, Json] => ['market-unclear', { ...spread, market }],
    ),
    ...['1i_total_ou', 'total_1h', 'game_total_1h_ou'].map(
      (market): [string, Json] => ['market-unclear', { ...total, market }],
    ),
    ...['points-all-1h-ou', 'player_1h_points_ou', 'player.points_q1', 'player_first_half_points', 'first_basket', 'constructor'].map(
      (market): [string, Json] => ['market-unclear', { ...prop, market }],
    ),
    ['market-unclear', withMeta(ml, { marketTypeId: '1h_moneyline' })],
    ['market-unclear', withMeta(prop, { marketTypeId: 'points-all-1h-ou' })],
    ['selection-missing', { ...ml, selection: '' }],
    ['selection-disagrees', { ...ml, selection: 'Indiana Pacers' }],
    ['selection-disagrees', { ...spread, selection: 'Kansas City Chiefs +6.5' }],
    ['selection-disagrees', { ...total, selection: 'U 211.5' }],
    ['selection-disagrees', { ...total, line: 210.5 }],
    ['selection-disagrees', { ...prop, selection: 'Jayson Tatum Rebounds O 27.5' }],
  ];
  for (const [reason, payload] of cases)
    assert.throws(
      () => readPickFacts(outboxOf(payload)),
      (error: unknown) => error instanceof NoCard && error.message === reason,
      `${reason}: ${JSON.stringify(payload)}`,
    );
  assert.equal(readPickFacts(outboxOf({ ...ml, selection: 'Golden State Warriors ML' })).odds, -167);
  assert.equal(readPickFacts(outboxOf({ ...ml, stakeUnits: '2.50' })).stakeUnits, 2.5);
  assert.equal(readPickFacts(outboxOf(half)).period, '1st half');
  const whole: [Json, string[]][] = [
    [ml, ['moneyline', 'game_moneyline']],
    [spread, ['spread', 'game_spread']],
    [total, ['total_ou', 'game_total_ou']],
    [prop, ['player.points', 'player.3pm', 'player_shots_on_goal_ou', 'points-all-game-ou', 'pitching-innings-all-game-ou']],
  ];
  for (const [payload, names] of whole)
    for (const market of names)
      assert.equal(readPickFacts(outboxOf({ ...withMeta(payload, { marketTypeId: market }), market })).period, undefined, market);
});

// --- E. Teams ---------------------------------------------------------------

const teams = async (
  payload: Json,
  options: { event?: Json | null; rows?: Record<string, Json> } = {},
): Promise<string | null> => {
  const outbox = outboxOf(payload);
  const found = await findTeams(
    outbox,
    readPickFacts(outbox),
    {
      participants: {
        findById: async (id: string) =>
          options.rows?.[id] ??
          (id.startsWith('team:')
            ? { id, participant_type: 'team', sport: id.split('_').at(-1), external_id: id.slice(5) }
            : null),
      },
      referenceData: { getEventBrowse: async () => options.event ?? null },
    } as never,
    (id) => realCards.loadTeam(id, 'owner-accepted'),
  );
  return found && `${found.away.brand.code} ${found.home.brand.code} ${found.team?.brand.code ?? '-'}`;
};
const eventWith = (...sides: [role: string, id: string, canonicalId?: string][]): Json => ({
  participants: sides.map(([role, participantId, canonicalId]) => ({
    participantType: 'team',
    role,
    participantId,
    canonicalId: canonicalId ?? null,
  })),
});
const GSW = 'team:GOLDEN_STATE_WARRIORS_NBA',
  IND = 'team:INDIANA_PACERS_NBA';

test('pick cards: teams come from ids the server checked, then the event, else are unknown', async () => {
  const ml = realCards.queuedSample(sample('warriors-ml'));
  const event = eventWith(['home', IND], ['away', GSW]);
  const resolution = (ml['metadata'] as Json)['participantResolution'] as Json;
  const byEvent = withMeta(ml, { participantResolution: null, eventId: 'e1', teamId: GSW });
  assert.equal(await teams(ml), 'GSW IND GSW', 'rule 1');
  assert.equal(await teams(byEvent, { event }), 'GSW IND GSW', 'rule 2');
  assert.equal(await teams(withMeta(byEvent, { eventIdSource: 'event_name' }), { event }), null);
  assert.equal(await teams(withMeta(ml, { participantResolution: null })), null, 'rule 3');
  assert.equal(await teams(byEvent, { event: eventWith() }), null, 'an event with no teams');
  assert.equal(await teams(byEvent, { event: eventWith(['away', GSW], ['away', IND], ['home', IND]) }), null);
  const twice = withMeta(ml, { participantResolution: { ...resolution, home: resolution['away'] } });
  assert.equal(await teams(twice), null, 'the same team twice');
  assert.equal(await teams(withMeta(twice, { eventId: 'e1' }), { event }), 'GSW IND GSW', 'then the next rule');
  for (const payload of [
    { ...ml, source: 'discord' },
    withMeta(ml, { participantResolution: { ...resolution, resolution: 'manual' } }),
  ])
    assert.equal(await teams(payload), null, 'ids the server did not check');
});

test('pick cards: a picked team is shown only when its id is one of the two', async () => {
  const ml = realCards.queuedSample(sample('warriors-ml'));
  const resolution = (ml['metadata'] as Json)['participantResolution'] as Json;
  const picked = (team: unknown) => withMeta(ml, { participantResolution: { ...resolution, team } });
  assert.equal(await teams(picked({ participantId: 'team:BOSTON_CELTICS_NBA' })), 'GSW IND -');
  assert.equal(await teams(picked(undefined)), 'GSW IND -', 'the saved name never picks a team');
  assert.equal(await teams(picked({ participantId: IND })), 'GSW IND -', 'the saved name disagrees');
  const total = realCards.queuedSample(sample('clippers-hornets-over'));
  assert.equal(await teams(total), 'LAC CHA -');
  const other = { id: GSW, participant_type: 'team', sport: 'NFL', external_id: 'GREEN_BAY_PACKERS_NFL' };
  assert.equal(await teams(ml, { rows: { [GSW]: other } }), null, 'a team from another sport');
  assert.equal(await teams(ml, { rows: { [GSW]: { ...other, sport: 'NBA' } } }), null);
  assert.equal(
    await teams(ml, { rows: { [GSW]: { ...other, sport: 'NBA', participant_type: 'player' } } }),
    null,
  );
});

test('pick cards: an old team id is matched by id inside its own event only', async () => {
  const ml = realCards.queuedSample(sample('warriors-ml'));
  const old = (team: string) =>
    withMeta(ml, {
      participantResolution: {
        resolution: 'canonical',
        eventId: 'e1',
        away: { participantId: team },
        home: { participantId: IND },
        team: { participantId: team },
      },
    });
  const event = eventWith(['away', GSW, 'old-7'], ['home', IND, 'old-8']);
  assert.equal(await teams(old('old-7'), { event }), 'GSW IND GSW');
  assert.equal(await teams(old('old-9'), { event }), null);
  assert.equal(await teams(old('old-7')), null);
});

// --- G. Player photos -------------------------------------------------------

async function drawnWithPhoto(payload: Json, photo?: RigOptions['photo'], limits?: PickCardOptions['limits']) {
  const got: boolean[] = [];
  const r = await rig({
    payload,
    ...(photo ? { photo } : {}),
    step: {
      ...(limits ? { limits } : {}),
      loadCards: cardsWith({
        officialPickCard: ((...args: Parameters<Cards['officialPickCard']>) => {
          got.push(args[2] != null);
          return realCards.officialPickCard(...args);
        }) as Cards['officialPickCard'],
      }),
    },
  });
  await r.run();
  assert.equal(cardPosts(r.requests).length, 1, `a card is drawn: ${JSON.stringify(r.logs)}`);
  return { photo: got[0], fetched: photos(r.requests).length, r };
}

test('pick cards: a confirmed photo is drawn, also when only playerId is saved', async () => {
  const bytes = await photoFile();
  const payload = realCards.queuedSample(sample('prop-photo'), PHOTO_URL);
  const first = await drawnWithPhoto(payload, image(bytes));
  assert.deepEqual([first.photo, first.fetched], [true, 1]);
  const id = realCards.samplePlayerId(sample('prop-photo'));
  assert.equal((await drawnWithPhoto(withMeta(payload, { participantId: '', playerId: id }), image(bytes))).photo, true);
});

test("pick cards: a prop saved without a team gets the player's own checked team, and the photo", async () => {
  const payload = realCards.queuedSample(sample('prop-photo'), PHOTO_URL);
  const resolution = (payload['metadata'] as Json)['participantResolution'] as Json;
  const team = (resolution['team'] as Json)['participantId'] as string;
  const withPlayerTeam = (teamId: string) =>
    withMeta(payload, {
      team: '',
      participantResolution: { ...resolution, team: null, player: { ...(resolution['player'] as Json), teamId } },
    });
  assert.equal(await teams(withPlayerTeam(team)), await teams(payload));
  assert.equal((await drawnWithPhoto(withPlayerTeam(team), image(await photoFile()))).photo, true);
  const elsewhere = await drawnWithPhoto(withPlayerTeam('team:UTAH_JAZZ_NBA'));
  assert.deepEqual([elsewhere.photo, elsewhere.fetched], [false, 0], 'a team that is not in this game');
});

test('pick cards: a photo that is not confirmed for this player is never fetched', async () => {
  const payload = realCards.queuedSample(sample('prop-photo'), PHOTO_URL);
  const resolution = (payload['metadata'] as Json)['participantResolution'] as Json;
  const cases: Record<string, Json> = {
    'no address': withMeta(payload, { thumbnailUrl: null }),
    'not verified': withMeta(payload, { thumbnailVerified: undefined }),
    'verified as text': withMeta(payload, { thumbnailVerified: 'true' }),
    'another player': withMeta(payload, { participantId: 'player:someone-else' }),
    'another source': { ...payload, source: 'discord' },
    'typed in by hand': withMeta(payload, {
      participantResolution: { ...resolution, player: undefined, manualPlayer: 'Jayson Tatum' },
    }),
    'no checked team': withMeta(payload, { participantResolution: { ...resolution, team: undefined } }),
    'a moneyline': withMeta(realCards.queuedSample(sample('warriors-ml')), {
      thumbnailUrl: PHOTO_URL,
      thumbnailVerified: true,
    }),
    'a refused host': withMeta(payload, { thumbnailUrl: 'https://example.com/p.png' }),
  };
  for (const [name, entry] of Object.entries(cases)) {
    const { photo, fetched } = await drawnWithPhoto(entry);
    assert.deepEqual([photo, fetched], [false, 0], name);
  }
  assert.equal(confirmedPhoto(outboxOf(cases['another player']!)), null);
});

test('pick cards: only the confirmed address is fetched, and no drawn card is kept', async () => {
  const OTHER = 'https://cdn.nba.com/headshots/nba/latest/1040x760/999.png';
  let kept = -1;
  const file = await photoFile();
  const r = await rig({
    payload: realCards.queuedSample(sample('prop-photo'), PHOTO_URL),
    photo: image(file),
    repositories: {
      participants: {
        // Every row carries an address of its own, as the real table does.
        findById: async (id: string) =>
          id.startsWith('team:')
            ? {
                id,
                participant_type: 'team',
                sport: id.split('_').at(-1),
                external_id: id.slice(5),
                metadata: { headshot_url: OTHER, logo_url: OTHER },
              }
            : { id, participant_type: 'player', sport: 'NBA', external_id: id, metadata: { headshot_url: OTHER } },
      },
    } as unknown as Partial<RepositoryBundle>,
    step: {
      loadCards: cardsWith({
        renderCard: async (...args) => {
          const card = await realCards.renderCard(...args);
          kept = args[4]?.cache?.sizeBytes ?? -1;
          return card;
        },
      }),
    },
  });
  await r.run();
  assert.deepEqual(photos(r.requests).map((q) => q.url), [PHOTO_URL]);
  assert.equal(cardPosts(r.requests).length, 1);
  assert.equal(kept, 0, 'the worker keeps no drawn card in memory');
});

test('pick cards: an unusable photo gives the name card', async () => {
  const { default: sharp } = await import(
    /* The card package's own copy. */ new URL('../../../packages/presentation-cards/node_modules/sharp/dist/index.mjs', import.meta.url)
      .href
  ).catch(() => import(new URL('../../../packages/presentation-cards/node_modules/sharp/lib/index.js', import.meta.url).href));
  const big = await sharp({ create: { width: 2049, height: 1000, channels: 3, background: '#777' } }).png().toBuffer();
  const payload = realCards.queuedSample(sample('prop-photo'), PHOTO_URL);
  const cases: Record<string, NonNullable<RigOptions['photo']>> = {
    'over 2048 pixels': image(big),
    'not an image': image(Buffer.from('<html></html>')),
    'over 2 MB': image(Buffer.alloc(2 * 1024 * 1024 + 1)),
    missing: () => new Response(null, { status: 404 }),
    'a redirect': (_url, init) => {
      assert.equal(init?.redirect, 'error');
      throw new TypeError('unexpected redirect');
    },
    'too slow': (_url, init) =>
      new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
      ),
  };
  for (const [name, photo] of Object.entries(cases))
    assert.equal((await drawnWithPhoto(payload, photo, { photoMs: 400 })).photo, false, name);
});

test('pick cards: the loader is asked for 800 pixels, a 10 MB store and no NBA stand-in', async () => {
  let asked: Json = {};
  const r = await rig({
    payload: realCards.queuedSample(sample('prop-photo'), PHOTO_URL),
    step: {
      loadCards: cardsWith({
        fetchAndCacheArt: (async (...args: Parameters<Cards['fetchAndCacheArt']>) => {
          asked = { ...args[2] };
          return null;
        }) as Cards['fetchAndCacheArt'],
      }),
    },
  });
  await r.run();
  assert.deepEqual(
    [asked['maxSide'], asked['maxSourceSide'], asked['byteCap'], asked['timeFromStart'], asked['refusedSha256']],
    [800, 2048, 10 * 1024 * 1024, true, ['e366885fc4212e3a4100f49ed48ad866fd05b32e2d25898c2c24205e789e2632']],
  );
  assert.ok(Number(asked['timeoutMs']) <= 1500);
});

test('pick cards: a saved photo copy is reused and stays small', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'pick-card-store-'));
  const bytes = await photoFile();
  const r = await rig({
    payload: realCards.queuedSample(sample('prop-photo'), PHOTO_URL),
    photo: image(bytes),
    step: { cacheDir },
  });
  await r.run();
  await r.enqueue();
  await r.run();
  assert.deepEqual([photos(r.requests).length, cardPosts(r.requests).length], [1, 2]);
  const sizes = await Promise.all((await readdir(cacheDir)).map(async (f) => (await stat(join(cacheDir, f))).size));
  assert.ok(sizes.length > 0 && sizes.reduce((a, b) => a + b, 0) < 10 * 1024 * 1024);
});

// --- I. The preview command -------------------------------------------------

const AT = '2026-12-16T20:00:00.000Z';
const previewImages: PreviewImage[] = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
  name: `${name}.png`,
  altText: name,
  png: Buffer.from(name),
  sha256: name,
}));
function preview(
  pages: (Json[] | number)[],
  change: Partial<SendPreviewOptions> = {},
  post: () => Response | Promise<Response> = () => Response.json({ id: '77' }),
) {
  const calls: Request[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, method: init.method ?? 'GET', body: init.body });
    if (init.method === 'POST') return post();
    if (url.endsWith('/users/@me')) return Response.json({ id: 'bot' });
    const page = pages[calls.filter((c) => c.url.includes('/messages?')).length - 1] ?? [];
    return typeof page === 'number' ? new Response(null, { status: page }) : Response.json(page);
  }) as typeof fetch;
  const result = sendPreview({
    approval: { channel: CHANNEL, text: PREVIEW_TEXT, approvedAt: AT, images: previewImages.map((i) => i.sha256) },
    channel: CHANNEL,
    botToken: TOKEN,
    images: previewImages,
    fetchImpl,
    timeoutMs: 200,
    ...change,
  });
  return { calls, result };
}
const message = (id: number, change: Json = {}): Json => ({
  id: String(id),
  timestamp: new Date(Date.parse(AT) + id * 1000).toISOString(),
  author: { id: 'someone' },
  content: 'hello',
  ...change,
});

test('pick card preview: posts five images once, with no pings', async () => {
  const { calls, result } = preview([[message(5)], []]);
  assert.equal(await result, '77');
  const sent = posts(calls);
  assert.equal(sent.length, 1);
  const form = sent[0]!.body as FormData;
  assert.equal([...form.keys()].filter((key) => key.startsWith('files[')).length, 5);
  const json = JSON.parse(String(form.get('payload_json'))) as Json;
  assert.equal(json['content'], PREVIEW_TEXT);
  assert.deepEqual(json['allowed_mentions'], { parse: [] });
});

test('pick card preview: refuses another channel, text or image before any request', async () => {
  const approval = { channel: CHANNEL, text: PREVIEW_TEXT, approvedAt: AT, images: previewImages.map((i) => i.sha256) };
  const cases: Partial<SendPreviewOptions>[] = [
    { channel: '999999999999999999' },
    { approval: { ...approval, text: 'Something else' } },
    { approval: { ...approval, images: ['a', 'b', 'c', 'd', 'x'] } },
    { approval: { ...approval, approvedAt: 'soon' } },
    { images: previewImages.slice(0, 4) },
    { botToken: '' },
  ];
  for (const change of cases) {
    const { calls, result } = preview([], change);
    await assert.rejects(result, /Refused/u);
    assert.equal(calls.length, 0);
  }
});

test('pick card preview: an earlier preview several pages back stops it', async () => {
  const page = (from: number) => Array.from({ length: 100 }, (_, i) => message(from - i));
  const earlier = message(150, { author: { id: 'bot' }, content: PREVIEW_TEXT });
  const { calls, result } = preview([page(500), page(400), page(300), [earlier]]);
  await assert.rejects(result, /already in this channel/u);
  assert.equal(posts(calls).length, 0);
  assert.match(calls.at(-1)!.url, /before=201$/u);
});

test('pick card preview: an unreadable page stops it', async () => {
  for (const pages of [[[message(5)], 403], [[message(5)], 429], [[{ id: '1' }]]] as (Json[] | number)[][]) {
    const { calls, result } = preview(pages);
    await assert.rejects(result, /Stopped/u);
    assert.equal(posts(calls).length, 0);
  }
});

test('pick card preview: an unclear send is never tried again', async () => {
  for (const post of [
    () => Promise.reject(new Error('socket hang up')),
    () => new Response(null, { status: 502 }),
    () => Response.json({}),
  ]) {
    const { calls, result } = preview([[]], {}, post);
    await assert.rejects(result, /Unclear/u);
    assert.equal(posts(calls).length, 1);
  }
});

test('pick card preview: no database code, and it does not need cards switched on', async () => {
  const source = await readFile(join(here, 'pick-card-preview.ts'), 'utf8');
  assert.doesNotMatch(source, /@unit-talk\/db|supabase|PICK_CARDS_ENABLED/iu);
});
