/**
 * WORK-2026121592: recap cards. Loaded by recap-service.test.ts, which CI runs.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DECEMBER_16,
  LAYOUT_SAMPLES,
  queuedSample,
  type PickSample,
} from '@unit-talk/presentation-cards';
import type { PickRecord, SettlementRecord } from '@unit-talk/db';
import { humanCapperDeliveryAuthorizationVersion } from '@unit-talk/contracts';
import { createInMemoryRepositoryBundle } from './persistence.js';
import {
  checkAndPostRecapsForTests,
  resetRecapSchedulerStateForTests,
} from './recap-scheduler.js';
import {
  RECAP_CARDS_CONTROL,
  computeRecapDetail,
  getRecapWindow,
  postRecapSummary,
  recapMarketLabel,
  recapCardStepLoads,
  recapCardsSettled,
  recapCardsTestHooks,
} from './recap-service.js';
import { handleKillSwitchSet } from './routes/kill-switch.js';
import {
  addRecapCards,
  recapCardDate,
  resetRecapCardsForTests,
} from './recap-card-step.js';
import { handleRecapPost } from './routes/recap.js';
import type { ApiRuntimeDependencies } from './server.js';

const CHANNEL = '1300411261854547968';
/** 11:30 ET on Thursday, December 17, 2026: the daily window is Dec 16 11:00 to Dec 17 11:00 ET. */
const NOW = new Date('2026-12-17T16:30:00.000Z');
const SETTLED_AT = '2026-12-17T05:00:00.000Z';
/** After the daily window closed at 11:00 ET, before the recap is posted. */
const AFTER_WINDOW = '2026-12-17T16:10:00.000Z';
const GRIFF = 'capper-griff';

interface PickInput {
  sample: PickSample;
  result: 'win' | 'loss' | 'push' | 'void';
  capperId?: string | null;
  stakeUnits?: number | null;
  odds?: number | null;
  metadata?: Record<string, unknown>;
  correction?: boolean;
  /** A correcting row saved after the window closed. */
  lateCorrection?: boolean;
}
function december16(capperId = GRIFF): PickInput[] {
  return DECEMBER_16.map((sample) => ({
    sample,
    result: sample.id === 'mavericks-ml' ? 'win' : 'loss',
    capperId,
  }));
}

/** An in-memory bundle with saved picks, their results, cappers and teams. */
const AUTHORIZED = {
  version: humanCapperDeliveryAuthorizationVersion,
  decision: 'authorized',
  capperId: 'griff843',
  authority: 'server-allowlist',
  allowlistSource: 'UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST',
  decidedAt: '2026-12-16T14:00:00.000Z',
};

function world(
  inputs: readonly PickInput[],
  options: {
    cappers?: Record<string, string>;
    stopped?: boolean;
    limitReached?: boolean;
    teamsKnown?: boolean;
    settledAt?: string;
    /** The `recap-cards` row: released (default), killed, missing or unreadable. */
    cards?: 'released' | 'killed' | 'missing' | 'throws';
  } = {},
) {
  const repositories = createInMemoryRepositoryBundle();
  const picks = new Map<string, PickRecord>();
  const settlements: SettlementRecord[] = [];
  inputs.forEach((input, index) => {
    const queued = queuedSample(input.sample) as {
      market: string;
      selection: string;
      line: number | null;
      odds: number;
      stakeUnits: number;
      source: string;
      metadata: Record<string, unknown>;
    };
    const id = `pick-${index + 1}`;
    picks.set(id, {
      id,
      market: queued.market,
      selection: queued.selection,
      line: queued.line,
      odds: input.odds === undefined ? queued.odds : input.odds,
      stake_units: input.stakeUnits === undefined ? queued.stakeUnits : input.stakeUnits,
      source: queued.source,
      capper_id: input.capperId === undefined ? GRIFF : input.capperId,
      // WORK-2026121579: a pick in official-picks reaches a recap only with an authorization.
      metadata: { ...queued.metadata, submittedBy: 'griff843', deliveryAuthorization: AUTHORIZED, ...input.metadata },
      created_at: '2026-12-16T15:00:00.000Z',
    } as unknown as PickRecord);
    const settlement = (n: number, result: string, correctsId: string | null, at?: string) =>
      ({
        id: `settlement-${index + 1}-${n}`,
        pick_id: id,
        status: 'settled',
        result,
        source: 'operator',
        confidence: 'confirmed',
        corrects_id: correctsId,
        created_at: at ?? options.settledAt ?? SETTLED_AT,
        settled_at: at ?? options.settledAt ?? SETTLED_AT,
        payload: {},
      }) as unknown as SettlementRecord;
    settlements.push(settlement(1, input.result, null));
    if (input.correction)
      settlements.push(settlement(2, input.result === 'win' ? 'loss' : 'win', `settlement-${index + 1}-1`));
    if (input.lateCorrection)
      settlements.push(
        settlement(2, input.result === 'win' ? 'loss' : 'win', `settlement-${index + 1}-1`, AFTER_WINDOW),
      );
  });
  if (options.limitReached)
    for (let n = settlements.length; n < 5000; n++)
      settlements.push({
        id: `old-${n}`,
        pick_id: 'old',
        status: 'settled',
        result: 'win',
        corrects_id: null,
        created_at: '2026-12-16T16:00:00.000Z',
        payload: {},
      } as unknown as SettlementRecord);
  // WORK-2026121526: a recap holds only picks that were delivered, and only while the switch
  // of the place they went is on. Each pick here, a capper's, was delivered to official-picks;
  // `stopped` turns that switch off like the others.
  const outbox = repositories.outbox;
  const listByPickId = outbox.listByPickId.bind(outbox);
  const delivered = Promise.all(
    [...picks.keys()].map(async (pickId) => {
      const target = 'discord:official-picks';
      const row = await outbox.enqueue({
        pickId,
        target,
        payload: {},
        idempotencyKey: `delivery:${pickId}:${target}`,
      });
      await outbox.markSent(row.id);
      await repositories.receipts.record({
        outboxId: row.id,
        receiptType: 'discord.message',
        status: 'sent',
        channel: target,
        externalId: `message:${pickId}`,
        payload: { adapter: 'discord' },
      });
    }),
  );
  outbox.listByPickId = async (pickId: string) => {
    await delivered;
    return listByPickId(pickId);
  };
  const cappers = options.cappers ?? { [GRIFF]: 'griff843' };
  return Object.assign(repositories, {
    settlements: {
      ...repositories.settlements,
      // Newest first, as the database returns them (WORK-2026121526 relies on it).
      listRecent: async () =>
        [...settlements].sort((left, right) => right.created_at.localeCompare(left.created_at)),
      listByPick: async (pickId: string) => settlements.filter((row) => row.pick_id === pickId),
    },
    picks: {
      ...repositories.picks,
      findPicksByIds: async (ids: string[]) =>
        new Map(ids.flatMap((id) => (picks.has(id) ? [[id, picks.get(id)!] as const] : []))),
    },
    killSwitch: {
      ...repositories.killSwitch,
      isKilled: async (target: string) => {
        if (target !== RECAP_CARDS_CONTROL) return options.stopped === true;
        const cards = options.cards ?? 'released';
        if (cards === 'throws') throw new Error('read failed');
        return cards !== 'released';
      },
    },
    cappers: {
      findById: async (id: string) =>
        Object.hasOwn(cappers, id)
          ? { id, display_name: cappers[id]!, active: true, metadata: {}, created_at: '', updated_at: '' }
          : null,
    },
    participants: {
      ...repositories.participants,
      findById: async (id: string) =>
        options.teamsKnown === false || !id.startsWith('team:')
          ? null
          : { id, participant_type: 'team', sport: 'NBA', external_id: id.slice(5) },
    },
  }) as unknown as ReturnType<typeof createInMemoryRepositoryBundle>;
}

