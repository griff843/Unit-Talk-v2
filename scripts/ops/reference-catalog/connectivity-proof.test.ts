import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/** The real script, fed on stdin as in the handover command, with SGO replaced by loopback. */
const SCRIPT = fileURLToPath(new URL('./connectivity-proof.mjs', import.meta.url));
const KEY = 'fakeKEY1234567890';
const camel = (max: unknown, used: unknown) => ({
  maxRequestsPerInterval: 'unlimited', currentIntervalRequests: 'n/a', maxEntitiesPerInterval: max, currentIntervalEntities: used,
});
const hyphen = (max: unknown, used: unknown) => ({
  'max-requests': 'unlimited', 'current-requests': 'n/a', 'max-entities': max, 'current-entities': used,
});

async function run(options: { usage?: unknown; status?: number; headers?: Record<string, string>; env?: string; runs?: number }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sgo-proof-'));
  const requests: string[] = [];
  const server = http.createServer((request, response) => {
    requests.push(`${request.url} ${request.headers['x-api-key'] === KEY}`);
    const usage = request.url === '/v2/account/usage';
    response.writeHead(usage ? (options.status ?? 200) : 200, usage ? options.headers : {});
    response.end(JSON.stringify(usage ? options.usage : { data: [{ leagueID: 'NBA', enabled: true }, { leagueID: 'EPL', enabled: false }] }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  fs.mkdirSync(path.join(home, 'code/Unit-Talk-v2'), { recursive: true });
  fs.writeFileSync(path.join(home, 'code/Unit-Talk-v2/local.env'), options.env ?? `OTHER=otherSECRET\nSGO_API_KEY_FALLBACK=fallbackSECRET\nSGO_API_KEY=${KEY}\n`);
  const preload = path.join(home, 'loopback.mjs');
  fs.writeFileSync(preload, `const real = fetch; globalThis.fetch = (url, init) => real(String(url).replace('https://api.sportsgameodds.com', 'http://127.0.0.1:${(server.address() as AddressInfo).port}'), init);`);
  let output = '';
  for (let i = 0; i < (options.runs ?? 1); i += 1) {
    output = await new Promise<string>((done) => {
      const child = spawn(process.execPath, ['--import', preload, '--input-type=module', '-'], { env: { HOME: home, PATH: process.env.PATH ?? '' } });
      let text = '';
      child.stdout.on('data', (chunk) => (text += chunk));
      child.stderr.on('data', (chunk) => (text += chunk));
      child.on('close', () => done(text));
      child.stdin.end(fs.readFileSync(SCRIPT));
    });
  }
  server.close();
  const file = path.join(home, 'sgo-connectivity-receipt.json');
  const all = output + (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  assert.doesNotMatch(all, /fakeKEY|SECRET|person@/, 'nothing private is printed or saved');
  return { requests, output };
}
const usageOf = (rateLimits: unknown, extra = {}) => ({ data: { keyID: 'keySECRET', email: 'person@example.test', isActive: true, rateLimits, ...extra } });

test('both documented quota spellings are read, and each endpoint is called once', async () => {
  for (const limits of [
    { 'per-month': camel(2500, 3) }, { 'per-month': hyphen(2500, 3) }, { perMonth: camel(2500, 3) }, { perMonth: hyphen(2500, 3) },
  ]) {
    const { requests, output } = await run({ usage: usageOf(limits) });
    const receipt = JSON.parse(output);
    assert.equal(receipt.result, 'ok');
    assert.equal(receipt.usage.limits['per-month'].objectsLeft, 2497);
    assert.deepEqual([receipt.leagues.count, receipt.leagues.enabledIds, receipt.leagues.disabledIds], [2, ['NBA'], ['EPL']]);
    assert.deepEqual(requests, ['/v2/account/usage true', '/v2/leagues true']);
  }
});

test('refused, redirected, inactive, low or unreadable usage stops before leagues', async () => {
  const good = { 'per-month': camel(2500, 3) };
  for (const options of [
    { status: 401, usage: { error: KEY } },
    { status: 302, usage: {}, headers: { location: '/v2/leagues' } },
    { usage: usageOf(good, { isActive: false }) },
    { usage: usageOf({ 'per-month': hyphen(2500, 2400) }) },
    { usage: usageOf({}) },
  ]) {
    const { requests, output } = await run(options);
    assert.match(output, /blocked:/);
    assert.deepEqual(requests, ['/v2/account/usage true']);
  }
});

test('a second run and an unusable key make no request', async () => {
  const usage = usageOf({ 'per-month': camel(2500, 3) });
  const twice = await run({ usage, runs: 2 });
  assert.match(twice.output, /already ran/);
  assert.equal(twice.requests.length, 2);
  for (const env of ['SGO_API_KEY=\n', `SGO_API_KEY="${KEY}"\n`, 'SGO_API_KEY_FALLBACK=fallbackSECRET\n']) {
    assert.deepEqual((await run({ usage, env })).requests, []);
  }
});
