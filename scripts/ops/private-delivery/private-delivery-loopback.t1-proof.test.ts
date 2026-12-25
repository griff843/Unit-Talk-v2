/**
 * WORK-2026122506: a saved pick reaches its capper's own private channel, once.
 *
 * What is real: the API submission handler, the database with every migration, the
 * `discord:official-picks` claim, the kill switch, the dispatch ledger, the Discord
 * adapter's own HTTP requests and the atomic confirm. What is not: Discord, which is
 * an HTTP server on this machine. Nothing is sent outside it.
 *
 * WORK-2026103007 proves the same steps with a stand-in adapter and a pick moved off
 * the real target, because staging is shared: releasing `official-picks` there would
 * claim other runs' picks. So this suite runs only on a disposable loopback database
 * and skips everywhere else, staging included.
 *
 * It lives here because the API and the worker may not import each other.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadEnvironment } from '@unit-talk/config';
import {
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  isApprovedLiveProofTarget,
  isLoopbackTarget,
  type RepositoryBundle,
} from '@unit-talk/db';
import { retryDeliveryController } from '../../../apps/api/src/controllers/retry-delivery-controller.js';
import { handleSubmitPick } from '../../../apps/api/src/handlers/submit-pick.js';
import { createDiscordDeliveryAdapter } from '../../../apps/worker/src/delivery-adapters.js';
import { runWorkerCycles } from '../../../apps/worker/src/runner.js';

const environment = loadEnvironment();
const supabaseUrl = environment.SUPABASE_URL ?? '';
const serviceRoleKey = environment.SUPABASE_SERVICE_ROLE_KEY ?? '';
const disposable = isLoopbackTarget(supabaseUrl) && isApprovedLiveProofTarget(supabaseUrl, process.env);
const skip = disposable ? false : 'runs only on a disposable loopback database';

const TARGET = 'discord:official-picks';
const GUILD = '100000000000000001';
const RESERVED = '100000000000000004';
const FAR_FUTURE = '2099-01-01T00:00:00Z';
const run = randomUUID().slice(0, 8);
const ann = { id: `private-ann-${run}`, channel: '100000000000000011' };
const bob = { id: `private-bob-${run}`, channel: '100000000000000012' };
const unmapped = `private-unmapped-${run}`;

interface Message {
  id: string;
  channel: string;
  body: { nonce?: string; embeds?: unknown[] };
}
type Mode = 'ok' | 'create-then-502' | 'create-then-hang' | 'unlocked' | 'archived';

let repositories: RepositoryBundle;
let discord: Server;
let discordUrl = '';
let mode: Mode = 'ok';
let messages: Message[] = [];
let requests: string[] = [];
let onMessage: (() => void) | null = null;
let parked: Array<{ id: string; next_attempt_at: string | null }> = [];
let switchWasKilled = true;

async function rest<T>(path: string, method = 'GET', body?: unknown): Promise<T[]> {
  const response = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal(response.ok, true, `${method} ${path} failed (${response.status})`);
  return (await response.json()) as T[];
}

/** Just enough of Discord: read a thread, reopen it, post in it. */
function startDiscord(): Promise<Server> {
  let nextId = 0;
  let reopened = false;
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    request.on('end', () => {
      const reply = (status: number, body: unknown) => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      const [, , channel = '', leaf] = (request.url ?? '').split('/');
      requests.push(`${request.method} ${channel}${leaf ? `/${leaf}` : ''}`);
      if (request.method === 'GET') {
        return reply(200, {
          id: channel,
          guild_id: GUILD,
          type: 11,
          thread_metadata: { archived: mode === 'archived' && !reopened, locked: mode !== 'unlocked' },
        });
      }
      if (request.method === 'PATCH') {
        reopened = true;
        return reply(200, {});
      }
      const id = `2000000000000${String((nextId += 1)).padStart(5, '0')}`;
      messages.push({ id, channel, body: JSON.parse(raw) as Message['body'] });
      onMessage?.();
      if (mode === 'create-then-hang') return;
      if (mode === 'create-then-502') return reply(502, { message: 'bad gateway' });
      return reply(200, { id });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function setKilled(killed: boolean) {
  await repositories.killSwitch!.setKilled({
    target: 'official-picks',
    killed,
    actor: 'private-delivery-proof',
    reason: 'disposable database proof',
  });
}

async function submit(capperId: string, label: string) {
  const overrides: Record<string, string> = {
    UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED: 'true',
    UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: [ann.id, bob.id, unmapped].join(','),
    UNIT_TALK_ENABLED_TARGETS: 'official-picks',
    UNIT_TALK_APP_ENV: 'production',
    DISCORD_GUILD_ID: GUILD,
    DISCORD_CAPPER_CHANNEL_ID: RESERVED,
  };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  const away = `Northgate ${label} ${run}`;
  const home = `Southport ${label} ${run}`;
  const eventName = `${away} at ${home}`;
  try {
    return await handleSubmitPick(
      {
        body: {
          source: 'smart-form',
          market: 'NFL moneyline',
          selection: `${away} ML`,
          odds: -135,
          stakeUnits: 2.5,
          confidence: 0.7,
          eventName,
          metadata: {
            sport: 'NFL',
            capper: capperId,
            distributionMode: 'delivery-eligible',
            participantResolution: {
              resolution: 'manual',
              sportId: 'NFL',
              eventId: null,
              manualOverride: true,
              reason: 'canonical-coverage-gap',
              enteredEventName: eventName,
              enteredParticipants: [
                { role: 'away', displayName: away, canonicalParticipantId: null },
                { role: 'home', displayName: home, canonicalParticipantId: null },
              ],
            },
          },
        },
        auth: { role: 'capper', capperId, identity: capperId },
      },
      repositories,
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Submits, and returns the one row the API queued for the pick. */
async function queue(capperId: string, label: string) {
  const result = await submit(capperId, label);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.ok(result.body.ok);
  const { pickId } = result.body.data;
  const rows = await repositories.outbox.listByPickId(pickId);
  assert.equal(rows.length, 1, 'one saved pick, one queued delivery');
  assert.equal(rows[0]!.target, TARGET);
  return { pickId, outboxId: rows[0]!.id, selection: `Northgate ${label} ${run} ML` };
}

function work(options: { workerId?: string; maxCycles?: number; staleClaimMs?: number; bundle?: RepositoryBundle } = {}) {
  return runWorkerCycles({
    repositories: options.bundle ?? repositories,
    workerId: options.workerId ?? 'private-delivery-worker',
    targets: [TARGET],
    deliver: createDiscordDeliveryAdapter({
      dryRun: false,
      botToken: 'made-up-token',
      targetMap: {},
      apiBaseUrl: discordUrl,
    }),
    persistenceMode: 'database',
    maxCycles: options.maxCycles ?? 1,
    ...(options.staleClaimMs === undefined ? {} : { staleClaimMs: options.staleClaimMs }),
    pollIntervalMs: 0,
    workerHeartbeatIntervalMs: 0,
    autoRecoveryEnabled: false,
    sleep: async () => {},
  });
}

const makeDueNow = (outboxId: string) =>
  rest(`distribution_outbox?id=eq.${outboxId}`, 'PATCH', { next_attempt_at: null });
const row = async (outboxId: string) =>
  (await rest<{ status: string; last_error: string | null }>(`distribution_outbox?id=eq.${outboxId}&select=status,last_error`))[0]!;
const receipts = (outboxId: string) =>
  rest<{ status: string; channel: string; external_id: string }>(
    `distribution_receipts?outbox_id=eq.${outboxId}&select=status,channel,external_id`,
  );
const ledger = async (outboxId: string) =>
  (
    await rest<{ action: string }>(
      `audit_log?entity_id=eq.${outboxId}&action=like.distribution.dispatch_*&select=action&order=created_at`,
    )
  ).map((entry) => entry.action.replace('distribution.dispatch_', ''));
const pickStatus = async (pickId: string) => (await repositories.picks.findPickById(pickId))?.status;

function reset(next: Mode = 'ok') {
  mode = next;
  messages = [];
  requests = [];
  onMessage = null;
}

before(async () => {
  if (skip) return;
  repositories = createDatabaseRepositoryBundle(createServiceRoleDatabaseConnectionConfig(environment));
  discord = await startDiscord();
  discordUrl = `http://127.0.0.1:${(discord.address() as AddressInfo).port}`;
  process.env['UNIT_TALK_ENABLED_TARGETS'] = 'official-picks';

  const mapping = (channel: string) => ({
    discord: { guildId: GUILD, picksChannelId: channel, discussionChannelId: '100000000000000013' },
  });
  await rest('cappers', 'POST', [
    { id: ann.id, display_name: 'Ann Proof', active: true, metadata: mapping(ann.channel) },
    { id: bob.id, display_name: 'Bob Proof', active: true, metadata: mapping(bob.channel) },
    { id: unmapped, display_name: 'Unmapped Proof', active: true, metadata: {} },
  ]);

  // Other suites' queued picks wait until this one is done.
  const busy = await rest(`distribution_outbox?target=eq.${TARGET}&status=eq.processing&select=id`);
  assert.equal(busy.length, 0, 'another worker holds an official-picks row on this disposable database');
  parked = await rest(`distribution_outbox?target=eq.${TARGET}&status=eq.pending&select=id,next_attempt_at`);
  for (const other of parked) {
    await rest(`distribution_outbox?id=eq.${other.id}`, 'PATCH', { next_attempt_at: FAR_FUTURE });
  }
  switchWasKilled = await repositories.killSwitch!.isKilled('official-picks');
});

after(async () => {
  if (skip) return;
  if (repositories) await setKilled(switchWasKilled);
  for (const other of parked) {
    await rest(`distribution_outbox?id=eq.${other.id}`, 'PATCH', { next_attempt_at: other.next_attempt_at });
  }
  discord?.closeAllConnections();
  discord?.close();
});

test('two cappers: nothing is sent while the switch is off, then each pick goes once to its own channel', { skip }, async () => {
  reset();
  await setKilled(true);
  const first = await queue(ann.id, 'first');
  const second = await queue(bob.id, 'second');

  const [stopped] = await work();
  assert.equal(stopped!.results[0]!.status, 'kill-switch-engaged');
  assert.deepEqual(requests, [], 'a stopped worker makes no request to Discord');
  assert.equal((await row(first.outboxId)).status, 'pending');

  await setKilled(false);
  const cycles = await work({ maxCycles: 4 });
  assert.deepEqual(cycles.map((cycle) => cycle.results[0]!.status), ['sent', 'sent', 'idle', 'idle']);

  assert.deepEqual(messages.map((message) => message.channel).sort(), [ann.channel, bob.channel]);
  for (const [capper, pick] of [[ann, first], [bob, second]] as const) {
    const [message] = messages.filter((candidate) => candidate.channel === capper.channel);
    const text = JSON.stringify(message!.body.embeds);
    assert.ok(text.includes(pick.selection), text);
    assert.match(text, /-135/u);
    assert.match(text, /2\.5/u);
    assert.deepEqual(await receipts(pick.outboxId), [
      { status: 'sent', channel: capper.channel, external_id: message!.id },
    ]);
    assert.deepEqual(await ledger(pick.outboxId), ['started', 'delivered']);
    assert.equal(await pickStatus(pick.pickId), 'posted');
    assert.equal((await repositories.outbox.listByPickId(pick.pickId)).length, 1, 'no copy queued for anywhere else');
  }
});

test('a capper with no private channel: the pick is saved, the capper is told why, and nothing is queued', { skip }, async () => {
  reset();
  await setKilled(false);
  const result = await submit(unmapped, 'unmapped');
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.ok(result.body.ok);
  assert.equal(result.body.data.deliveryPosture, 'delivery-refused');
  assert.match(JSON.stringify(result.body.data), /discord-routing-absent/u);
  assert.deepEqual(await repositories.outbox.listByPickId(result.body.data.pickId), []);
  await work();
  assert.deepEqual(requests, []);
});

test('two workers at once: six picks, six messages', { skip }, async () => {
  reset();
  await setKilled(false);
  const picks = [];
  for (let index = 0; index < 6; index += 1) picks.push(await queue(ann.id, `race${index}`));
  await Promise.all(['a', 'b'].map((name) => work({ workerId: `private-delivery-${name}`, maxCycles: 6 })));
  assert.equal(messages.length, 6);
  assert.equal(new Set(messages.map((message) => message.body.nonce)).size, 6);
  for (const pick of picks) assert.equal((await receipts(pick.outboxId)).length, 1);
});

test('Discord took the message but saving that failed: the retry records it and does not post again', { skip }, async () => {
  reset();
  await setKilled(false);
  const pick = await queue(ann.id, 'confirm');
  const outbox = Object.create(repositories.outbox) as RepositoryBundle['outbox'];
  outbox.confirmDeliveryAtomic = async () => {
    throw new Error('connection reset');
  };
  const [failed] = await work({ bundle: { ...repositories, outbox } });
  assert.equal(failed!.results[0]!.status, 'failed');
  assert.equal(await pickStatus(pick.pickId), 'queued');

  await makeDueNow(pick.outboxId);
  const [recovered] = await work();
  assert.equal(recovered!.results[0]!.status, 'sent');
  assert.equal(messages.length, 1);
  assert.equal((await receipts(pick.outboxId))[0]!.external_id, messages[0]!.id);
  assert.equal(await pickStatus(pick.pickId), 'posted');
});

test('a worker killed mid-send: the pick is held for a person, and never posted twice', { skip }, async () => {
  reset('create-then-hang');
  await setKilled(false);
  const pick = await queue(ann.id, 'crash');
  const posted = new Promise<void>((resolve) => (onMessage = resolve));
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(new URL('./crash-worker.ts', import.meta.url)), discordUrl],
    { stdio: 'ignore', env: process.env },
  );
  const exited = new Promise<NodeJS.Signals | null>((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
  await Promise.race([
    posted,
    exited.then(() => Promise.reject(new Error('the worker process ended before it posted'))),
  ]);
  child.kill('SIGKILL');
  assert.equal(await exited, 'SIGKILL');
  assert.equal((await row(pick.outboxId)).status, 'processing', 'the dead worker still holds the row');

  mode = 'ok';
  await rest(`distribution_outbox?id=eq.${pick.outboxId}`, 'PATCH', { claimed_at: '2026-01-01T00:00:00Z' });
  const [cycle] = await work();
  assert.deepEqual(cycle!.reapedOutboxIds, [pick.outboxId]);
  await makeDueNow(pick.outboxId);
  await work();
  assert.equal(messages.length, 1);
  const held = await row(pick.outboxId);
  assert.equal(held.status, 'dead_letter');
  assert.match(held.last_error ?? '', /ambiguous-prior-dispatch/u);
  assert.deepEqual(await receipts(pick.outboxId), []);
});

test('an unclear Discord error is held, and only a person who checked the channel can resend it', { skip }, async () => {
  reset('create-then-502');
  await setKilled(false);
  const pick = await queue(bob.id, 'unclear');
  await work();
  await makeDueNow(pick.outboxId);
  mode = 'ok';
  await work();
  assert.equal(messages.length, 1);
  assert.equal((await row(pick.outboxId)).status, 'dead_letter');

  const request = { reason: 'proof', actor: 'operator' };
  const refused = await retryDeliveryController(pick.pickId, request, repositories);
  assert.equal(refused.status, 409);
  assert.match(JSON.stringify(refused.body), /DELIVERY_OUTCOME_AMBIGUOUS/u);

  const allowed = await retryDeliveryController(pick.pickId, { ...request, confirmedNotDelivered: true }, repositories);
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  await work();
  assert.equal(messages.length, 2);
  assert.equal(messages[1]!.channel, bob.channel);
  assert.equal((await receipts(pick.outboxId)).length, 1);
  assert.equal(await pickStatus(pick.pickId), 'posted');
});

test('an unlocked channel gets nothing; an archived one is reopened first', { skip }, async () => {
  reset('unlocked');
  await setKilled(false);
  const pick = await queue(ann.id, 'unlocked');
  await work();
  assert.deepEqual(messages, []);
  assert.equal((await row(pick.outboxId)).status, 'pending');
  assert.deepEqual(await ledger(pick.outboxId), ['started', 'not_created']);

  mode = 'archived';
  requests = [];
  await makeDueNow(pick.outboxId);
  await work();
  assert.deepEqual(requests, [
    `GET ${ann.channel}`,
    `PATCH ${ann.channel}`,
    `GET ${ann.channel}`,
    `POST ${ann.channel}/messages`,
  ]);
  assert.equal(await pickStatus(pick.pickId), 'posted');
});