interface Sent {
  method: string;
  url: string;
  payload: Record<string, unknown>;
  files: { name: string; bytes: number }[];
}
function discord(
  options: {
    patchStatus?: number;
    patchDelayMs?: number;
    failPost?: number;
    /** WORK-2026121705: the status of each delete, in order; 204 by default. */
    deleteStatuses?: number[];
    deleteDelayMs?: number;
    onPatch?: () => void;
  } = {},
) {
  const sent: Sent[] = [];
  let next = 1000000000000000001n;
  let posts = 0;
  let deletes = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'DELETE') {
      sent.push({ method: 'DELETE', url, payload: {}, files: [] });
      const status = options.deleteStatuses?.[deletes] ?? 204;
      deletes += 1;
      if (options.deleteDelayMs) await new Promise((resolve) => setTimeout(resolve, options.deleteDelayMs));
      return new Response(null, { status });
    }
    if (init?.method === 'PATCH') options.onPatch?.();
    if (init?.method === 'PATCH') {
      const form = init.body as FormData;
      const files: Sent['files'] = [];
      for (const [key, value] of form.entries())
        if (key.startsWith('files[')) files.push({ name: (value as File).name, bytes: (value as Blob).size });
      sent.push({ method: 'PATCH', url, payload: JSON.parse(String(form.get('payload_json'))), files });
      if (options.patchDelayMs) await new Promise((resolve) => setTimeout(resolve, options.patchDelayMs));
      return new Response('{}', { status: options.patchStatus ?? 200 });
    }
    sent.push({ method: 'POST', url, payload: JSON.parse(String(init?.body)), files: [] });
    posts += 1;
    // That one post fails with a temporary error; the recap stops after it.
    if (posts === options.failPost) return new Response('{}', { status: 429 });
    const id = String(next++);
    return new Response(JSON.stringify({ id }), { status: 200 });
  }) as typeof fetch;
  return { sent, fetchImpl };
}

/** Runs with a stand-in bot setup and returns the value and what the card step logged. */
async function withEnv<T>(run: () => Promise<T>) {
  const names = ['DISCORD_BOT_TOKEN', 'RECAP_DRY_RUN', 'UNIT_TALK_DISCORD_TARGET_MAP'] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const lines: Record<string, unknown>[] = [];
  const log = console.log;
  Object.assign(process.env, {
    DISCORD_BOT_TOKEN: 'fixture-token',
    RECAP_DRY_RUN: 'false',
    UNIT_TALK_DISCORD_TARGET_MAP: JSON.stringify({ 'discord:recaps': CHANNEL }),
  });
  console.log = (...parts: unknown[]) => {
    try {
      const line = JSON.parse(String(parts[0])) as Record<string, unknown>;
      if (line['service'] === 'recap-cards') {
        lines.push(line);
        return;
      }
    } catch {
      /* not a log line of ours */
    }
    log(...parts);
  };
  resetRecapCardsForTests();
  try {
    const value = await run();
    await recapCardsSettled();
    return { value, lines };
  } finally {
    console.log = log;
    for (const name of names)
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
  }
}

/** A result time inside the last closed window of this period. */
const inWindow = (period: 'daily' | 'weekly' | 'monthly'): string =>
  new Date(Date.parse(getRecapWindow(period, NOW).startsAt) + 60 * 60 * 1000).toISOString();

async function post(
  repositories: ReturnType<typeof world>,
  period: 'daily' | 'weekly' | 'monthly' = 'daily',
  fake = discord(),
) {
  const { value, lines } = await withEnv(() =>
    postRecapSummary(period, repositories, { now: NOW, fetchImpl: fake.fetchImpl }),
  );
  return { result: value, lines, sent: fake.sent, patches: fake.sent.filter((s) => s.method === 'PATCH') };
}

const skipped = (lines: readonly Record<string, unknown>[]): unknown =>
  lines.find((line) => line['event'] === 'recap-cards.skipped')?.['reason'];

for (const cards of ['killed', 'missing', 'throws'] as const)
  test(`recap cards: a ${cards} switch row keeps the requests of main and loads no card code`, async () => {
    const loads = recapCardStepLoads;
    const { result, sent, lines } = await post(world(december16(), { cards }));
    assert.equal(result.ok, true);
    assert.deepEqual(sent.map((s) => s.method), ['POST']);
    assert.deepEqual(lines, []);
    assert.equal(recapCardStepLoads, loads);
  });

test('recap cards: no switch row in the real in-memory table means no cards', async () => {
  const repositories = world(december16());
  const real = createInMemoryRepositoryBundle().killSwitch!;
  for (const target of ['official-picks', 'human-capper-recaps'])
    await real.setKilled({ target, killed: false, actor: 'test', reason: 'test' });
  Object.assign(repositories, { killSwitch: real });
  const loads = recapCardStepLoads;
  const { sent } = await post(repositories);
  assert.deepEqual(sent.map((s) => s.method), ['POST']);
  assert.equal(recapCardStepLoads, loads);
  await real.setKilled({ target: RECAP_CARDS_CONTROL, killed: false, actor: 'test', reason: 'test' });
  const again = world(december16());
  Object.assign(again, { killSwitch: real });
  const second = await post(again);
  assert.equal(second.patches.length, 1, 'with the row released, a recap gets its card');
});

test('recap cards: without a switch repository there are no cards', async () => {
  const repositories = world(december16());
  Object.assign(repositories, { killSwitch: undefined });
  const loads = recapCardStepLoads;
  const { sent } = await post(repositories);
  assert.equal(sent.filter((s) => s.method === 'PATCH').length, 0);
  assert.equal(recapCardStepLoads, loads);
});

