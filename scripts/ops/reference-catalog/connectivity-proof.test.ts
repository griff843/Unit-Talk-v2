import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/** The real script on stdin, as in the handover command. SGO is loopback; GitHub is a bare repository. */
const SCRIPT = fileURLToPath(new URL('./connectivity-proof.mjs', import.meta.url));
const WORKFLOW = fileURLToPath(new URL('./sgo-trial-connectivity.workflow.yml', import.meta.url));
const KEY = 'fakeKEY1234567890';
const camel = (max: unknown, used: unknown) => ({
  maxRequestsPerInterval: 'unlimited', currentIntervalRequests: 'n/a', maxEntitiesPerInterval: max, currentIntervalEntities: used,
});
const hyphen = (max: unknown, used: unknown) => ({
  'max-requests': 'unlimited', 'current-requests': 'n/a', 'max-entities': max, 'current-entities': used,
});
const usageOf = (rateLimits: unknown, extra = {}) => ({ data: { keyID: 'keySECRET', email: 'person@example.test', isActive: true, rateLimits, ...extra } });
const GOOD = usageOf({ 'per-month': camel(2500, 3) });
const LOCAL_ENV = `OTHER=otherSECRET\nSGO_API_KEY_FALLBACK=fallbackSECRET\nSGO_API_KEY=${KEY}\n`;
const LEAGUES = { data: [{ leagueID: 'NBA', enabled: true }, { leagueID: 'EPL', enabled: false }] };

interface World {
  remote: string;
  requests: string[];
  usage: unknown;
  status: number;
  headers: Record<string, string>;
  hang: boolean;
  origin: string;
  git: (...args: string[]) => string;
  close: () => void;
}

