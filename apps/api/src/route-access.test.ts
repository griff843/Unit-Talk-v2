import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import test from 'node:test';
import type { AuthContext } from './auth.js';
import { createInMemoryRepositoryBundle } from './persistence.js';
import { routeLabel } from './routes/route-label.js';
import { createApiRuntimeDependencies, createApiServer, type ApiRuntimeDependencies } from './server.js';

async function withServer(
  overrides: Partial<ApiRuntimeDependencies>,
  run: (port: number, runtime: ApiRuntimeDependencies) => Promise<void>,
) {
  const runtime = {
    ...createApiRuntimeDependencies({ repositories: createInMemoryRepositoryBundle() }),
    ...overrides,
  };
  const server = createApiServer({ runtime });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run((server.address() as AddressInfo).port, runtime);
  } finally {
    server.close();
  }
}

/** fetch() normalizes the URL, so these requests are written to the socket as they are. */
async function rawGet(port: number, target: string): Promise<string> {
  const socket = net.connect(port, '127.0.0.1');
  socket.end(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
  let text = '';
  for await (const chunk of socket) text += String(chunk);
  return text;
}

const KEYS = new Map<string, AuthContext>([
  ['operator-key', { role: 'operator', identity: 'operator:test' }],
  ['bot-key', { role: 'submitter', identity: 'submitter:discord-bot:test' }],
  ['submitter-key', { role: 'submitter', identity: 'submitter:test' }],
]);
const KEYED = { authConfig: { enabled: true, keys: KEYS } };

async function statusOf(port: number, path: string, key?: string): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: key ? { authorization: `Bearer ${key}` } : {},
  });
  await response.arrayBuffer();
  return response.status;
}

test('an invalid request URL gets a 400 and the next request is served', async () => {
  await withServer({}, async (port) => {
    for (const target of ['//', 'http://[', '//:x']) {
      assert.match(await rawGet(port, target), /^HTTP\/1\.1 400 /, target);
    }
    assert.equal(await statusOf(port, '/api/health/config'), 200);
  });
});

test('a failure inside the error handling still gets a response', async () => {
  const errorTracker = {
    captureException: () => Promise.reject(new Error('tracker down')),
  } as unknown as ApiRuntimeDependencies['errorTracker'];
  const metrics = createApiRuntimeDependencies({
    repositories: createInMemoryRepositoryBundle(),
  }).metricsCollector;
  metrics.snapshot = () => {
    throw new Error('broken');
  };
  await withServer({ errorTracker, metricsCollector: metrics }, async (port) => {
    assert.equal(await statusOf(port, '/metrics'), 500);
    assert.equal(await statusOf(port, '/api/health/config'), 200);
  });
});

test('staff reads need an operator key; alerts also answer the Discord bot', async () => {
  const operatorOnly = [
    '/metrics',
    '/api/picks/p1/routing-preview',
    '/api/picks/p1/promotion-preview',
    '/api/shadow-models/summary',
    '/api/shadow-models/comparison',
    '/api/model-health/alerts',
    '/api/operator/promotion-scores',
    '/api/model-performance',
    '/api/qa/pick-status/p1',
  ];
  const botToo = ['/api/alerts/recent', '/api/alerts/status', '/api/alerts/signal-quality'];
  await withServer(KEYED, async (port) => {
    for (const path of [...operatorOnly, ...botToo]) {
      assert.equal(await statusOf(port, path), 401, `${path} without a key`);
      assert.equal(await statusOf(port, path, 'wrong-key'), 401, `${path} with a wrong key`);
      assert.equal(await statusOf(port, path, 'submitter-key'), 403, `${path} as submitter`);
      assert.ok(![401, 403].includes(await statusOf(port, path, 'operator-key')), `${path} as operator`);
      const bot = await statusOf(port, path, 'bot-key');
      if (botToo.includes(path)) assert.equal(bot, 200, `${path} as the bot`);
      else assert.equal(bot, 403, `${path} as the bot`);
    }
    assert.notEqual(await statusOf(port, '/health'), 401);
    assert.equal(await statusOf(port, '/api/reference-data/leagues?sport=NBA'), 200);
  });
});

test('request metrics use one label per route, whatever the URL', async () => {
  await withServer({}, async (port, runtime) => {
    for (let i = 0; i < 5; i += 1) {
      await statusOf(port, `/nothing-${i}`);
      await statusOf(port, `/api/picks/${i}/routing-preview`);
    }
    const paths = runtime.metricsCollector
      .snapshot()
      .counters['api_requests_total']?.map((entry) => [entry.labels['path'], entry.value]);
    assert.deepEqual(paths, [['other', 5], ['/api/picks/:id/routing-preview', 5]]);
  });
});

test('every route in server.ts has its own metrics label', () => {
  const source = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
  const fixed = [...source.matchAll(/url\.pathname === '([^']+)'/g)].map((match) => match[1] ?? '');
  const withId = [...source.matchAll(/\/\^(\S+)\$\/\.exec\(url\.pathname\)/g)].map((match) =>
    (match[1] ?? '').replaceAll('\\/', '/').replaceAll('([^/]+)', 'x'));
  assert.ok(fixed.length > 30 && withId.length > 10);
  for (const path of fixed) assert.equal(routeLabel(path), path);
  for (const path of withId) assert.equal(routeLabel(path), path.replace('/x', '/:id'));
});