test('recap cards: the service loads no card code by itself', async () => {
  const source = await readFile(new URL('./recap-service.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from '@unit-talk\/presentation-cards'|from '\.\/recap-card-step\.js'/u);
  assert.match(source, /import\('\.\/recap-card-step\.js'\)/u);
});

test('recap cards: ROI is worked out from unrounded numbers, in the text and on the card', async () => {
  const { result, patches } = await post(world(december16()));
  assert.ok(result.ok);
  assert.equal(result.summary.roiPercent, -64.09);
  assert.equal(result.summary.netUnits, -10.89);
  const alt = (patches[0]!.payload['attachments'] as { description: string }[])[0]!.description;
  assert.match(alt, /griff843: 1-4, −10\.89u, ROI −64\.09%/u);
});

test('recap cards: one capper gets one card, which replaces the posted text in one edit', async () => {
  const { sent, patches, lines } = await post(world(december16()));
  assert.deepEqual(sent.map((s) => s.method), ['POST', 'PATCH']);
  assert.equal(patches[0]!.url, `https://discord.com/api/v10/channels/${CHANNEL}/messages/1000000000000000001`);
  // WORK-2026121705: the text embed goes in the same edit; only the image and its alt text stay.
  assert.deepEqual(Object.keys(patches[0]!.payload).sort(), ['allowed_mentions', 'attachments', 'embeds']);
  assert.deepEqual(patches[0]!.payload['embeds'], []);
  assert.deepEqual(
    (patches[0]!.payload['attachments'] as { id: number; filename: string }[]).map(({ id, filename }) => ({ id, filename })),
    [{ id: 0, filename: 'recap-1.png' }],
  );
  assert.deepEqual(patches[0]!.files.map((f) => f.name), ['recap-1.png']);
  assert.ok(patches[0]!.files[0]!.bytes > 10_000 && patches[0]!.files[0]!.bytes <= 800 * 1024);
  assert.deepEqual(patches[0]!.payload['allowed_mentions'], { parse: [] });
  assert.equal(lines[0]!['event'], 'recap-cards.added');
  assert.equal(lines[0]!['images'], 1);
});

test('recap cards: several cappers get a summary, then one card each, best units first', async () => {
  const other: PickInput[] = [
    { sample: DECEMBER_16[3]!, result: 'win', capperId: 'capper-b' },
    { sample: DECEMBER_16[2]!, result: 'win', capperId: 'capper-b' },
  ];
  const repositories = world([...december16(), ...other], {
    cappers: { [GRIFF]: 'griff843', 'capper-b': 'Capper B' },
  });
  const { patches } = await post(repositories);
  assert.equal(patches.length, 1);
  // WORK-2026121705: several images, so each sits whole in an embed holding only that image.
  assert.deepEqual(
    patches[0]!.payload['embeds'],
    [1, 2, 3].map((n) => ({ image: { url: `attachment://recap-${n}.png` } })),
    'no text: each embed has its image and nothing else',
  );
  const attachments = patches[0]!.payload['attachments'] as { description: string; id: number; filename: string }[];
  const alts = attachments.map((a) => a.description);
  assert.match(alts[0]!, /^DAILY RECAP, Wed, Dec 16\. All cappers: 3-4/u);
  assert.match(alts[1]!, /Capper B: 2-0/u);
  assert.match(alts[2]!, /griff843: 1-4/u);
  assert.deepEqual(
    attachments.map(({ id, filename }) => ({ id, filename })),
    [0, 1, 2].map((id) => ({ id, filename: `recap-${id + 1}.png` })),
  );
  assert.deepEqual(patches[0]!.files.map((f) => f.name), ['recap-1.png', 'recap-2.png', 'recap-3.png']);
});

test('recap cards: weekly and monthly get the summary card only, also for one capper', async () => {
  for (const period of ['weekly', 'monthly'] as const) {
    const { patches } = await post(world(december16(), { settledAt: inWindow(period) }), period);
    assert.equal(patches.length, 1, period);
    const alts = (patches[0]!.payload['attachments'] as { description: string }[]).map((a) => a.description);
    assert.equal(alts.length, 1, period);
    assert.match(alts[0]!, new RegExp(`^${period.toUpperCase()} RECAP, .*All cappers: 1-4`, 'u'), period);
  }
});

test('recap cards: the card date is the window label, with the weekday for one day', () => {
  const summary = (period: 'daily' | 'weekly', startsAt: string, label: string) => ({
    summary: { period, window: { startsAt, endsAt: '', label } },
  }) as never;
  assert.equal(recapCardDate(summary('daily', '2026-12-16T16:00:00.000Z', 'Daily Recap - Dec 16')), 'Wed, Dec 16');
  assert.equal(recapCardDate(summary('weekly', '2026-12-07T16:00:00.000Z', 'Weekly Recap - Dec 7-13')), 'Dec 7-13');
  assert.equal(recapCardDate(summary('daily', '2026-12-15T16:00:00.000Z', 'Daily Recap - Dec 15-16')), 'Dec 15-16');
});

const TEXT_ONLY: [string, () => ReturnType<typeof world>, string][] = [
  ['a void', () => world([...december16(), { sample: DECEMBER_16[0]!, result: 'void' }]), 'void-or-correction'],
  ['a correction', () => world([{ ...december16()[0]!, correction: true }, ...december16().slice(1)]), 'correction'],
  ['a correction saved after the window closed', () => world([{ ...december16()[0]!, lateCorrection: true }, ...december16().slice(1)]), 'correction'],
  ['a missing stake', () => world([{ ...december16()[0]!, stakeUnits: null }, ...december16().slice(1)]), 'stake-or-odds-missing'],
  ['missing odds', () => world([{ ...december16()[0]!, odds: null }, ...december16().slice(1)]), 'stake-or-odds-missing'],
  ['no capper id', () => world([{ ...december16()[0]!, capperId: null }, ...december16().slice(1)]), 'capper-missing'],
  ['a capper without a saved name', () => world(december16(), { cappers: {} }), 'capper-missing'],
  ['two cappers with one shown name', () => world([...december16(), { ...december16()[0]!, capperId: 'capper-b' }], { cappers: { [GRIFF]: 'griff843', 'capper-b': 'Griff843' } }), 'capper-names-alike'],
  ['a parlay', () => world([{ ...december16()[0]!, metadata: { ticketType: 'parlay' } }, ...december16().slice(1)]), 'pick-parlay'],
  ['teams that are not known', () => world(december16(), { teamsKnown: false }), 'teams-unknown'],
  ['the result limit', () => world(december16(), { limitReached: true }), 'result-limit'],
  ['a stop', () => world(december16(), { stopped: true }), 'stop-engaged'],
];
for (const [name, make, reason] of TEXT_ONLY)
  test(`recap cards: ${name} keeps the recap text only`, async () => {
    const repositories = make();
    const { sent, lines, result } = await post(repositories);
    if (reason === 'stop-engaged') {
      // Main's own text rules decide what a stop does to the text. The card only stays away.
      assert.equal(sent.filter((s) => s.method === 'PATCH').length, 0);
      return;
    }
    assert.equal(result.ok, true);
    assert.ok(sent.length > 0 && sent.every((s) => s.method === 'POST'));
    assert.equal(skipped(lines), reason);
  });

test('recap cards: a stop turned on after the text means no edit', async () => {
  const repositories = world(december16());
  const { cappers } = repositories as unknown as { cappers: { findById: (id: string) => Promise<unknown> } };
  const read = cappers.findById;
  let stopped = false;
  cappers.findById = async (id) => ((stopped = true), read(id));
  repositories.killSwitch!.isKilled = async (target) => target !== RECAP_CARDS_CONTROL && stopped;
  const { sent, lines } = await post(repositories);
  assert.deepEqual(sent.map((s) => s.method), ['POST']);
  assert.equal(skipped(lines), 'stop-engaged');
});

test('recap cards: the switch killed while drawing means no edit', async () => {
  const repositories = world(december16());
  const { cappers } = repositories as unknown as { cappers: { findById: (id: string) => Promise<unknown> } };
  const read = cappers.findById;
  let killed = false;
  cappers.findById = async (id) => ((killed = true), read(id));
  repositories.killSwitch!.isKilled = async (target) => target === RECAP_CARDS_CONTROL && killed;
  const { sent, lines } = await post(repositories);
  assert.deepEqual(sent.map((s) => s.method), ['POST']);
  assert.equal(skipped(lines), 'switch-off');
});

test('recap cards: two card steps at once draw one after the other', async () => {
  const cards = await import('@unit-talk/presentation-cards');
  let active = 0;
  let most = 0;
  recapCardsTestHooks.loadCards = async () => ({
    ...cards,
    renderCard: (async (...args: Parameters<typeof cards.renderCard>) => {
      active += 1;
      most = Math.max(most, active);
      try {
        return await cards.renderCard(...args);
      } finally {
        active -= 1;
      }
    }) as typeof cards.renderCard,
  });
  try {
    const daily = discord();
    const weekly = discord();
    await withEnv(() =>
      Promise.all([
        postRecapSummary('daily', world(december16()), { now: NOW, fetchImpl: daily.fetchImpl }),
        postRecapSummary('weekly', world(december16(), { settledAt: inWindow('weekly') }), { now: NOW, fetchImpl: weekly.fetchImpl }),
      ]),
    );
    assert.equal(daily.sent.filter((s) => s.method === 'PATCH').length, 1);
    assert.equal(weekly.sent.filter((s) => s.method === 'PATCH').length, 1);
    assert.equal(most, 1);
  } finally {
    delete recapCardsTestHooks.loadCards;
  }
});

test('recap cards: after the API stops in the middle of drawing, the next run posts and edits nothing', async () => {
  const repositories = world(december16());
  const fake = discord();
  recapCardsTestHooks.loadCards = () => new Promise(() => undefined);
  recapCardsTestHooks.limits = { makeMs: 50, hangMs: 100 };
  try {
    const first = await post(repositories, 'daily', fake);
    assert.equal(skipped(first.lines), 'drawing-stuck-cards-off-until-restart');
  } finally {
    delete recapCardsTestHooks.loadCards;
    delete recapCardsTestHooks.limits;
  }
  // A restart: the card step's own state starts fresh, the saved rows stay.
  resetRecapCardsForTests();
  const second = await post(repositories, 'daily', fake);
  assert.equal(second.result.ok, true);
  assert.deepEqual(fake.sent.map((s) => s.method), ['POST'], 'the text was recorded as sent before drawing');
});

test('recap cards: the switch route accepts recap-cards and still refuses an unknown name', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const call = async (body: unknown) => {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      headers: {},
      auth: { role: 'operator', identity: 'test-operator' },
    }) as unknown as IncomingMessage;
    let status = 0;
    let answer = '';
    const response = {
      set statusCode(value: number) {
        status = value;
      },
      setHeader: () => undefined,
      end: (text?: string) => {
        answer = String(text ?? '');
      },
    } as unknown as ServerResponse;
    await handleKillSwitchSet(request, response, { repositories, bodyLimitBytes: 1_000_000 } as unknown as ApiRuntimeDependencies);
    return { status, body: JSON.parse(answer) as Record<string, unknown> };
  };
  assert.equal((await call({ target: RECAP_CARDS_CONTROL, killed: false })).status, 400, 'a release needs a reason');
  assert.equal(await repositories.killSwitch!.isKilled(RECAP_CARDS_CONTROL), true);
  const released = await call({ target: RECAP_CARDS_CONTROL, killed: false, reason: 'turn on recap cards' });
  assert.equal(released.status, 200);
  assert.equal(await repositories.killSwitch!.isKilled(RECAP_CARDS_CONTROL), false);
  const unknown = await call({ target: 'recap-card', killed: true });
  assert.equal(unknown.status, 400);
  assert.match(String((unknown.body['error'] as { message: string }).message), /recap-cards/u);
});