async function world(options: Partial<Pick<World, 'usage' | 'status' | 'headers' | 'hang'>> = {}): Promise<World> {
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'sgo-remote-'));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  const w: World = {
    remote, requests: [], usage: GOOD, status: 200, headers: {}, hang: false, origin: '', close: () => server.close(),
    git: (...args) => execFileSync('git', ['-C', remote, ...args], { encoding: 'utf8' }).trim(),
    ...options,
  };
  const server = http.createServer((request, response) => {
    w.requests.push(`${request.url} ${request.headers['x-api-key'] === KEY}`);
    if (w.hang) return;
    const usage = request.url === '/v2/account/usage';
    response.writeHead(usage ? w.status : 200, usage ? w.headers : {});
    response.end(JSON.stringify(usage ? w.usage : LEAGUES));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  w.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return w;
}

/** A new computer or runner each time, sharing only the remote. */
function run(w: World, route: 'local' | 'hosted', options: { env?: Record<string, string>; file?: string; home?: string; killAfterRequest?: boolean } = {}) {
  const home = options.home ?? fs.mkdtempSync(path.join(os.tmpdir(), 'sgo-proof-'));
  const checkout = path.join(home, 'code/Unit-Talk-v2');
  if (!fs.existsSync(checkout)) {
    fs.mkdirSync(checkout, { recursive: true });
    execFileSync('git', ['init', '-q', checkout]);
    execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', w.remote]);
  }
  if (route === 'local') fs.writeFileSync(path.join(checkout, 'local.env'), options.file ?? LOCAL_ENV);
  const preload = path.join(home, 'loopback.mjs');
  fs.writeFileSync(preload, `const real = fetch; globalThis.fetch = (url, init) => real(String(url).replace('https://api.sportsgameodds.com', '${w.origin}'), init);`);
  return new Promise<{ output: string; home: string }>((done) => {
    const child = spawn(process.execPath, ['--import', preload, '--input-type=module', '-'], {
      cwd: checkout,
      env: { HOME: home, PATH: process.env.PATH ?? '', ...(route === 'hosted' ? { SGO_PROOF_ROUTE: 'hosted', SGO_TRIAL_API_KEY: KEY } : {}), ...options.env },
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const watch = setInterval(() => { if (options.killAfterRequest && w.requests.length > 0) child.kill('SIGKILL'); }, 20);
    child.on('close', () => {
      clearInterval(watch);
      const file = path.join(home, 'sgo-connectivity-receipt.json');
      const refs = w.git('for-each-ref', '--format=%(refname) %(contents)');
      assert.doesNotMatch(`${output}${refs}${fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''}`, /fakeKEY|SECRET|person@/, 'nothing private is printed, saved or pushed');
      if (route === 'hosted') assert.doesNotMatch(output, /2500|2497|objectsLeft|limits/, 'a public log shows no account limit');
      assert.doesNotMatch(refs, /2500|2497|objectsLeft/);
      done({ output, home });
    });
    child.stdin.end(fs.readFileSync(SCRIPT));
  });
}
const BOTH = ['/v2/account/usage true', '/v2/leagues true'];

test('both documented quota spellings are read, and each endpoint is called once', async () => {
  for (const limits of [
    { 'per-month': camel(2500, 3) }, { 'per-month': hyphen(2500, 3) }, { perMonth: camel(2500, 3) }, { perMonth: hyphen(2500, 3) },
  ]) {
    const w = await world({ usage: usageOf(limits) });
    const receipt = JSON.parse((await run(w, 'local')).output);
    w.close();
    assert.equal(receipt.result, 'ok');
    assert.equal(receipt.usage.limits['per-month'].objectsLeft, 2497);
    assert.deepEqual([receipt.leagues.count, receipt.leagues.enabledIds, receipt.leagues.disabledIds], [2, ['NBA'], ['EPL']]);
    assert.deepEqual(w.requests, BOTH);
  }
});

test('the hosted route needs no computer, and saves an outcome without limits', async () => {
  const w = await world();
  const outcome = JSON.parse((await run(w, 'hosted')).output);
  w.close();
  assert.deepEqual({ ...outcome, startedAt: '' }, {
    route: 'hosted', startedAt: '', result: 'ok', usageStatus: 200, leaguesStatus: 200, leaguesListed: 2, ourLeaguesListed: ['NBA'], roomForNbaRosterRead: true,
  });
  assert.deepEqual(w.requests, BOTH);
  assert.deepEqual(JSON.parse(w.git('log', '-1', '--format=%B', 'refs/sgo-proof/outcome-1')), outcome);
});

test('one attempt is shared by both routes, also when they start together or one is killed', async () => {
  for (const [first, second] of [['local', 'hosted'], ['hosted', 'local'], ['hosted', 'hosted']] as const) {
    const w = await world();
    await run(w, first);
    assert.match((await run(w, second)).output, /already claimed by an earlier run/);
    assert.equal(w.requests.length, 2);
    w.close();
  }
  const together = await world();
  const results = await Promise.all([run(together, 'local'), run(together, 'hosted'), run(together, 'hosted')]);
  assert.equal(results.filter((entry) => /"result": "ok"/.test(entry.output)).length, 1);
  assert.equal(together.requests.length, 2);
  together.close();

  const killed = await world({ hang: true });
  await run(killed, 'hosted', { killAfterRequest: true });
  killed.hang = false;
  assert.match((await run(killed, 'local')).output, /already claimed/);
  assert.deepEqual(killed.requests, ['/v2/account/usage true']);
  killed.close();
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
    const w = await world(options);
    assert.match((await run(w, 'hosted')).output, /blocked: /);
    w.close();
    assert.deepEqual(w.requests, ['/v2/account/usage true']);
  }
});

test('missing or mixed configuration and an unreachable GitHub make no request and no claim', async () => {
  const w = await world();
  const cases: Array<['local' | 'hosted', Parameters<typeof run>[2], RegExp]> = [
    ['local', { file: 'SGO_API_KEY=\n' }, /SGO_API_KEY is missing/],
    ['local', { file: `SGO_API_KEY="${KEY}"\n` }, /unexpected characters/],
    ['local', { file: 'SGO_API_KEY_FALLBACK=fallbackSECRET\n' }, /SGO_API_KEY is missing/],
    ['hosted', { env: { SGO_TRIAL_API_KEY: '' } }, /not set in the sgo-trial environment/],
    ['hosted', { env: { SGO_TRIAL_API_KEY: '', SGO_API_KEY: 'productionSECRET' } }, /SGO_API_KEY must not be set/],
    ['hosted', { env: { SUPABASE_URL: 'http://dbSECRET' } }, /SUPABASE_URL must not be set/],
    ['hosted', { env: { DISCORD_BOT_TOKEN: 'botSECRET' } }, /DISCORD_BOT_TOKEN must not be set/],
  ];
  for (const [route, options, expected] of cases) assert.match((await run(w, route, options)).output, expected);
  assert.equal(w.git('for-each-ref'), '');
  const gone = await world();
  const first = fs.mkdtempSync(path.join(os.tmpdir(), 'sgo-proof-'));
  fs.renameSync(gone.remote, `${gone.remote}-away`);
  gone.git = () => '';
  assert.match((await run(gone, 'hosted', { home: first })).output, /GitHub could not be reached/);
  assert.deepEqual([...w.requests, ...gone.requests], []);
  w.close();
  gone.close();
});

test('the proposed workflow is manual, main only, environment only, and runs only this script', () => {
  const text = fs.readFileSync(WORKFLOW, 'utf8').replace(/^\s*#.*$/gm, '');
  assert.match(text, /^on:\n {2}workflow_dispatch:/m);
  assert.doesNotMatch(text, /schedule:|push:|pull_request|workflow_run|upload-artifact/);
  assert.match(text, /github\.ref == 'refs\/heads\/main'/);
  assert.match(text, /environment: sgo-trial/);
  assert.match(text, /cancel-in-progress: false/);
  assert.deepEqual(text.match(/secrets\.\w+/g), ['secrets.SGO_TRIAL_API_KEY']);
  // The confirmation text is compared, never placed in a shell command.
  assert.deepEqual(text.match(/run: .*/g), ['run: node scripts/ops/reference-catalog/connectivity-proof.mjs']);
  assert.equal((text.match(/inputs\.confirm/g) ?? []).length, 1);
});
