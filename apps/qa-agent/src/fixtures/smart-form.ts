import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PERSONA_DIR_ENV } from '../core/auth-state.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const API_DIR = join(REPO_ROOT, 'apps', 'api');
const SMART_FORM_DIR = join(REPO_ROOT, 'apps', 'smart-form');
const API_PORT = 4000;
const SMART_FORM_PORT = 4100;
const READY_TIMEOUT_MS = 90_000;

// `.invalid` is reserved and can never belong to a person.
const QA_EMAIL = 'qa-operator@fixture.invalid';
const QA_CAPPER_ID = 'qa-operator';

const CREDENTIAL_NAME = /KEY|TOKEN|SECRET|PASSWORD|SUPABASE|DATABASE|WEBHOOK|CLIENT_ID|ALLOWED_CAPPER|LOKI/i;

/**
 * The environment the fixture's own API and Smart Form run in. Every
 * credential-like name is blanked, both those already set and those an env file
 * would add. Next.js keeps an explicit empty value, so that contains Smart Form.
 * The API's loader treats an empty value as missing and reads its env files
 * instead, so the API also needs `apiLaunch`.
 */
export function containedEnv(
  base: NodeJS.ProcessEnv,
  envFileNames: readonly string[],
  overrides: Record<string, string>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of [...Object.keys(base), ...envFileNames]) {
    if (CREDENTIAL_NAME.test(name)) env[name] = '';
  }
  return { ...env, ...overrides };
}

/**
 * How the fixture starts the API. `loadEnvironment()` reads env files from the
 * working directory, so the API runs from an empty one and can't find any.
 */
export function apiLaunch(emptyDir: string): { args: string[]; cwd: string } {
  return {
    args: [
      createRequire(join(API_DIR, 'package.json')).resolve('tsx/cli'),
      '--tsconfig', join(API_DIR, 'tsconfig.json'),
      join(API_DIR, 'src', 'index.ts'),
    ],
    cwd: emptyDir,
  };
}

/** Refuses to test against an API that didn't say its data is in memory. */
export function assertInMemory(health: unknown): void {
  const mode = (health as { persistenceMode?: unknown } | null)?.persistenceMode;
  if (mode !== 'in_memory') {
    throw new Error(`The QA API must keep its data in memory, but it reported "${String(mode)}".`);
  }
}

function envFileNames(): string[] {
  const names = new Set<string>();
  for (const dir of [REPO_ROOT, API_DIR, SMART_FORM_DIR]) {
    for (const file of ['.env.example', '.env', 'local.env', '.env.local', '.env.development', '.env.development.local']) {
      const path = join(dir, file);
      if (!existsSync(path)) continue;
      for (const line of readFileSync(path, 'utf-8').split(/\r?\n/)) {
        const name = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
        if (name) names.add(name);
      }
    }
  }
  return [...names];
}

export function portInUse(port: number): Promise<boolean> {
  const tryHost = (host: string) => new Promise<boolean>((done) => {
    const socket = connect({ port, host });
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('error', () => done(false));
  });
  return Promise.all([tryHost('127.0.0.1'), tryHost('::1')]).then((results) => results.some(Boolean));
}

interface Service {
  name: string;
  child: ChildProcess;
  logPath: string;
  readyUrl: string;
}

function startService(
  name: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  logPath: string,
  readyUrl: string,
): Service {
  const log = openSync(logPath, 'a');
  try {
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      stdio: ['ignore', log, log],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    child.on('error', () => undefined);
    return { name, child, logPath, readyUrl };
  } finally {
    closeSync(log);
  }
}

function hasExited(child: ChildProcess): boolean {
  return child.pid === undefined || child.exitCode !== null || child.signalCode !== null;
}

/** Stops the whole process tree: `next dev` serves from a child of its own. */
function stopService({ child }: Service, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    if (!hasExited(child)) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try { process.kill(-child.pid, signal); } catch { /* already gone */ }
}

async function waitUntilReady(service: Service): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (hasExited(service.child)) break;
    const ok = await fetch(service.readyUrl, { signal: AbortSignal.timeout(60_000) })
      .then((response) => response.ok, () => false);
    if (ok) return;
    await new Promise((done) => setTimeout(done, 500));
  }
  const tail = readFileSync(service.logPath, 'utf-8').trim().split('\n').slice(-15).join('\n');
  throw new Error(`${service.name} did not become ready at ${service.readyUrl}.\n${tail}`);
}

export interface SmartFormFixture {
  stop(): Promise<void>;
}