test('recap cards: a void on a Track Only pick does not stop the cards', async () => {
  const repositories = world([
    ...december16(),
    { sample: DECEMBER_16[0]!, result: 'void', metadata: { distributionMode: 'track-only' } },
  ]);
  const { patches } = await post(repositories);
  assert.equal(patches.length, 1);
});

test('recap cards: a refused edit is not retried, and a second run posts and edits nothing', async () => {
  const repositories = world(december16());
  const fake = discord({ patchStatus: 403 });
  const first = await post(repositories, 'daily', fake);
  assert.equal(first.result.ok, true);
  assert.equal(skipped(first.lines), 'edit-refused-403');
  const again = await post(repositories, 'daily', fake);
  assert.equal(again.result.ok, true);
  assert.deepEqual(fake.sent.map((s) => s.method), ['POST', 'PATCH'], 'nothing is sent twice');
});

test('recap cards: an edit past its time limit is given up and never sent again', async () => {
  const repositories = world(december16());
  const detail = await computeRecapDetail('daily', repositories, NOW);
  assert.ok(detail);
  const fake = discord({ patchDelayMs: 500 });
  const lines: Record<string, unknown>[] = [];
  await addRecapCards({
    detail,
    message: { channelId: CHANNEL, messageId: '1000000000000000001', embed: { title: 't', color: 1, fields: [], footer: { text: 'f' } } },
    repositories,
    botToken: 'fixture-token',
    fetchImpl: fake.fetchImpl,
    limits: { editMs: 100 },
    log: (line) => lines.push(line),
  });
  assert.equal(skipped(lines), 'edit-timed-out');
  assert.equal(fake.sent.length, 1);
});

