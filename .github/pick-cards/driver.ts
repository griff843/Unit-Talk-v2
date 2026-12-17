// The worker's own loop, posting and card code, on in-memory storage. Only network addresses are swapped.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInMemoryRepositoryBundle } from '@unit-talk/db';
import { humanCapperDeliveryAuthorizationVersion } from '@unit-talk/contracts';
import '../src/runtime.js';
import '../src/certification-runtime.js';
import { createDeliveryAdapter } from '../src/delivery-adapters.js';
import { runWorkerCycles } from '../src/runner.js';
import { createPickCardStep, loadCardPackage } from '../src/pick-card.js';
const host = 'http://standin:8080', real = globalThis.fetch;
globalThis.fetch = ((url: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(String(url));
  return real(u.hostname === 'discord.com' ? host + u.pathname : `${host}/photo${u.pathname}`, init);
}) as typeof fetch;
const cg = (f: string) => { try { return readFileSync(`/sys/fs/cgroup/${f}`, 'utf8'); } catch { return ''; } };
const stat = (k: string) => Math.round(Number(new RegExp(`^${k} (\\d+)`, 'm').exec(cg('memory.stat'))?.[1] ?? 0) / 1e6);
const mem = () => ({ now: Math.round(Number(cg('memory.current')) / 1e6), peak: Math.round(Number(cg('memory.peak')) / 1e6), anon: stat('anon'), file: stat('file') });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const base = createInMemoryRepositoryBundle();
const participants = new Map<string, any>();
const repositories: any = { ...base, participants: { findById: async (id: string) => participants.get(id) ?? null } };
await base.killSwitch!.setKilled({ target: 'official-picks', killed: false, actor: 'image-check' } as any);
let line: any = null, loadMs = 0;
const step = createPickCardStep({
  repositories, botToken: 'made-up', log: (l) => { line = l; },
  loadCards: async () => { const t = performance.now(); const c = await loadCardPackage(); loadMs = Math.round(performance.now() - t); return c; },
});
const cycle = () => runWorkerCycles({
  repositories, workerId: 'image-check', targets: ['discord:official-picks'],
  deliver: createDeliveryAdapter({ kind: 'discord', dryRun: false } as any), maxCycles: 1, persistenceMode: 'in_memory', afterSent: step,
} as any);
setInterval(() => {}, 1000);
for (let i = 0; i < 3; i++) { await cycle(); await sleep(5000); }
console.log('IDLE', JSON.stringify(mem()));
const { readFile } = await import('node:fs/promises');
const ids = (JSON.parse(await readFile('/in/queue.json', 'utf8')) as { id: string; payload: any }[]).filter((x) => !process.env.ONLY || x.id === process.env.ONLY);
for (const key of JSON.parse(await readFile('/in/team-keys.json', 'utf8')) as string[])
  participants.set(`team:${key}`, { id: `team:${key}`, participant_type: 'team', sport: key.split('_').pop(), external_id: key });
let message = 1e6, failed = 0;
for (const { id, payload } of ids) {
  line = null; loadMs = 0;
  const pickId = randomUUID(), now = new Date().toISOString();
  await base.picks.savePick({ ...payload, id: pickId, submissionId: randomUUID(), approvalStatus: 'approved', promotionStatus: 'not_eligible', lifecycleState: 'queued', createdAt: now,
    metadata: { ...payload.metadata, distributionMode: 'delivery-eligible', deliveryAuthorization: { version: humanCapperDeliveryAuthorizationVersion, decision: 'authorized', capperId: 'griff843', authority: 'server-allowlist', allowlistSource: 'UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST', decidedAt: now } } } as any);
  payload.deliveryDestination = { version: 'capper-discord-routing/v1', guildId: '100000000000000001', channelId: '123456789012345678', capperId: 'griff843', source: 'cappers.metadata.discord.picksChannelId' };
  await base.outbox.enqueue({ pickId, target: 'discord:official-picks', payload, idempotencyKey: randomUUID() } as any);
  const t = performance.now(); const [c]: any = await cycle();
  const ms = Math.round(performance.now() - t);
  const status = c?.results?.[0]?.status;
  if (status !== 'sent' || line?.event !== 'worker.pick-card-added') failed++;
  console.log('CARD', JSON.stringify({ id, message: message++, status, ms, loadMs, ...line, ...mem() }));
  await sleep(300);
}
const oom = /oom_kill (\d+)/.exec(cg('memory.events'))?.[1];
console.log('DONE', JSON.stringify({ failed, oom, limit: cg('memory.max').trim(), ...mem() }));
process.exit(failed ? 1 : 0);