/**
 * Starts Smart Form and an in-memory API with a synthetic signed-in operator.
 * The normal sign-in path is used: no auth bypass, and never a saved cookie.
 */
export async function startSmartFormFixture(): Promise<SmartFormFixture> {
  for (const port of [API_PORT, SMART_FORM_PORT]) {
    if (await portInUse(port)) {
      throw new Error(`Port ${port} is already in use. Stop that service first, so QA can't test the wrong app.`);
    }
  }

  const workDir = await mkdtemp(join(tmpdir(), 'unit-talk-qa-'));
  const services: Service[] = [];
  const previousPersonaDir = process.env[PERSONA_DIR_ENV];
  // `next dev` rewrites this tracked file. Put it back so a QA run leaves no diff.
  const nextEnvPath = join(SMART_FORM_DIR, 'next-env.d.ts');
  const nextEnv = existsSync(nextEnvPath) ? readFileSync(nextEnvPath) : null;

  const killAll = () => { for (const service of services) stopService(service, 'SIGKILL'); };
  const onSignal = () => { killAll(); process.exit(130); };
  process.once('exit', killAll);
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const stop = async (): Promise<void> => {
    for (const service of services) stopService(service, 'SIGTERM');
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && services.some((service) => !hasExited(service.child))) {
      await new Promise((done) => setTimeout(done, 100));
    }
    killAll();
    process.off('exit', killAll);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (previousPersonaDir === undefined) delete process.env[PERSONA_DIR_ENV];
    else process.env[PERSONA_DIR_ENV] = previousPersonaDir;
    if (nextEnv) await writeFile(nextEnvPath, nextEnv);
    await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };

  try {
    const secret = randomBytes(32).toString('hex');
    const names = envFileNames();

    const { stdout } = await promisify(execFile)(
      process.execPath,
      [join(SMART_FORM_DIR, 'scripts', 'create-qa-session.mjs')],
      {
        cwd: SMART_FORM_DIR,
        env: containedEnv(process.env, names, { AUTH_SECRET: secret, QA_SESSION_EMAIL: QA_EMAIL }),
      },
    );
    await writeFile(join(workDir, 'unit-talk-operator.json'), stdout, { encoding: 'utf-8', mode: 0o600 });

    const api = apiLaunch(await mkdtemp(join(workDir, 'api-')));
    services.push(startService(
      'The in-memory API',
      api.args,
      api.cwd,
      containedEnv(process.env, names, {
        PORT: String(API_PORT),
        NODE_ENV: 'test',
        UNIT_TALK_APP_ENV: 'local',
        UNIT_TALK_API_RUNTIME_MODE: 'fail_open',
        UNIT_TALK_API_RATE_LIMIT_STORE: 'memory',
        UNIT_TALK_LEGACY_WORKSPACE: 'unused-by-qa-fixture',
        LINEAR_TEAM_KEY: 'UTV2',
        LINEAR_TEAM_NAME: 'unit-talk-v2',
        NOTION_WORKSPACE_NAME: 'unit-talk-v2',
        SLACK_WORKSPACE_NAME: 'unit-talk-v2',
        SYNDICATE_MACHINE_ENABLED: 'false',
        SYSTEM_PICK_SCANNER_ENABLED: 'false',
      }),
      join(workDir, 'api.log'),
      `http://localhost:${API_PORT}/api/health/runtime`,
    ));
    services.push(startService(
      'Smart Form',
      [
        createRequire(join(SMART_FORM_DIR, 'package.json')).resolve('next/dist/bin/next'),
        'dev', '-p', String(SMART_FORM_PORT),
      ],
      SMART_FORM_DIR,
      containedEnv(process.env, names, {
        NODE_ENV: 'development',
        AUTH_SECRET: secret,
        AUTH_TRUST_HOST: 'true',
        ALLOWED_CAPPER_EMAILS: `${QA_EMAIL}=${QA_CAPPER_ID}`,
        NEXT_PUBLIC_SMART_FORM_QA_AUTH_BYPASS: '0',
        SMART_FORM_QA_AUTH_BYPASS: '0',
        NEXT_PUBLIC_API_BASE_URL: `http://localhost:${API_PORT}`,
        NEXT_TELEMETRY_DISABLED: '1',
      }),
      join(workDir, 'smart-form.log'),
      `http://localhost:${SMART_FORM_PORT}/submit`,
    ));

    await Promise.all(services.map(waitUntilReady));
    assertInMemory(await (await fetch(`http://localhost:${API_PORT}/health`)).json());
    process.env[PERSONA_DIR_ENV] = workDir;
    return { stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