async function addDirect(change: Partial<Parameters<typeof addRecapCards>[0]>) {
  const repositories = world(december16());
  const detail = await computeRecapDetail('daily', repositories, NOW);
  assert.ok(detail);
  const fake = discord();
  const lines: Record<string, unknown>[] = [];
  await addRecapCards({
    detail,
    message: { channelId: CHANNEL, messageId: '1000000000000000001', embed: { title: 't', color: 1, fields: [], footer: { text: 'f' } } },
    repositories,
    botToken: 'fixture-token',
    fetchImpl: fake.fetchImpl,
    log: (line) => lines.push(line),
    ...change,
  });
  return { lines, sent: fake.sent };
}

test('recap cards: drawing past its time limit leaves the text alone', async () => {
  const cards = await import('@unit-talk/presentation-cards');
  const { lines, sent } = await addDirect({
    loadCards: () => new Promise((resolve) => setTimeout(() => resolve(cards), 200)),
    limits: { makeMs: 50 },
  });
  assert.equal(skipped(lines), 'too-slow');
  assert.equal(sent.length, 0);
});

test('recap cards: image work that never ends turns cards off until a restart', async () => {
  resetRecapCardsForTests();
  try {
    const first = await addDirect({ loadCards: () => new Promise(() => undefined), limits: { makeMs: 50, hangMs: 200 } });
    assert.equal(skipped(first.lines), 'drawing-stuck-cards-off-until-restart');
    const next = await addDirect({});
    assert.equal(skipped(next.lines), 'cards-off-until-restart');
    assert.equal(next.sent.length, 0);
  } finally {
    resetRecapCardsForTests();
  }
});

test('recap cards: a recap of several messages gets its images on the first, after all have posted', async () => {
  const many: PickInput[] = Array.from({ length: 20 }, (_, index) => ({
    sample: DECEMBER_16[index % 5]!,
    result: index % 3 ? 'loss' : 'win',
  }));
  const { sent, patches, lines } = await post(world(many));
  const posts = sent.filter((s) => s.method === 'POST');
  assert.ok(posts.length > 1, 'main splits this recap');
  const firstDelete = sent.findIndex((s) => s.method === 'DELETE');
  assert.equal(sent[firstDelete - 1]!.method, 'PATCH', 'the edit comes after every message');
  assert.equal(patches.length, 1);
  assert.match(patches[0]!.url, /\/messages\/1000000000000000001$/u);
  assert.equal((patches[0]!.payload['attachments'] as unknown[]).length, 2);
  // WORK-2026121705: then every later page is deleted, once each, in order.
  const deletes = sent.slice(firstDelete);
  assert.ok(deletes.every((s) => s.method === 'DELETE'));
  assert.deepEqual(
    deletes.map((s) => s.url),
    posts.slice(1).map((_, i) => `https://discord.com/api/v10/channels/${CHANNEL}/messages/${1000000000000000002n + BigInt(i)}`),
  );
  const added = lines.find((line) => line['event'] === 'recap-cards.added')!;
  assert.equal(added['laterPages'], posts.length - 1);
  assert.equal(added['deletedPages'], posts.length - 1);
  assert.equal(added['deleteSkipped'], undefined);
});

const MANY: PickInput[] = Array.from({ length: 20 }, (_, index) => ({
  sample: DECEMBER_16[index % 5]!,
  result: index % 3 ? 'loss' : 'win',
}));

test('recap cards: text, receipts and rows are the same with cards on and off, except the edit and deletes', async () => {
  const off = world(MANY, { cards: 'killed' }),
    on = world(MANY);
  const a = await post(off),
    b = await post(on);
  const textOnly = (s: Sent) => s.method === 'POST';
  assert.deepEqual(b.sent.filter(textOnly), a.sent.filter(textOnly));
  assert.deepEqual(
    b.sent.filter((s) => !textOnly(s)).map((s) => s.method),
    ['PATCH', ...a.sent.slice(1).map(() => 'DELETE')],
  );
  const rows = async (r: ReturnType<typeof world>) => {
    const all = [];
    for (let n = 1; n <= MANY.length; n++)
      for (const row of await r.outbox.listByPickId(`pick-${n}`)) {
        const receipt = await r.receipts.findLatestByOutboxId(row.id);
        all.push({
          key: row.idempotency_key,
          target: row.target,
          status: row.status,
          attempts: row.attempt_count,
          error: row.last_error,
          receipt: receipt && { type: receipt.receipt_type, channel: receipt.channel, external: receipt.external_id },
        });
      }
    return all.sort((left, right) => (left.key ?? '').localeCompare(right.key ?? ''));
  };
  const before = await rows(off);
  assert.ok(before.length > 1, 'every page has its row');
  assert.ok(before.every((row) => row.status === 'sent' && row.receipt), 'and its receipt');
  assert.deepEqual(await rows(on), before);
});

test('recap cards: a failed edit deletes nothing', async () => {
  const { sent, lines } = await post(world(MANY), 'daily', discord({ patchStatus: 500 }));
  assert.equal(sent.filter((s) => s.method === 'DELETE').length, 0);
  assert.equal(skipped(lines), 'edit-refused-500');
});

test('recap cards: a stop turned on after the edit deletes nothing', async () => {
  const repositories = world(MANY);
  let stopped = false;
  repositories.killSwitch!.isKilled = async (target) => target !== RECAP_CARDS_CONTROL && stopped;
  const { sent, lines } = await post(repositories, 'daily', discord({ onPatch: () => (stopped = true) }));
  assert.equal(sent.filter((s) => s.method === 'PATCH').length, 1);
  assert.equal(sent.filter((s) => s.method === 'DELETE').length, 0);
  const added = lines.find((line) => line['event'] === 'recap-cards.added')!;
  assert.equal(added['deletedPages'], 0);
  assert.equal(added['deleteSkipped'], 'delete-stop-engaged');
});

test('recap cards: a failed delete is not retried and does not stop the next one', async () => {
  const fake = discord({ deleteStatuses: [500, 204, 204, 204, 204, 204, 204, 204] });
  const { sent, lines } = await post(world(MANY), 'daily', fake);
  const deletes = sent.filter((s) => s.method === 'DELETE');
  const posts = sent.filter((s) => s.method === 'POST');
  assert.equal(deletes.length, posts.length - 1, 'one try for each later page');
  assert.equal(new Set(deletes.map((s) => s.url)).size, deletes.length, 'none twice');
  const added = lines.find((line) => line['event'] === 'recap-cards.added')!;
  assert.equal(added['deletedPages'], posts.length - 2);
  assert.equal(added['deleteSkipped'], 'delete-refused-500');
});

test('recap cards: deletes past their time limit stop, and none is sent again', async () => {
  const repositories = world(MANY);
  const detail = await computeRecapDetail('daily', repositories, NOW);
  assert.ok(detail);
  const fake = discord({ deleteDelayMs: 300 });
  const lines: Record<string, unknown>[] = [];
  const page = (n: number) => ({
    channelId: CHANNEL,
    messageId: String(1000000000000000001n + BigInt(n)),
    embed: { title: 't', color: 1, fields: [], footer: { text: 'f' } },
  });
  await addRecapCards({
    detail,
    message: page(0),
    laterPages: [page(1), page(2), page(3)],
    repositories,
    botToken: 'fixture-token',
    fetchImpl: fake.fetchImpl,
    limits: { deleteMs: 100 },
    log: (line) => lines.push(line),
  });
  assert.deepEqual(fake.sent.map((s) => s.method), ['PATCH', 'DELETE']);
  const added = lines.find((line) => line['event'] === 'recap-cards.added')!;
  assert.equal(added['deletedPages'], 0);
  assert.equal(added['deleteSkipped'], 'delete-timed-out');
});

test('recap cards: one message means no delete and no delete fields in the log', async () => {
  const { sent, lines } = await post(world(december16()));
  assert.equal(sent.filter((s) => s.method === 'DELETE').length, 0);
  const added = lines.find((line) => line['event'] === 'recap-cards.added')!;
  assert.equal('laterPages' in added, false);
});

test('recap cards: when an earlier run posted page 1, the run that posts page 2 adds no images', async () => {
  const many: PickInput[] = Array.from({ length: 20 }, (_, index) => ({
    sample: DECEMBER_16[index % 5]!,
    result: index % 3 ? 'loss' : 'win',
  }));
  const repositories = world(many);
  const first = await post(repositories, 'daily', discord({ failPost: 2 }));
  assert.equal(first.result.ok, false, 'page 2 failed');
  assert.deepEqual(first.sent.map((s) => s.method), ['POST', 'POST']);
  const rerun = await post(repositories);
  assert.deepEqual(rerun.sent.map((s) => s.method), ['POST'], 'only page 2 is posted, and no edit is sent');
  assert.deepEqual(rerun.sent[0]!.payload, first.sent[1]!.payload, 'the post is page 2 again');
  assert.notDeepEqual(rerun.sent[0]!.payload, first.sent[0]!.payload);
  assert.equal(rerun.result.ok, true);
  assert.deepEqual(rerun.lines, []);
});

test('recap cards: 11 and 21 picks for one capper get two and three cards, each with the full totals', async () => {
  for (const [count, cards] of [[11, 2], [21, 3]] as const) {
    const picks: PickInput[] = Array.from({ length: count }, (_, index) => ({
      sample: DECEMBER_16[index % 5]!,
      result: index === 0 ? 'win' : 'loss',
    }));
    const { patches } = await post(world(picks));
    const alts = (patches[0]!.payload['attachments'] as { description: string }[]).map((a) => a.description);
    assert.equal(alts.length, cards, String(count));
    assert.match(alts[0]!, new RegExp(`griff843: 1-${count - 1}, .*Picks 1-10 of ${count}\\.`, 'u'));
    assert.match(alts.at(-1)!, new RegExp(`griff843: 1-${count - 1}, .*Picks ${(cards - 1) * 10 + 1}-${count} of ${count}\\.`, 'u'));
  }
});

test('recap cards: more than 10 images, or more than 12 cappers on a summary, keep the recap text only', async () => {
  const cappers = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`c${i}`, `Capper ${i}`]));
  const thirteen: PickInput[] = Array.from({ length: 13 }, (_, i) => ({ sample: DECEMBER_16[i % 5]!, result: 'win', capperId: `c${i}` }));
  const weekly = await post(world(thirteen, { cappers, settledAt: inWindow('weekly') }), 'weekly');
  assert.equal(skipped(weekly.lines), 'too-many-cappers');
  const daily = await post(world(thirteen.slice(0, 10), { cappers }));
  assert.equal(skipped(daily.lines), 'too-many-images');
  const twelve = await post(world(thirteen.slice(0, 12), { cappers, settledAt: inWindow('weekly') }), 'weekly');
  assert.equal(twelve.patches.length, 1);
  const nine = await post(world(thirteen.slice(0, 9), { cappers }));
  assert.equal((nine.patches[0]!.payload['attachments'] as unknown[]).length, 10);
});

test('recap cards: the scheduler path finds the saved capper name on the card', async () => {
  resetRecapSchedulerStateForTests();
  const repositories = world(december16(), { cappers: { [GRIFF]: 'Saved Name' } });
  const fake = discord();
  const previousFetch = globalThis.fetch;
  globalThis.fetch = fake.fetchImpl;
  try {
    await withEnv(() =>
      checkAndPostRecapsForTests(repositories, { info: () => undefined, error: () => undefined }, () => new Date('2026-12-17T16:00:30.000Z')),
    );
  } finally {
    globalThis.fetch = previousFetch;
    resetRecapSchedulerStateForTests();
  }
  const patch = fake.sent.find((s) => s.method === 'PATCH');
  assert.ok(patch, 'the scheduler adds the card');
  assert.match((patch.payload['attachments'] as { description: string }[])[0]!.description, /Saved Name: 1-4/u);
});

test('recap cards: the API route path finds the saved capper name on the card', async () => {
  const window = getRecapWindow('daily', new Date());
  const settledAt = new Date(Date.parse(window.startsAt) + 60 * 60 * 1000).toISOString();
  const repositories = world(december16(), { cappers: { [GRIFF]: 'Saved Name' }, settledAt });
  const fake = discord();
  const previousFetch = globalThis.fetch;
  globalThis.fetch = fake.fetchImpl;
  const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({ period: 'daily', channel: CHANNEL }))]), {
    headers: {},
  }) as unknown as IncomingMessage;
  let answer = '';
  const response = {
    writeHead: () => response,
    setHeader: () => undefined,
    end: (body?: string) => {
      answer = String(body ?? '');
    },
  } as unknown as ServerResponse;
  try {
    await withEnv(() =>
      handleRecapPost(request, response, { repositories, bodyLimitBytes: 1_000_000 } as unknown as ApiRuntimeDependencies),
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
  assert.deepEqual(fake.sent.map((s) => s.method), ['POST', 'PATCH'], answer);
  assert.match(fake.sent[1]!.url, new RegExp(`/channels/${CHANNEL}/messages/`, 'u'));
  assert.match((fake.sent[1]!.payload['attachments'] as { description: string }[])[0]!.description, /Saved Name: 1-4/u);
});

type CardPackage = typeof import('@unit-talk/presentation-cards');
/**
 * Nine cappers, one pick each: a summary and nine capper cards, ten images. Image `at` goes
 * wrong as `wrong` says; every other image is drawn for real. Counts the drawings started.
 */
async function oneImageGoesWrong(
  wrong: (cards: CardPackage, args: Parameters<CardPackage['renderCard']>) => ReturnType<CardPackage['renderCard']>,
  at = 3,
) {
  const cards = await import('@unit-talk/presentation-cards');
  let started = 0;
  recapCardsTestHooks.loadCards = async () => ({
    ...cards,
    renderCard: ((...args: Parameters<CardPackage['renderCard']>) =>
      started++ === at ? wrong(cards, args) : cards.renderCard(...args)) as CardPackage['renderCard'],
  });
  try {
    const cappers = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`c${i}`, `Capper ${i}`]));
    const nine: PickInput[] = Array.from({ length: 9 }, (_, i) => ({ sample: DECEMBER_16[i % 5]!, result: 'win', capperId: `c${i}` }));
    const out = await post(world(nine, { cappers }));
    return { ...out, started, posts: out.sent.filter((s) => s.method === 'POST') };
  } finally {
    delete recapCardsTestHooks.loadCards;
  }
}

test('recap cards: a card that does not fit keeps the recap text only, with no edit', async () => {
  // A capper card is refused when any text would be cut short; the real renderCard then gives no image.
  const out = await oneImageGoesWrong((cards, [id, version, input, , options]) =>
    cards.renderCard(id, version, input, () => null, options),
  );
  assert.equal(skipped(out.lines), 'not-drawn');
  assert.equal(out.result.ok, true);
  assert.equal(out.posts.length, 1, 'the text is posted');
  assert.equal(out.patches.length, 0, 'no edit');
  assert.equal(out.started, 4, 'no image is drawn after the one that failed');
});

test('recap cards: an image over 800 KB keeps the recap text only, and exactly 800 KB is still sent', async () => {
  const sized = (bytes: number) => async (cards: CardPackage, args: Parameters<CardPackage['renderCard']>) => {
    const card = await cards.renderCard(...args);
    return card && { ...card, png: Buffer.alloc(bytes) };
  };
  const over = await oneImageGoesWrong(sized(800 * 1024 + 1));
  assert.equal(skipped(over.lines), 'image-too-large');
  assert.equal(over.posts.length, 1, 'the text is posted');
  assert.equal(over.patches.length, 0, 'no edit');
  const limit = await oneImageGoesWrong(sized(800 * 1024));
  assert.equal(limit.patches.length, 1, 'an image of exactly 800 KB is sent');
  assert.equal(limit.lines.find((line) => line['event'] === 'recap-cards.added')?.['images'], 10);
});

test('recap cards: any one of the ten images failing keeps the recap text only, with no edit', async () => {
  const cases: [string, Parameters<typeof oneImageGoesWrong>[0], number][] = [
    ['the drawing throws', (cards, [id, version, input, , options]) =>
      cards.renderCard(id, version, input, () => { throw new Error('drawing failed'); }, options), 3],
    ['the PNG encoding fails', (cards, [id, version, input, build, options]) =>
      cards.renderCard(id, version, input, build, { ...options, rasterize: () => Promise.reject(new Error('encoding failed')) }), 3],
    ['the first image fails', (cards, [id, version, input, , options]) =>
      cards.renderCard(id, version, input, () => { throw new Error('drawing failed'); }, options), 0],
    ['the tenth image fails', (cards, [id, version, input, , options]) =>
      cards.renderCard(id, version, input, () => { throw new Error('drawing failed'); }, options), 9],
  ];
  for (const [name, wrong, at] of cases) {
    const out = await oneImageGoesWrong(wrong, at);
    assert.equal(skipped(out.lines), 'not-drawn', name);
    assert.equal(out.posts.length, 1, `${name}: the text is posted`);
    assert.equal(out.patches.length, 0, `${name}: no edit`);
  }
});

// ---------------------------------------------------------------------------
// Player photos and the best winning play behind the figures
// ---------------------------------------------------------------------------

const PHOTO_URL = 'https://cdn.nba.com/headshots/nba/latest/1040x760/1628369.png';
/** One recap through the card step, with a stand-in photo host. Returns every drawn SVG. */
async function withPhotos(
  inputs: PickInput[],
  options: {
    photo?: () => Promise<Response>;
    period?: 'daily' | 'weekly';
    cappers?: Record<string, string>;
    alter?: (png: Buffer, svg: string) => Buffer;
    /** The photo on file now for the sample's player, and what confirming it finds. */
    onFile?: string;
    confirmed?: string | null;
    /** Confirming never answers. */
    stuck?: boolean;
  } = {},
) {
  const bytes = await readFile(
    new URL('../../../packages/presentation-cards/assets/fixtures/nba-1628369.png', import.meta.url),
  );
  const repositories = world(inputs, options.cappers ? { cappers: options.cappers } : {});
  const findById = repositories.participants.findById.bind(repositories.participants);
  if (options.onFile)
    repositories.participants.findById = (async (id: string) =>
      id.startsWith('player:')
        ? { id, participant_type: 'player', display_name: 'Player', sport: 'NBA', metadata: { headshot_url: options.onFile } }
        : findById(id)) as typeof findById;
  const confirming: string[] = [];
  const detail = await computeRecapDetail(options.period ?? 'daily', repositories, options.period === 'weekly' ? new Date('2026-12-21T23:30:00.000Z') : NOW);
  assert.ok(detail);
  const fake = discord();
  const lines: Record<string, unknown>[] = [];
  const svgs: string[] = [];
  const fetched: string[] = [];
  const photoCacheDir = await mkdtemp(join(tmpdir(), 'recap-photos-'));
  resetRecapCardsForTests();
  try {
    await addRecapCards({
      detail,
      message: { channelId: CHANNEL, messageId: '1000000000000000001', embed: { title: 't', color: 1, fields: [], footer: { text: 'f' } } },
      repositories,
      botToken: 'fixture-token',
      fetchImpl: fake.fetchImpl,
      photoCacheDir,
      ...(options.stuck ? { limits: { confirmMs: 50 } } : {}),
      resolveHeadshot: async (name) => {
        confirming.push(name);
        if (options.stuck) await new Promise(() => undefined);
        const url = options.confirmed === undefined ? (options.onFile ?? null) : options.confirmed;
        return { url, reason: url ? 'confirmed' : 'identity-mismatch' };
      },
      photoFetchImpl: (async (url: string | URL | Request) => {
        fetched.push(String(url));
        return options.photo
          ? options.photo()
          : new Response(new Uint8Array(bytes), { headers: { 'content-type': 'image/png' } });
      }) as typeof fetch,
      loadCards: async () => {
        const cards = await import('@unit-talk/presentation-cards');
        return {
          ...cards,
          renderCard: async (...args: Parameters<typeof cards.renderCard>) => {
            const card = await cards.renderCard(...args);
            if (!card) return card;
            svgs.push(card.svg);
            return { ...card, png: options.alter?.(card.png, card.svg) ?? card.png };
          },
        };
      },
      log: (line) => lines.push(line),
    });
  } finally {
    await rm(photoCacheDir, { recursive: true, force: true });
  }
  return { lines, svgs, fetched, confirming, patches: fake.sent.filter((s) => s.method === 'PATCH') };
}
const propSample = LAYOUT_SAMPLES.find((sample) => sample.id === 'prop-photo')!;
/** A won prop with a photo the API confirmed when the pick was submitted. */
const wonProp = (metadata: Record<string, unknown> = {}): PickInput => ({
  sample: propSample,
  result: 'win',
  stakeUnits: 5,
  metadata: { thumbnailUrl: PHOTO_URL, thumbnailVerified: true, ...metadata },
});
/** Heads are drawn in a circle; the best play's photo is the one at x 88. */
const heads = (svg: string): number => svg.split('clip-path="url(#head)"').length - 1;
const playerBehind = (svg: string): boolean => /<image [^>]*x="88" [^>]*width="600"/u.test(svg);

test('recap cards: a prop shows its player, and the best winning play is behind the figures', async () => {
  const out = await withPhotos([...december16(), wonProp(), wonProp()]);
  assert.equal(out.patches.length, 1);
  assert.equal(out.svgs.length, 1);
  assert.equal(heads(out.svgs[0]!), 2);
  assert.equal(playerBehind(out.svgs[0]!), true);
  assert.deepEqual(out.fetched, [PHOTO_URL], 'one player is fetched once');
});

test('recap cards: a losing prop is on its row but never behind the figures', async () => {
  const out = await withPhotos([...december16(), { ...wonProp(), result: 'loss' }]);
  assert.equal(heads(out.svgs[0]!), 1);
  assert.equal(playerBehind(out.svgs[0]!), false);
});

test('recap cards: a summary has the best play of all cappers behind it, and each card its own', async () => {
  const cappers = { a: 'Ann', b: 'Bob' };
  const daily = await withPhotos([...december16('a'), { ...wonProp(), capperId: 'b' }], { cappers });
  assert.deepEqual(daily.svgs.map(playerBehind), [true, false, false]);
  assert.deepEqual(daily.svgs.map(heads), [0, 0, 0]);
  // Bob's only pick fills Bob's card, with the player large.
  assert.deepEqual(
    daily.svgs.map((svg) => svg.includes('x="600" y="95" width="600" height="450"')),
    [false, true, false],
  );
  assert.ok(daily.svgs[1]!.includes('x="1096" y="28"'), "with the league's logo");
  const weekly = await withPhotos([...december16(), wonProp()], { period: 'weekly' });
  assert.deepEqual(weekly.svgs.map(playerBehind), [true]);
});

test('recap cards: a weekly summary still draws when its best play cannot be read', async () => {
  const out = await withPhotos([...december16(), wonProp({ ticketType: 'parlay' })], { period: 'weekly' });
  assert.equal(out.patches.length, 1);
  assert.equal(playerBehind(out.svgs[0]!), false);
});

test('recap cards: a photo that is unconfirmed, missing or slow gives the logo card, never no card', async () => {
  const cases: [string, Record<string, unknown>, (() => Promise<Response>) | undefined, number][] = [
    ['not confirmed', { thumbnailVerified: false }, undefined, 0],
    ['another player', { participantId: 'player:someone-else' }, undefined, 0],
    ['another host', { thumbnailUrl: 'https://example.com/a.png' }, undefined, 0],
    ['not found', {}, async () => new Response('', { status: 404 }), 1],
    ['never answers', {}, () => new Promise((resolve) => setTimeout(() => resolve(new Response('')), 2_000)), 1],
  ];
  // Together, since one waits for its limit; each has its own data and folder.
  await Promise.all(
    cases.map(async ([name, metadata, photo, fetches]) => {
      const out = await withPhotos([...december16(), wonProp(metadata)], photo ? { photo } : {});
      assert.equal(out.patches.length, 1, name);
      assert.equal(heads(out.svgs[0]!), 0, name);
      assert.equal(playerBehind(out.svgs[0]!), false, name);
      assert.equal(out.fetched.length, fetches, name);
    }),
  );
});

test('recap cards: a pick saved without a photo shows the one its player has now, once confirmed', async () => {
  const unsaved = wonProp({ thumbnailUrl: undefined, thumbnailVerified: undefined });
  const found = await withPhotos([...december16(), unsaved, unsaved], { onFile: PHOTO_URL });
  assert.equal(heads(found.svgs[0]!), 2);
  assert.equal(playerBehind(found.svgs[0]!), true);
  assert.equal(found.confirming.length, 1, 'one player is confirmed once');
  const weekly = await withPhotos([...december16(), unsaved], { period: 'weekly', onFile: PHOTO_URL });
  assert.equal(playerBehind(weekly.svgs[0]!), true);
  const refused = await withPhotos([...december16(), unsaved], { onFile: PHOTO_URL, confirmed: null });
  assert.equal(refused.patches.length, 1);
  assert.equal(heads(refused.svgs[0]!), 0);
  assert.deepEqual(refused.fetched, []);
  const stuck = await withPhotos([...december16(), unsaved, wonProp()], { onFile: PHOTO_URL, stuck: true });
  assert.equal(stuck.patches.length, 1);
  assert.equal(heads(stuck.svgs[0]!), 1, 'a slow check costs only its own photo');
  const saved = await withPhotos([...december16(), wonProp()], { onFile: PHOTO_URL });
  assert.deepEqual(saved.confirming, [], 'a saved photo needs no second look');
});

test('recap cards: a card too large with photos is sent without them', async () => {
  const out = await withPhotos([...december16(), wonProp()], {
    alter: (png, svg) => (heads(svg) ? Buffer.alloc(800 * 1024 + 1) : png),
  });
  assert.equal(out.patches.length, 1);
  assert.deepEqual(out.svgs.map(heads), [1, 0]);
  assert.ok(out.patches[0]!.files[0]!.bytes <= 800 * 1024);
});

test('recap text names the market in words, and keeps part-of-game bets apart', () => {
  for (const [saved, shown] of [
    ['player_points_ou', 'player prop'],
    ['player_prop_ou', 'player prop'],
    ['goals-all-game-ou', 'player prop'],
    ['spread', 'spread'],
    ['game_total_ou', 'game total'],
    ['game_total', 'game total'],
    ['team_total_ou', 'team total'],
    ['moneyline', 'moneyline'],
    ['1h_spread', '1h spread'],
    ['player_1q_points_ou', 'player 1q points'],
  ] as const)
    assert.equal(recapMarketLabel(saved), shown);
});
