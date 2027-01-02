/**
 * UTV2-1795 — the shared Next.js production deployment is wired, fails closed,
 * and never leaks a server-only credential.
 *
 * These assertions read the actual deployment artifacts. Each one names a
 * condition that would ship a real defect if it stopped holding:
 *
 *   - an image the deploy never builds (a promote that pulls nothing),
 *   - a hostname baked into the repository instead of a secret,
 *   - a Google/Auth.js credential handed to a container that does not need it
 *     (the public website, or the public TLS edge),
 *   - a deploy that proceeds with an empty capper allow-list, which admits
 *     nobody while every health check still passes,
 *   - the QA authentication bypass reaching production.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { parse as parseYaml } from 'yaml';
import { createTempWorkspace } from '../ops/temp-workspace.js';

const ROOT = process.cwd();
const DEPLOY_WORKFLOW_PATH = resolve(ROOT, '.github/workflows/deploy.yml');
const COMPOSE_PATH = resolve(ROOT, 'deploy/production/docker-compose.yml');
const CADDYFILE_PATH = resolve(ROOT, 'deploy/production/Caddyfile');
const DOCKERFILE_PATH = resolve(ROOT, 'deploy/production/Dockerfile.nextjs');

const workflowSource = readFileSync(DEPLOY_WORKFLOW_PATH, 'utf8');
/** Parsed YAML is untyped by nature; read it through narrowing helpers rather than `any`. */
const asRecord = (value: unknown): Record<string, unknown> => {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), 'expected an object');
  return value as Record<string, unknown>;
};
const field = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((node, key) => (node == null ? undefined : asRecord(node)[key]), value);

const workflow = asRecord(parseYaml(workflowSource));
const compose = asRecord(parseYaml(readFileSync(COMPOSE_PATH, 'utf8')));
const caddyfile = readFileSync(CADDYFILE_PATH, 'utf8');
const dockerfile = readFileSync(DOCKERFILE_PATH, 'utf8');

/**
 * Always-on, publicly-routed Next.js surfaces. Every assertion keyed on this
 * list is about a service the edge serves to the internet on every deploy.
 */
const NEXTJS_SERVICES = ['web', 'smart-form'] as const;

/**
 * UTV2-1918. Profiled, default-off, internal-only surfaces. Deliberately a
 * SEPARATE list rather than an extra entry in the one above: several of those
 * assertions are false for this service on purpose — it publishes a host port
 * (loopback only) and it has no Caddy route at all — and folding it in would
 * have forced those assertions to be weakened for the services they exist to
 * protect. A property that differs gets its own assertion, never a looser
 * shared one.
 */
const OPTIONAL_NEXTJS_SERVICES = ['command-center'] as const;
const ALL_NEXTJS_SERVICES = [...NEXTJS_SERVICES, ...OPTIONAL_NEXTJS_SERVICES] as const;

/** The repository variable that is the single enable switch for the profiled surfaces. */
const CC_ENABLE_GUARD = 'if [ "${CC_ENABLED:-}" = \'true\' ]';

/** Server-only values that must never reach a browser bundle or an extra container. */
const SERVER_ONLY_SECRETS = [
  'GOOGLE_CLIENT_SECRET',
  'NEXTAUTH_SECRET',
  'ALLOWED_CAPPER_EMAILS',
] as const;

function job(jobId: string): Record<string, unknown> {
  const found = field(workflow, 'jobs', jobId);
  assert.ok(found, `job ${jobId} must exist`);
  return asRecord(found);
}

function service(name: string): Record<string, unknown> {
  const found = field(compose, 'services', name);
  assert.ok(found, `compose must define ${name}`);
  return asRecord(found);
}

function step(jobId: string, name: string): Record<string, unknown> {
  const steps = job(jobId)['steps'];
  assert.ok(Array.isArray(steps), `job ${jobId} must have steps`);
  const found = steps.find((entry) => asRecord(entry)['name'] === name);
  assert.ok(found, `step "${name}" must exist in job ${jobId}`);
  return asRecord(found);
}

test('every Next.js app is built and pushed by the deploy workflow', () => {
  const buildJob = job('build-nextjs');
  const included = field(buildJob, 'strategy', 'matrix', 'include') as Record<string, string>[];
  assert.ok(Array.isArray(included), 'build-nextjs must build from a matrix include list');
  assert.deepEqual(
    included.map((entry) => entry.service).sort(),
    [...ALL_NEXTJS_SERVICES].sort(),
    'build-nextjs must cover exactly the Next.js services this repository deploys',
  );

  // UTV2-1918: the profiled surface is built UNCONDITIONALLY alongside the other
  // two. Building an image starts nothing — the compose profile decides that —
  // whereas a conditional build would leave the first deploy after enabling the
  // surface with no image to pull, and the registry preflight would refuse it.
  for (const entry of included) {
    assert.ok(
      (ALL_NEXTJS_SERVICES as readonly string[]).includes(entry.service),
      `${entry.service} is built but is not a declared Next.js service`,
    );
    assert.equal(entry.app_dir, `apps/${entry.service}`, 'app_dir must name its own app directory');
    assert.match(entry.app_package, /^@unit-talk\//, 'app_package must be a workspace package');
    assert.match(entry.app_port, /^\d+$/, 'app_port must be a port number');
  }

  // Ports must be distinct, or the two containers collide behind one Caddy route.
  const ports = included.map((entry) => entry.app_port);
  assert.equal(new Set(ports).size, ports.length, 'each Next.js app must listen on its own port');

  const build = step('build-nextjs', 'Build and push image');
  assert.equal(
    field(build, 'with', 'file'),
    'deploy/production/Dockerfile.nextjs',
    'the Next.js build must use the shared deployment Dockerfile',
  );
  assert.equal(field(build, 'with', 'push'), true, 'the Next.js images must be pushed to the registry');

  // A promote that pulls an image nothing built fails on the server, not in CI.
  // `needs` is a string or a list, and promote depends on build-nextjs through
  // canary, so walk the graph rather than checking one hop.
  const dependsOn = (jobId: string): string[] => {
    const raw = field(workflow, 'jobs', jobId, 'needs');
    return raw === undefined ? [] : Array.isArray(raw) ? raw : [String(raw)];
  };
  const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
    if (seen.has(from)) return false;
    seen.add(from);
    return dependsOn(from).some((dep) => dep === target || reaches(dep, target, seen));
  };
  for (const jobId of ['canary', 'promote']) {
    assert.ok(reaches(jobId, 'build-nextjs'), `${jobId} must wait for build-nextjs`);
  }
});

test('deployment fails closed when required Next.js configuration is absent', () => {
  const required = [
    'CADDY_DOMAIN',
    'UNIT_TALK_WEB_DOMAIN',
    'UNIT_TALK_SMART_FORM_DOMAIN',
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'NEXTAUTH_SECRET',
    'ALLOWED_CAPPER_EMAILS',
  ];

  const inventory = step('verify', 'Validate production secret inventory');
  const inventoryScript = String(inventory['run']);
  for (const name of required) {
    assert.ok(
      inventoryScript.includes(`missing+=(${name})`),
      `the secret inventory must refuse a deploy that is missing ${name}`,
    );
    assert.ok(
      String(field(inventory, 'env', `SECRET_${name}`) ?? '').includes(`secrets.${name}`),
      `the secret inventory must read ${name} from repository secrets`,
    );
  }

  // The inventory runs before the whole build; re-check at the point of use.
  for (const jobId of ['canary', 'promote']) {
    const write = step(jobId, 'Write Next.js service env files to server');
    const script = String(write['run']);
    assert.match(
      script,
      /Refusing to write a partial Next\.js configuration/,
      `${jobId} must refuse to write a partial Next.js env file`,
    );
    assert.ok(
      script.includes('ALLOWED_CAPPER_EMAILS'),
      `${jobId} must treat an empty capper allow-list as a deploy failure`,
    );
  }
});

test('the QA authentication bypass never reaches production', () => {
  for (const jobId of ['canary', 'promote']) {
    const script = String(step(jobId, 'Write Next.js service env files to server')['run']);
    assert.doesNotMatch(
      script.replace(/^\s*#.*$/gm, '').replace(/SMART_FORM_QA_AUTH_BYPASS='?\)?/g, (m) => m),
      /^[^#\n]*(NEXT_PUBLIC_)?SMART_FORM_QA_AUTH_BYPASS=\$/m,
      `${jobId} must never write a QA bypass value into a production env file`,
    );
    assert.match(
      script,
      /A QA auth bypass variable reached the production Smart Form env file/,
      `${jobId} must assert the bypass is absent rather than assume it`,
    );
  }
});

test('server-only credentials reach only the container that needs them', () => {
  const smartForm = service('smart-form');
  const web = service('web');
  const caddy = service('caddy');

  assert.deepEqual(smartForm['env_file'], ['.env.smart-form'], 'smart-form reads its own env file');
  assert.deepEqual(web['env_file'], ['.env.web'], 'the public website reads its own env file');
  assert.deepEqual(caddy['env_file'], ['.env.edge'], 'the public edge reads hostnames only');

  // .env.production carries the Supabase service-role key, the Discord bot token
  // and the SGO keys. Nothing browser-facing may read it.
  for (const [name, svc] of Object.entries({ web, 'smart-form': smartForm, caddy })) {
    assert.ok(
      !((svc['env_file'] as string[] | undefined) ?? []).includes('.env.production'),
      `${name} must not read .env.production`,
    );
  }

  for (const jobId of ['canary', 'promote']) {
    const script = String(step(jobId, 'Write Next.js service env files to server')['run']);
    const webBlock = script.slice(script.indexOf('.env.web') - 600, script.indexOf('.env.web'));
    for (const secret of SERVER_ONLY_SECRETS) {
      assert.ok(
        !webBlock.includes(`${secret}=$`),
        `${jobId} must not write ${secret} into the public website env file`,
      );
    }
    // Anything inlined into a browser bundle must be non-secret by construction.
    const publicNames = [...script.matchAll(/"(NEXT_PUBLIC_[A-Z0-9_]+)=/g)].map((m) => m[1]);
    for (const name of publicNames) {
      assert.ok(
        !SERVER_ONLY_SECRETS.some((secret) => name.includes(secret)),
        `${name} would inline a server-only value into a browser bundle`,
      );
    }
  }

  // The image itself must carry no credential: build args land in image history.
  const build = step('build-nextjs', 'Build and push image');
  const buildArgs = String(field(build, 'with', 'build-args') ?? '');
  for (const secret of SERVER_ONLY_SECRETS) {
    assert.ok(!buildArgs.includes(secret), `${secret} must not be a build arg`);
  }
  assert.doesNotMatch(dockerfile, /secrets\./, 'the Dockerfile must not reference repository secrets');
});

test('Caddy routes every approved hostname from configuration, not from source', () => {
  const expected: Record<string, string> = {
    '{$CADDY_DOMAIN}': 'api:4000',
    '{$UNIT_TALK_WEB_DOMAIN}': 'web:4200',
    '{$UNIT_TALK_SMART_FORM_DOMAIN}': 'smart-form:4400',
  };
  for (const [site, upstream] of Object.entries(expected)) {
    const block = caddyfile.slice(caddyfile.indexOf(`${site} {`));
    assert.ok(caddyfile.includes(`${site} {`), `Caddyfile must serve ${site}`);
    assert.ok(
      block.slice(0, block.indexOf('\n}')).includes(`reverse_proxy ${upstream}`),
      `${site} must proxy to ${upstream}`,
    );
  }

  // A hostname committed to the repository is one that cannot be changed without
  // a code change, and one that leaks the production domain into every fork.
  const uncommented = caddyfile
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  assert.doesNotMatch(uncommented, /\b[a-z0-9-]+\.(com|net|io|app|dev)\b/, 'no literal hostname in the Caddyfile');
});

test('only the capper form\'s named build files may be kept by a browser', () => {
  const start = caddyfile.indexOf('{$UNIT_TALK_SMART_FORM_DOMAIN} {');
  const block = caddyfile.slice(start, caddyfile.indexOf('\n}', start));
  assert.match(block, /@private not path \/_next\/static\/\*\n\s+header @private Cache-Control "no-store"/);
  assert.equal(block.match(/Cache-Control/g)?.length, 1);
});

test('each Next.js surface is independently deployable and rollable', () => {
  for (const name of NEXTJS_SERVICES) {
    const svc = service(name);

    // Its own image, so a rollback replaces exactly one container.
    assert.match(
      String(svc['image']),
      new RegExp(`/${name}:\\$\\{UNIT_TALK_IMAGE_TAG`),
      `${name} must be pinned to its own tagged image`,
    );
    assert.ok(field(svc, 'healthcheck', 'test'), `${name} must have a health check`);
    assert.ok(
      field(svc, 'deploy', 'resources', 'limits', 'memory'),
      `${name} must declare a memory limit`,
    );
    assert.equal(svc['restart'], 'unless-stopped', `${name} must restart unless stopped`);

    // Neither Next.js app may depend on the other, or one rollback drags the other.
    const dependsOn = Object.keys((svc['depends_on'] as Record<string, unknown>) ?? {});
    for (const other of NEXTJS_SERVICES) {
      if (other !== name) {
        assert.ok(!dependsOn.includes(other), `${name} must not depend on ${other}`);
      }
    }

    // Internal only: the public edge is the sole ingress.
    assert.ok(!svc['ports'], `${name} must not publish a host port`);
  }

  const verify = step('promote', 'Verify Next.js surfaces are healthy');
  const script = String(verify['run']);
  for (const name of NEXTJS_SERVICES) {
    assert.ok(script.includes(name), `the promote health gate must cover ${name}`);
  }
  assert.match(script, /did not report healthy after promotion/, 'promote must fail on an unhealthy surface');
});

test('the shared image builds either app without an app-owned config change', () => {
  for (const arg of ['APP_DIR', 'APP_PACKAGE', 'APP_PORT']) {
    assert.ok(dockerfile.includes(`ARG ${arg}`), `the Dockerfile must accept ${arg}`);
  }
  // `next start` serves a normal build from either app. Requiring the standalone
  // server would force `output: 'standalone'` into apps/smart-form/next.config.js,
  // which this lane deliberately does not touch.
  assert.match(dockerfile, /next start/, 'the runtime stage must start the app with next start');
  assert.ok(
    dockerfile.includes('pnpm --filter "${APP_PACKAGE}..." build'),
    'the builder stage must build the selected package and its dependencies',
  );
});

const ENTRYPOINT_PATH = resolve(ROOT, 'deploy/production/nextjs-entrypoint.sh');
const entrypoint = readFileSync(ENTRYPOINT_PATH, 'utf8');
const BUILD_PLACEHOLDER = 'nextauth-build-only-placeholder-not-a-secret';

test('the build-time auth placeholder can never become the runtime secret', () => {
  // `next build` evaluates apps/smart-form's Auth.js route, and
  // apps/smart-form/lib/auth-config.ts throws in production without a secret, so
  // the builder stage must supply one. That value is published in this
  // repository; signing real sessions with it would be a silent auth defect.
  const [builderStage, runtimeStage] = dockerfile.split(/^FROM node:\$\{NODE_VERSION\}\s*$/m);
  assert.ok(runtimeStage, 'the Dockerfile must have a separate runtime stage');
  assert.ok(
    builderStage.includes(BUILD_PLACEHOLDER),
    'the builder stage must supply the build-time placeholder',
  );
  assert.ok(
    !runtimeStage.includes('ENV NEXTAUTH_SECRET'),
    'the runtime stage must not bake a NEXTAUTH_SECRET into the image',
  );
  assert.ok(
    entrypoint.includes(BUILD_PLACEHOLDER),
    'the entrypoint must know the placeholder in order to reject it',
  );
  assert.match(
    entrypoint,
    /NEXTAUTH_SECRET.*=.*BUILD_PLACEHOLDER[\s\S]{0,200}?exit 1/,
    'the entrypoint must refuse to start on the build-time placeholder',
  );
});

test('the intake container refuses to start on a configuration that admits nobody', () => {
  // Each of these would otherwise produce a container that passes its health
  // check while being unusable or unsafe.
  const refusals: Array<[string, RegExp]> = [
    ['NEXTAUTH_SECRET', /NEXTAUTH_SECRET is not set/],
    ['ALLOWED_CAPPER_EMAILS', /ALLOWED_CAPPER_EMAILS is empty/],
    ['GOOGLE_CLIENT_SECRET', /Google OAuth credentials are not configured/],
    ['NEXTAUTH_URL', /NEXTAUTH_URL is not set/],
  ];
  for (const [name, message] of refusals) {
    assert.match(entrypoint, message, `the entrypoint must refuse to start without ${name}`);
  }
  assert.match(entrypoint, /^set -eu$/m, 'the entrypoint must abort on an unset variable or a failed check');
  assert.ok(
    entrypoint.indexOf('exec pnpm exec next start') > entrypoint.lastIndexOf('exit 1'),
    'every refusal must be evaluated before the server starts',
  );

  // The public website has no auth configuration and must not be gated on it.
  assert.match(
    entrypoint,
    /if \[ "\$APP_DIR" = 'apps\/smart-form' \]/,
    'the auth refusals must be scoped to the intake surface',
  );
});

test('the public API origin is compiled into the browser bundle, not supplied at runtime', () => {
  // Next.js substitutes NEXT_PUBLIC_* during `next build`. apps/smart-form/lib/
  // api-client.ts and participant-search.ts both fall back to
  // http://127.0.0.1:4000, so an origin supplied only through the container
  // environment leaves production browsers calling the capper's own machine.
  const build = step('build-nextjs', 'Build and push image');
  const buildArgs = String(field(build, 'with', 'build-args') ?? '');
  assert.match(
    buildArgs,
    /NEXT_PUBLIC_API_BASE_URL=https:\/\/\$\{\{\s*secrets\.CADDY_DOMAIN\s*\}\}/,
    'the build must receive the public API origin derived from the configured API hostname',
  );
  assert.doesNotMatch(
    buildArgs,
    /127\.0\.0\.1|localhost/,
    'no local address may be compiled into a production bundle',
  );

  // The value must exist as a build stage variable before the app is compiled,
  // and an empty one must stop the build rather than silently ship the fallback.
  const argIndex = dockerfile.indexOf('ARG NEXT_PUBLIC_API_BASE_URL');
  const envIndex = dockerfile.indexOf('ENV NEXT_PUBLIC_API_BASE_URL=');
  const buildIndex = dockerfile.indexOf('pnpm --filter');
  assert.ok(argIndex >= 0 && envIndex > argIndex, 'the builder stage must declare and export the origin');
  assert.ok(envIndex < buildIndex, 'the origin must be exported before `next build` runs');
  assert.match(
    dockerfile,
    /test -n "\$\{NEXT_PUBLIC_API_BASE_URL\}"/,
    'an empty origin must fail the build',
  );

  // The workflow must refuse before it reaches the builder at all.
  const guard = String(step('build-nextjs', 'Require a public API origin at build time')['run']);
  assert.match(guard, /CADDY_DOMAIN/);
  assert.match(guard, /exit 1/, 'a missing API hostname must fail the build job');
});

test('the canonical website origin is required and compiled before public-web page collection', () => {
  const build = step('build-nextjs', 'Build and push image');
  const buildArgs = String(field(build, 'with', 'build-args') ?? '');
  assert.match(
    buildArgs,
    /NEXT_PUBLIC_SITE_URL=https:\/\/\$\{\{\s*secrets\.UNIT_TALK_WEB_DOMAIN\s*\}\}/,
    'the build must receive the public HTTPS origin derived from the configured website hostname',
  );
  assert.doesNotMatch(
    buildArgs,
    /NEXT_PUBLIC_SITE_URL=.*(?:example\.(?:com|org|net)|localhost|127\.0\.0\.1)/,
    'the production image must not compile a placeholder website origin',
  );

  const argIndex = dockerfile.indexOf('ARG NEXT_PUBLIC_SITE_URL');
  const envIndex = dockerfile.indexOf('ENV NEXT_PUBLIC_SITE_URL=');
  const buildIndex = dockerfile.indexOf('pnpm --filter');
  assert.ok(argIndex >= 0 && envIndex > argIndex, 'the builder stage must declare and export the website origin');
  assert.ok(envIndex < buildIndex, 'the website origin must be exported before `next build` runs');
  assert.match(
    dockerfile,
    /if \[ "\$\{APP_PACKAGE\}" = '@unit-talk\/web' \]; then[\s\S]{0,200}?test -n "\$\{NEXT_PUBLIC_SITE_URL\}"/,
    'an empty website origin must fail the public-web image build without blocking other surfaces',
  );

  const guardStep = step('build-nextjs', 'Require a public API origin at build time');
  assert.ok(
    String(field(guardStep, 'env', 'APP_PACKAGE') ?? '').includes('matrix.app_package'),
    'the point-of-use guard must identify which app the matrix is building',
  );
  assert.ok(
    String(field(guardStep, 'env', 'WEB_DOMAIN') ?? '').includes('secrets.UNIT_TALK_WEB_DOMAIN'),
    'the point-of-use guard must read the configured website hostname',
  );
  const guard = String(guardStep['run']);
  assert.match(guard, /UNIT_TALK_WEB_DOMAIN/);

  assert.throws(
    () =>
      execFileSync('bash', ['-c', guard], {
        env: {
          ...process.env,
          APP_PACKAGE: '@unit-talk/web',
          CADDY_DOMAIN: 'api.unit-talk.test',
          WEB_DOMAIN: '',
        },
        stdio: 'pipe',
      }),
    'the build guard must execute with a failure when the website hostname is absent',
  );
  assert.doesNotThrow(
    () =>
      execFileSync('bash', ['-c', guard], {
        env: {
          ...process.env,
          APP_PACKAGE: '@unit-talk/web',
          CADDY_DOMAIN: 'api.unit-talk.test',
          WEB_DOMAIN: 'www.unit-talk.test',
        },
        stdio: 'pipe',
      }),
    'the build guard must execute successfully when both public hostnames are present',
  );
  assert.doesNotThrow(
    () =>
      execFileSync('bash', ['-c', guard], {
        env: {
          ...process.env,
          APP_PACKAGE: '@unit-talk/smart-form',
          CADDY_DOMAIN: 'api.unit-talk.test',
          WEB_DOMAIN: '',
        },
        stdio: 'pipe',
      }),
    'a non-web image must not require the website origin it does not consume',
  );
  assert.throws(
    () =>
      execFileSync('bash', ['-c', guard], {
        env: {
          ...process.env,
          APP_PACKAGE: '@unit-talk/smart-form',
          CADDY_DOMAIN: '',
          WEB_DOMAIN: '',
        },
        stdio: 'pipe',
      }),
    'a non-web image must still fail when the shared public API origin is absent',
  );
});

test('the API verifies exactly the capper token Smart Form signs', async () => {
  // apps/smart-form/auth.ts signs the session bearer with NEXTAUTH_SECRET;
  // apps/api/src/auth.ts verifies capper JWTs with UNIT_TALK_JWT_SECRET. If the
  // deploy provisions the first without the second, every authenticated
  // submission is a 401 while every health check still passes.
  for (const jobId of ['canary', 'promote']) {
    const script = String(step(jobId, 'Write .env.production to server')['run']);
    assert.match(
      script,
      /"UNIT_TALK_JWT_SECRET=\$NEXTAUTH_SECRET"/,
      `${jobId} must give the API the same key Smart Form signs with`,
    );
    assert.match(
      script,
      /if \[ -z "\$\{NEXTAUTH_SECRET:-\}" \]/,
      `${jobId} must refuse to write a half-configured environment`,
    );
    const env = asRecord(field(job(jobId), 'steps') ? step(jobId, 'Write .env.production to server')['env'] : {});
    assert.ok('NEXTAUTH_SECRET' in env, `${jobId} must bind NEXTAUTH_SECRET for the API env file`);
  }

  // Executed control: a token this signer produces validates through the API's
  // verifier under the same key, and is refused under any other key.
  const { createCapperSessionToken } = await import('../../apps/smart-form/lib/auth-session-token.ts');
  const { validateCapperToken } = await import('../../apps/api/src/auth.ts');

  const sharedKey = 'utv2-1795-shared-capper-signing-key-not-a-real-secret';
  const otherKey = 'utv2-1795-a-different-key-entirely';
  const token = createCapperSessionToken(
    { sub: 'capper-1795', capperId: 'capper-1795', displayName: 'Pilot Capper', email: 'pilot@example.com' },
    sharedKey,
  );

  const accepted = await validateCapperToken(token, sharedKey);
  assert.ok(accepted, 'the API must accept a token signed with the shared key');
  assert.equal(accepted?.role, 'capper');

  const refused = await validateCapperToken(token, otherKey);
  assert.equal(refused, null, 'the API must refuse a token signed with any other key');
});

/**
 * UTV2-1798.
 *
 * Parse the env files the deploy actually writes, rather than searching the
 * whole step script for a string. Each file is produced by one
 * `printf '%s\n' "KEY=VALUE" ... | ssh ... "cat > '$DEPLOY_PATH/<name>'"`
 * pipeline, so the pipeline boundary is what decides which file a key lands in.
 * A substring search over the step cannot tell `.env.smart-form` from
 * `.env.web` — and telling them apart is the whole point of these assertions.
 */
function envFileWrites(jobId: string, stepName: string): Map<string, string[]> {
  const script = String(step(jobId, stepName)['run']);
  const pipeline = /printf '%s\\n' \\\n([\s\S]*?)\| ssh[\s\S]*?cat > '\$DEPLOY_PATH\/(\.env\.[a-z.-]+)'/g;
  const files = new Map<string, string[]>();

  for (const match of script.matchAll(pipeline)) {
    const [, body, fileName] = match;
    const entries = [...body.matchAll(/^\s*"([^"]*)"\s*\\?$/gm)].map((entry) => entry[1]);
    files.set(fileName, entries);
  }

  assert.ok(files.size > 0, `${jobId}/${stepName} must write at least one env file`);
  return files;
}

const keyOf = (entry: string): string => entry.slice(0, entry.indexOf('='));

test('Auth.js trusts the proxied host only where the deployment provisions it', () => {
  // The Smart Form runs Auth.js v5, which answers every /api/auth/* route with
  // 500 UntrustedHost unless the host is declared trusted. Measured on the live
  // deployment at d201fd93: providers, csrf, session and signin all returned 500.
  // NEXTAUTH_URL is a v4 name and does not confer trust, so its presence proves
  // nothing here.
  for (const jobId of ['canary', 'promote']) {
    const files = envFileWrites(jobId, 'Write Next.js service env files to server');

    const smartForm = files.get('.env.smart-form');
    assert.ok(smartForm, `${jobId} must write .env.smart-form`);
    assert.ok(
      smartForm.includes('AUTH_TRUST_HOST=true'),
      `${jobId} must declare AUTH_TRUST_HOST=true in .env.smart-form, or Auth.js refuses every request behind Caddy`,
    );

    // The trust is a statement about one reverse-proxied surface. The public
    // website performs no authentication and must not carry it.
    const web = files.get('.env.web');
    assert.ok(web, `${jobId} must write .env.web`);
    assert.ok(
      !web.some((entry) => keyOf(entry) === 'AUTH_TRUST_HOST'),
      `${jobId} must not write AUTH_TRUST_HOST into the public website env file`,
    );

    // Host trust is not a substitute for the origin: NEXTAUTH_URL still pins the
    // exact public origin Auth.js derives the Google callback URI from.
    assert.ok(
      smartForm.some((entry) => entry === 'NEXTAUTH_URL=https://$SMART_FORM_DOMAIN'),
      `${jobId} must keep NEXTAUTH_URL pinned to the provisioned Smart Form hostname`,
    );

    // Server-only credentials stay in the one container that needs them.
    for (const secret of SERVER_ONLY_SECRETS) {
      assert.ok(
        smartForm.some((entry) => keyOf(entry) === secret),
        `${jobId} must write ${secret} into .env.smart-form`,
      );
      for (const [fileName, entries] of files) {
        if (fileName === '.env.smart-form') continue;
        assert.ok(
          !entries.some((entry) => keyOf(entry) === secret),
          `${jobId} must not write ${secret} into ${fileName}`,
        );
      }
    }

    // The QA bypass is absent from every file this step writes, not merely absent
    // from .env.smart-form.
    for (const [fileName, entries] of files) {
      assert.ok(
        !entries.some((entry) => /^(NEXT_PUBLIC_)?SMART_FORM_QA_AUTH_BYPASS$/.test(keyOf(entry))),
        `${jobId} must never write a QA auth bypass into ${fileName}`,
      );
    }

    // The browser origin stays derived from the deployment's own API hostname.
    // A literal here would survive a hostname change and silently point the
    // browser at a dead origin.
    for (const fileName of ['.env.smart-form', '.env.web']) {
      const entries = files.get(fileName);
      assert.ok(entries, `${jobId} must write ${fileName}`);
      assert.ok(
        entries.includes('NEXT_PUBLIC_API_BASE_URL=https://$CADDY_DOMAIN'),
        `${jobId} must derive ${fileName}'s browser API origin from CADDY_DOMAIN`,
      );
    }
  }
});

test('the host-trust correction leaves parked containment untouched', () => {
  // AUTH_TRUST_HOST governs which Host header Auth.js will answer. It must not
  // reach, and must not perturb, the producers that parked mode shuts off.
  const parked = {
    SYNDICATE_MACHINE_ENABLED: '$SYNDICATE_MACHINE_ENABLED',
    UNIT_TALK_INGESTOR_AUTORUN: '$_ingestor_autorun',
    UNIT_TALK_INGESTOR_SCHEDULING_ENABLED: '$_ingestor_scheduling_enabled',
    UNIT_TALK_WORKER_AUTORUN: '$_worker_autorun',
    UNIT_TALK_ENABLED_TARGETS: '$_enabled_targets',
  };

  for (const jobId of ['canary', 'promote']) {
    const production = envFileWrites(jobId, 'Write .env.production to server').get('.env.production');
    assert.ok(production, `${jobId} must write .env.production`);

    for (const [name, expected] of Object.entries(parked)) {
      assert.ok(
        production.includes(`${name}=${expected}`),
        `${jobId} must keep ${name} resolved from the validated syndicate-machine mode`,
      );
    }

    // Parked mode is what forces every one of those to its safe value.
    const script = String(step(jobId, 'Write .env.production to server')['run']);
    assert.match(
      script,
      /parked\)\s*\n\s*SYNDICATE_MACHINE_ENABLED=false\s*\n\s*_ingestor_autorun=false\s*\n\s*_ingestor_scheduling_enabled=false\s*\n\s*_worker_autorun=false/,
      `${jobId} parked mode must still stop the API scheduler, the ingestor and the worker`,
    );
    assert.match(
      script,
      /if \[ "\$SYNDICATE_MACHINE_MODE" = "parked" \]; then\s*\n\s*_enabled_targets="none"/,
      `${jobId} parked mode must still force delivery targets to none`,
    );

    // Host trust belongs to the Smart Form alone; it is not a production-wide switch.
    assert.ok(
      !production.some((entry) => keyOf(entry) === 'AUTH_TRUST_HOST'),
      `${jobId} must not write AUTH_TRUST_HOST into .env.production`,
    );
  }
});

/*
 * UTV2-1918 — the internal-only Command Center deployment candidate.
 *
 * The whole point of this service is that merging it changes nothing about what
 * runs in production until an operator deliberately enables it, and that when
 * they do, it is reachable only from the deploy host itself. Both halves are
 * easy to lose to an innocuous-looking edit, so both are asserted here.
 */

const COMMAND_CENTER = 'command-center';

/**
 * The body of the first `if [ "${CC_ENABLED:-}" = 'true' ]` block in a script.
 *
 * Anchored on the closing `fi` as a whole LINE. A plain `indexOf('fi')` finds
 * the one inside `compose_profile`, which truncates the slice to nothing and
 * makes every assertion against it vacuously... loud, but for the wrong reason.
 */
function endOfGuardedBlock(script: string): string {
  const start = script.indexOf(CC_ENABLE_GUARD);
  assert.ok(start > -1, 'script must contain the enable guard');
  const body = script.slice(start);
  const close = body.search(/\n\s*fi\s*$/m);
  assert.ok(close > -1, 'the enable guard must be closed');
  return body.slice(0, close);
}

test('the Command Center is off unless a deploy deliberately enables it', () => {
  const svc = service(COMMAND_CENTER);

  // Without a profile the service would start on the next `docker compose up`,
  // which is what makes this the load-bearing line of the whole lane.
  assert.deepEqual(
    svc['profiles'],
    [COMMAND_CENTER],
    'the Command Center must sit behind its own compose profile',
  );
  for (const name of NEXTJS_SERVICES) {
    assert.ok(
      !service(name)['profiles'],
      `${name} must stay in the default profile — it runs on every deploy`,
    );
  }

  // Exactly one place may activate that profile, and it must be guarded.
  const promote = String(step('promote', 'Promote all production containers')['run']);
  assert.ok(
    promote.includes(CC_ENABLE_GUARD),
    'the promote step must gate the profile on the enable variable',
  );
  // Anchored on the closing `fi` LINE: a bare indexOf('fi') matches inside
  // `compose_profile` and would silently assert against an empty slice.
  const guardedProfile = endOfGuardedBlock(promote);
  assert.match(
    guardedProfile,
    /compose_profile="--profile command-center"/,
    'the profile may only be set inside the enable guard',
  );
  assert.ok(
    !promote.replace(guardedProfile, '').includes('--profile'),
    'no unguarded compose invocation may activate the profile',
  );

  // Every other compose invocation in the workflow must be profile-free, or the
  // surface would start somewhere this test does not describe.
  //
  // UTV2-1922 widened this from one step to two, and the second is admitted on
  // a condition rather than by name alone. The validation step has to resolve
  // the SAME profile the promotion will use -- a validation that checked a
  // different configuration than the one about to be applied would prove
  // nothing -- but it must never be able to start the surface. So it is allowed
  // to name the profile only while every compose verb it invokes is read-only.
  const READ_ONLY_PROFILE_STEP = 'Preflight — validate the resolved compose configuration';
  for (const jobId of ['canary', 'promote']) {
    for (const entry of (job(jobId)['steps'] as unknown[]) ?? []) {
      const stepRecord = asRecord(entry);
      const name = String(stepRecord['name'] ?? '');
      const script = String(stepRecord['run'] ?? '');
      if (!script.includes('--profile')) continue;
      if (name === READ_ONLY_PROFILE_STEP) {
        for (const verb of ['up', 'pull', 'run', 'start', 'create', 'down', 'rm', 'stop']) {
          assert.ok(
            !new RegExp(`docker compose[^\n]*\\b${verb}\\b`).test(script),
            `"${name}" activates a compose profile, so it may only read the configuration — ` +
              `\`docker compose ... ${verb}\` would make the validation step itself mutate the deployment`,
          );
        }
        assert.match(
          script,
          /docker compose [^\n]*config/,
          `"${name}" must resolve the configuration with \`docker compose config\`, which starts nothing`,
        );
        continue;
      }
      assert.equal(
        name,
        'Promote all production containers',
        `${jobId} step "${name}" must not activate a compose profile`,
      );
    }
  }
});

test('caddy is the only service with a port on every host address', () => {
  for (const [name, svc] of Object.entries(asRecord(compose['services']))) {
    for (const port of (asRecord(svc)['ports'] as string[] | undefined) ?? []) {
      if (name !== 'caddy') assert.match(port, /^127\.0\.0\.1:/, `${name} publishes ${port}`);
    }
  }
});

test('the Command Center is never reachable from the internet without passing the sign-in gate', () => {
  const svc = service(COMMAND_CENTER);

  // The container itself still publishes nothing beyond the host loopback. The
  // only public route is through Caddy, and every request on it is checked by
  // the Google sign-in gate first (Griff, 2026-11-25, superseding the
  // internal-only rule of PM decision 7).
  const ports = (svc['ports'] as string[] | undefined) ?? [];
  assert.deepEqual(ports, ['127.0.0.1:4300:4300'], 'the Command Center must bind loopback only');

  // No inline site in the main Caddyfile: the site exists only as an optional,
  // deploy-written file under sites/, so with the public edge off there is none.
  assert.ok(
    !/reverse_proxy\s+command-center/.test(caddyfile),
    'the main Caddyfile must not route to the Command Center directly',
  );
  assert.ok(
    caddyfile.includes('import /etc/caddy/sites/*.caddy'),
    'the Caddyfile must import the optional deploy-written sites',
  );

  // In the site, forward_auth to the gate precedes the reverse_proxy to the app,
  // inside the same catch-all handle, and no path skips it.
  const site = readFileSync(resolve(ROOT, 'deploy/production/command-center.caddy'), 'utf8');
  const code = site.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
  const gate = code.indexOf('forward_auth command-center-auth:4180');
  const app = code.indexOf('reverse_proxy command-center:4300');
  assert.ok(gate > -1 && app > gate, 'every Command Center request must pass forward_auth first');
  assert.equal(code.match(/reverse_proxy command-center:4300/g)?.length, 1, 'exactly one route may reach the app');
  assert.ok(!/@health|skip|\/api\/health/.test(code), 'no path may bypass the gate');

  // The gate sits behind its own profile and publishes no host port.
  const gateService = service('command-center-auth');
  assert.deepEqual(gateService['profiles'], ['command-center-public']);
  assert.equal(gateService['ports'], undefined, 'the sign-in gate must not publish a host port');

  // The probe must be one that exists. apps/command-center has no /login route,
  // so copying the smart-form healthcheck verbatim would fail closed forever.
  assert.deepEqual(
    field(svc, 'healthcheck', 'test'),
    ['CMD', 'curl', '-fsS', 'http://localhost:4300/api/health'],
    'the Command Center healthcheck must probe a route that exists',
  );
});

test('enabling the Command Center cannot break a deploy that does not use it', () => {
  const inventory = String(step('verify', 'Validate production secret inventory')['run']);

  // The `missing` list is unconditionally required, so a Command Center secret
  // appended to it would fail every deploy — which today is all of them.
  const missingEntries = [...inventory.matchAll(/(?<![A-Za-z0-9_])missing\+=\(([^)]*)\)/g)].map(
    (m) => m[1],
  );
  assert.ok(missingEntries.length > 10, 'the unconditional secret list must still be read');
  for (const entry of missingEntries) {
    assert.ok(
      !/COMMAND_CENTER|CC_API_KEY/.test(entry),
      `${entry} must not be an unconditionally required secret`,
    );
  }

  // Its checks exist, and live inside the enable guard.
  assert.ok(inventory.includes(CC_ENABLE_GUARD), 'the inventory must gate its Command Center checks');
  const guardedBlock = inventory.slice(inventory.indexOf(CC_ENABLE_GUARD), inventory.indexOf('case "$SECRET_SYNDICATE_MACHINE_ENABLED"'));
  for (const secret of ['UNIT_TALK_CC_API_KEY', 'COMMAND_CENTER_AUTH_TOKEN']) {
    assert.ok(guardedBlock.includes(secret), `${secret} must be checked when the surface is enabled`);
  }
  assert.match(
    guardedBlock,
    /must be set together/,
    'a partial basic-auth pair must be its own error, not a silent fall-through',
  );

  // Containment is decided after, and by, code this lane does not touch.
  assert.match(
    inventory,
    /case "\$SECRET_SYNDICATE_MACHINE_ENABLED" in\s*\n\s*true\) syndicate_machine_mode=active ;;\s*\n\s*false\) syndicate_machine_mode=parked ;;/,
    'the syndicate-machine mode decision must be unchanged',
  );
});

test('the Command Center container receives no credential it does not need', () => {
  const svc = service(COMMAND_CENTER);
  assert.deepEqual(
    svc['env_file'],
    ['.env.command-center'],
    'the Command Center must read its own narrow env file',
  );
  assert.ok(
    !((svc['env_file'] as string[]) ?? []).includes('.env.production'),
    'the Command Center must not read .env.production',
  );

  for (const jobId of ['canary', 'promote']) {
    const script = String(step(jobId, 'Write Next.js service env files to server')['run']);
    const start = script.indexOf(CC_ENABLE_GUARD);
    assert.ok(start > -1, `${jobId} must write .env.command-center only when enabled`);
    const block = script.slice(start, script.indexOf('.env.command-center'));

    // Auth.js/Google material belongs to the Smart Form alone. The Command
    // Center has its own auth and must not be handed the capper allow-list.
    for (const secret of SERVER_ONLY_SECRETS) {
      assert.ok(
        !block.includes(`${secret}=$`),
        `${jobId} must not write ${secret} into the Command Center env file`,
      );
    }
    // Nothing in this surface is browser-safe configuration.
    assert.ok(
      !/"NEXT_PUBLIC_[A-Z0-9_]+=/.test(block),
      `${jobId} must not inline any value from this env file into a browser bundle`,
    );
    // It opens a service-role Supabase client, so both halves must be present.
    for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'UNIT_TALK_CC_API_KEY']) {
      assert.ok(block.includes(`${name}=$`), `${jobId} must write ${name} for the Command Center`);
    }
    assert.ok(
      block.includes('UNIT_TALK_APP_ENV=production'),
      `${jobId} must state the deployed environment explicitly`,
    );
  }
});

test('the Command Center refuses to start on a configuration it cannot serve', () => {
  // Before this branch existed a third app started with NO startup validation:
  // the existing guard is keyed on apps/smart-form alone.
  assert.ok(
    entrypoint.includes("if [ \"$APP_DIR\" = 'apps/command-center' ]"),
    'the entrypoint must validate the Command Center at startup',
  );
  const branch = entrypoint.slice(entrypoint.indexOf("'apps/command-center'"));

  // Each of these mirrors an assertion the application itself already makes;
  // without them the container passes its healthcheck and fails on first use.
  for (const name of [
    'UNIT_TALK_CC_API_KEY',
    'COMMAND_CENTER_AUTH_TOKEN',
    'COMMAND_CENTER_AUTH_USERNAME',
    'COMMAND_CENTER_AUTH_PASSWORD',
    'SUPABASE_URL',
    'SUPABASE_SERVICE_ROLE_KEY',
    'UNIT_TALK_APP_ENV',
  ]) {
    assert.ok(branch.includes(name), `the entrypoint must check ${name}`);
  }
  // Every failure must stop the process rather than warn and continue.
  const refusals = [...branch.matchAll(/FATAL:/g)].length;
  assert.ok(refusals >= 6, `expected every Command Center check to be fatal, found ${refusals}`);
  assert.equal(
    [...branch.matchAll(/exit 1/g)].length,
    refusals,
    'every FATAL message must be followed by a refusal to start',
  );

  // The smart-form guard must be untouched by this branch.
  assert.ok(
    entrypoint.includes("if [ \"$APP_DIR\" = 'apps/smart-form' ]"),
    'the Smart Form startup guard must still exist',
  );
});

test('the canary and promote copies of the Command Center wiring do not drift', () => {
  // This workflow keeps two near-identical deployment bodies, and drift between
  // them is the recorded failure mode. Assert both moved together.
  for (const stepName of [
    'Write Next.js service env files to server',
    'Preflight — verify registry auth and resolve all 6 image tags',
  ]) {
    const canary = String(step('canary', stepName)['run']);
    const promote = String(step('promote', stepName)['run']);
    assert.ok(canary.includes(CC_ENABLE_GUARD), `canary "${stepName}" must carry the enable guard`);
    assert.ok(promote.includes(CC_ENABLE_GUARD), `promote "${stepName}" must carry the enable guard`);
  }

  // A tag predating this lane has no command-center image, so requiring it
  // unconditionally would make every rollback fail the registry preflight.
  for (const jobId of ['canary', 'promote']) {
    const preflight = String(
      step(jobId, 'Preflight — verify registry auth and resolve all 6 image tags')['run'],
    );
    assert.match(
      preflight,
      /for svc in api worker ingestor discord-bot web smart-form \$cc_service; do/,
      `${jobId} preflight must require the always-on images unconditionally`,
    );
    assert.match(
      endOfGuardedBlock(preflight),
      /cc_service="command-center"/,
      `${jobId} must require the Command Center image only when it is enabled`,
    );
    // The default path must resolve to the empty string, so a tag with no
    // command-center image is never demanded by a deploy that does not use it.
    assert.match(
      preflight,
      /cc_service=""/,
      `${jobId} preflight must default the Command Center image out of the loop`,
    );
  }

  // An enabled surface is held to the same health bar as the other two.
  const health = String(step('promote', 'Verify Next.js surfaces are healthy')['run']);
  assert.match(health, /surfaces="web smart-form"/, 'the always-on surfaces stay unconditional');
  assert.ok(health.includes(CC_ENABLE_GUARD), 'an enabled Command Center must be health-gated too');
});

/**
 * UTV2-1920 — every source file a Next.js build can read must decode as UTF-8.
 *
 * Next compiles through SWC, which is Rust and refuses a source stream that is
 * not valid UTF-8 outright: `Failed to read source code from <path>` /
 * `stream did not contain valid UTF-8`. `tsc` and esbuild accept the same
 * bytes, so the defect is invisible to `pnpm type-check` and `pnpm test` and
 * surfaces only inside a Next build — for `apps/command-center`, only inside
 * the Docker image build that `deploy.yml` runs.
 *
 * That is exactly how a lone CP1252 `0x97` in a doc comment sat in
 * `packages/contracts/src/picks.ts` from `cc1944555` (UTV2-930) until the
 * first Command Center image build failed on it (Deploy run 35075808951).
 */
test('every tracked app and package source file decodes as valid UTF-8', () => {
  const decode = (bytes: Buffer): { ok: true } | { ok: false; reason: string } => {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  };

  // The control comes first: a probe that cannot observe a bad byte would make
  // the sweep below pass vacuously no matter what is on disk.
  const cp1252EmDash = Buffer.from([0x2f, 0x2f, 0x20, 0x97, 0x0a]);
  assert.equal(decode(cp1252EmDash).ok, false, 'the probe must reject a lone CP1252 0x97 byte');
  assert.equal(decode(Buffer.from('// —\n', 'utf8')).ok, true, 'the probe must accept a UTF-8 em dash');

  const tracked = execFileSync(
    'git',
    ['ls-files', '-z', '--', 'apps/**/*.ts', 'apps/**/*.tsx', 'apps/**/*.js', 'apps/**/*.jsx',
      'apps/**/*.mjs', 'apps/**/*.cjs', 'apps/**/*.json',
      'packages/**/*.ts', 'packages/**/*.tsx', 'packages/**/*.js', 'packages/**/*.jsx',
      'packages/**/*.mjs', 'packages/**/*.cjs', 'packages/**/*.json'],
    { cwd: ROOT, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
  )
    .toString('utf8')
    .split('\0')
    .filter((entry) => entry.length > 0);

  assert.ok(tracked.length > 100, `expected a real file list, got ${tracked.length}`);

  const invalid: string[] = [];
  for (const relativePath of tracked) {
    const verdict = decode(readFileSync(resolve(ROOT, relativePath)));
    if (!verdict.ok) invalid.push(`${relativePath}: ${verdict.reason}`);
  }

  assert.deepEqual(
    invalid,
    [],
    `these files are not valid UTF-8 and will fail any Next.js build that reads them:\n${invalid.join('\n')}`,
  );
});

/* ------------------------------------------------------------------------- *
 * UTV2-1922 — production promotion is transactional.
 *
 * On 2026-09-16 a production promotion removed the public edge and then failed,
 * leaving ports 80 and 443 unserved while `.unit-talk-release` claimed the
 * release that had never started and the in-flight marker that exists to say
 * "do not trust this metadata" had already been deleted. Deploy run
 * 35114935565 is the failure; run 35119502596 is the recovery that restored
 * service, and is the positive control for what a healthy promotion looks like.
 *
 * The literal trigger was one missing variable -- `CC_ENABLED` was absent from
 * the env-write step's `env:` mapping, so `.env.command-center` was never
 * written and compose could not parse the file it was pointed at. These tests
 * deliberately do NOT stop at that variable. Each one names a member of the
 * incident class: a configuration failure that is knowable while the edge is
 * still serving must not be discovered after it has been taken down, and
 * release metadata must never describe a state the host never reached.
 *
 * Where a property is about BEHAVIOUR rather than wiring, the test executes the
 * real script body extracted from `deploy.yml` against a stubbed `docker`,
 * rather than restating the workflow's logic in the test. A test that
 * re-implements the thing it checks cannot fail on a real regression.
 * ------------------------------------------------------------------------- */

const CC_REQUIRED_ENV = [
  'CC_ENABLED',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'UNIT_TALK_CC_API_KEY',
  'COMMAND_CENTER_AUTH_TOKEN',
  'COMMAND_CENTER_AUTH_USERNAME',
  'COMMAND_CENTER_AUTH_PASSWORD',
] as const;

const ENV_WRITE_STEP = 'Write Next.js service env files to server';
const VALIDATE_STEP = 'Preflight — validate the resolved compose configuration';
const PROMOTE_STEP = 'Promote all production containers';
const CANARY_STEP = 'Release API canary';

function stepIndex(jobId: string, name: string): number {
  const steps = job(jobId)['steps'];
  assert.ok(Array.isArray(steps), `job ${jobId} must have steps`);
  const index = steps.findIndex((entry) => asRecord(entry)['name'] === name);
  assert.ok(index >= 0, `step "${name}" must exist in job ${jobId}`);
  return index;
}

/**
 * The remote script the promote step pipes over ssh, taken from the workflow
 * rather than retyped. If the heredoc is renamed or removed this throws, which
 * is the correct outcome: the behavioural tests below would otherwise silently
 * start proving nothing.
 */
function promoteRemoteBody(): string {
  const run = String(step('promote', PROMOTE_STEP)['run']);
  const open = "<<'PROMOTE_REMOTE'\n";
  const close = '\nPROMOTE_REMOTE\n';
  const start = run.indexOf(open);
  assert.ok(start >= 0, 'the promote step must ship its remote script as a quoted PROMOTE_REMOTE heredoc');
  const end = run.indexOf(close, start);
  assert.ok(end > start, 'the PROMOTE_REMOTE heredoc must be terminated');
  return run.slice(start + open.length, end);
}

test('UTV2-1922: both env-write steps receive every value a complete .env.command-center needs', () => {
  // THE VACUITY THIS CLOSES. The pre-existing Command Center assertions all read
  // the printf TEXT inside the step body -- which named `$SUPABASE_URL`,
  // `$UNIT_TALK_CC_API_KEY` and the rest, and looked complete. None of them read
  // the step's `env:` MAPPING, which is what actually populates those names. On
  // 2026-09-16 the body was correct and the mapping was empty of all seven, so
  // the step wrote a file of empty values -- or, for CC_ENABLED, never entered
  // the branch at all. A test that reads only the text a step contains cannot
  // see the difference between a variable and an empty string.
  const canaryEnv = asRecord(step('canary', ENV_WRITE_STEP)['env']);
  const promoteEnv = asRecord(step('promote', ENV_WRITE_STEP)['env']);

  for (const [label, envMap] of [['canary', canaryEnv], ['promote', promoteEnv]] as const) {
    for (const name of CC_REQUIRED_ENV) {
      const value = envMap[name];
      assert.ok(
        typeof value === 'string' && value.trim().length > 0,
        `the ${label} env-write step must pass ${name} through its env: mapping — ` +
          'naming it in the script body alone writes an empty value',
      );
      assert.match(
        String(value),
        /^\$\{\{\s*(secrets|vars)\./,
        `${name} must come from a secret or repository variable, never a literal in the workflow`,
      );
    }
  }

  // The two copies are byte-identical by design; drift between them means the
  // canary validated one configuration and production wrote another.
  assert.deepEqual(
    canaryEnv,
    promoteEnv,
    'the canary and promote env-write steps must pass an identical environment',
  );
});

test('UTV2-1922: an enabled Command Center with a missing value fails before it writes a partial file', () => {
  const body = String(step('promote', ENV_WRITE_STEP)['run']);
  const guardAt = body.indexOf(CC_ENABLE_GUARD);
  assert.ok(guardAt >= 0, 'the env-write step must gate Command Center config on the enable variable');

  const guarded = body.slice(guardAt);
  const refusalAt = guarded.indexOf('is empty while the Command Center is enabled');
  assert.ok(
    refusalAt >= 0,
    'an enabled Command Center with an empty required value must refuse explicitly — ' +
      'writing a file of empty strings is how a config error reaches `docker compose up`',
  );
  // The refusal must precede the write, or it refuses a file that already exists.
  const writeAt = guarded.indexOf(".env.command-center'");
  assert.ok(writeAt >= 0, 'the guarded block must write .env.command-center');
  assert.ok(
    refusalAt < writeAt,
    'the required-value check must run before the file is written, not after',
  );
  assert.match(guarded.slice(refusalAt, writeAt), /exit 1/, 'the refusal must be fatal, not a warning');
});

test('UTV2-1922: a disabled Command Center removes stale config rather than leaving it to be found', () => {
  // The pre-UTV2-1922 else-branch only echoed. A `.env.command-center` left over
  // from an earlier enabled deploy would survive indefinitely, holding the
  // service-role key and an operator credential at rest, and would be picked up
  // by the next profile selection -- activating a surface nobody enabled.
  for (const jobId of ['canary', 'promote']) {
    const body = String(step(jobId, ENV_WRITE_STEP)['run']);
    const elseAt = body.indexOf('else', body.indexOf(CC_ENABLE_GUARD));
    assert.ok(elseAt > 0, `${jobId}: the enable guard must have a disabled branch`);
    const disabled = body.slice(elseAt, body.indexOf('\n      fi', elseAt) + 1 || undefined);
    assert.match(
      disabled,
      /rm -f '\$DEPLOY_PATH\/\.env\.command-center'/,
      `${jobId}: the disabled branch must remove any stale .env.command-center`,
    );
  }

  // And the surface must stay unselected: no profile is chosen when disabled.
  const promote = String(step('promote', PROMOTE_STEP)['run']);
  assert.match(
    promote,
    /compose_profile=""/,
    'the promote step must default to no compose profile when the surface is disabled',
  );
});

test('UTV2-1922: compose configuration is validated before anything destructive runs', () => {
  for (const jobId of ['canary', 'promote']) {
    const mutation = jobId === 'canary' ? CANARY_STEP : PROMOTE_STEP;
    const validateAt = stepIndex(jobId, VALIDATE_STEP);
    const mutationAt = stepIndex(jobId, mutation);
    assert.ok(
      validateAt < mutationAt,
      `${jobId}: the compose configuration must be validated before "${mutation}" runs`,
    );

    const validate = String(step(jobId, VALIDATE_STEP)['run']);
    // `config` resolves env_file, interpolation and profiles and starts nothing.
    // That is precisely the set of failures the 2026-09-16 promotion discovered
    // from `up`, two commands after the edge had already been removed.
    assert.match(validate, /docker compose [^\n]*config/, `${jobId}: validation must resolve the configuration`);
    assert.match(
      validate,
      /exit 1/,
      `${jobId}: validation must fail closed — a warning would leave the promotion running`,
    );
    // caddy is the only binder of :80 and :443. A configuration that resolves
    // without it would remove the edge by omission rather than by error.
    assert.match(
      validate,
      /caddy/,
      `${jobId}: validation must confirm the resolved configuration still includes caddy`,
    );
    assert.match(
      validate,
      /command-center/,
      `${jobId}: validation must confirm a selected profile actually resolves the surface`,
    );
  }
});

test('UTV2-1922: rollback and snapshot cover every env file the deploy overwrites', () => {
  const rollback = readFileSync(resolve(ROOT, 'deploy/rollback.sh'), 'utf8');
  for (const file of ['.env.production', '.env.web', '.env.smart-form', '.env.edge']) {
    assert.ok(rollback.includes(file), `rollback.sh must restore ${file}`);
  }
  // `.env.edge` carries the hostnames Caddy parses its own config from, so a
  // rollback that skipped it restored an edge configured by the release it was
  // rolling away from.
  assert.match(
    rollback,
    /\.env\.command-center/,
    'rollback.sh must handle .env.command-center',
  );
  // Its absence means something the other files\' absence does not: rolling back
  // to a release with no Command Center must leave no Command Center config.
  assert.match(
    rollback,
    /rm -f \.env\.command-center/,
    'rolling back to a tag with no Command Center snapshot must remove stale Command Center config, not keep it',
  );

  for (const jobId of ['canary', 'promote']) {
    const snapshot = String(step(jobId, 'Snapshot outgoing configuration for rollback')['run']);
    for (const file of ['.env.edge', '.env.command-center']) {
      assert.ok(
        snapshot.includes(file),
        `${jobId}: the rollback snapshot must capture ${file}, or rollback has nothing to restore`,
      );
    }
  }
});

test('UTV2-1922: rollback advances the release record only after it has activated', () => {
  const rollback = readFileSync(resolve(ROOT, 'deploy/rollback.sh'), 'utf8');
  const activateAt = rollback.indexOf('docker compose up -d --remove-orphans');
  const releaseAt = rollback.lastIndexOf("> .unit-talk-release");
  assert.ok(activateAt > 0 && releaseAt > 0, 'rollback.sh must both activate and record the release');
  assert.ok(
    activateAt < releaseAt,
    'rollback.sh must write .unit-talk-release after activation — writing it first makes a failed ' +
      'rollback leave the host naming a release it never started',
  );
});

/**
 * Ordering assertions scan a script as text, so a shell COMMENT that happens to
 * quote a command lands on the wrong side of the line being asserted and makes
 * the assertion pass or fail for a reason that has nothing to do with what the
 * script does. Strip comments first. (Found by mutation M7: a comment above the
 * canary body explaining this very defect quoted `docker compose up`, and the
 * reverted ordering went undetected.)
 */
function executableLines(script: string): string {
  return script
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
}

test('UTV2-1922: no mutation step advances release metadata before activation succeeds', () => {
  for (const [jobId, name] of [['canary', CANARY_STEP], ['promote', PROMOTE_STEP]] as const) {
    const body = executableLines(String(step(jobId, name)['run']));
    const activateAt = body.indexOf('docker compose');
    const releaseAt = body.indexOf('> .unit-talk-release');
    const clearAt = body.indexOf('rm -f .unit-talk-deploy-inflight');
    assert.ok(activateAt > 0, `${jobId}: the mutation step must invoke compose`);
    assert.ok(releaseAt > 0, `${jobId}: the mutation step must record the release`);
    assert.ok(clearAt > 0, `${jobId}: the mutation step must clear the in-flight marker`);
    assert.ok(
      activateAt < releaseAt,
      `${jobId}: .unit-talk-release must be written after activation, never before it`,
    );
    assert.ok(
      activateAt < clearAt,
      `${jobId}: the in-flight marker must be cleared after activation — clearing it first erases the ` +
        'one signal that says the metadata on the host cannot be trusted',
    );
    // deploy-config-rollback.test.ts additionally requires release-then-clear.
    assert.ok(releaseAt < clearAt, `${jobId}: the release record must be written before the marker is cleared`);
  }
});

test('UTV2-1922: the edge is removed only on a failure that proves a stale container holds it', () => {
  const remote = executableLines(promoteRemoteBody());
  const removeAt = remote.indexOf('docker rm -f caddy');
  assert.ok(removeAt > 0, 'the promote body must retain the stale-container recovery it was given in ecab31704');

  const before = remote.slice(0, removeAt);
  // Unconditional removal is the defect. The removal must sit downstream of an
  // activation attempt whose own failure text names a port conflict.
  assert.match(before, /docker compose \$PROFILE up/, 'activation must be attempted before caddy is removed');
  assert.match(
    before,
    /address already in use|port is already allocated|is already in use by container/,
    'caddy may only be removed on a failure that identifies a port conflict',
  );
  assert.match(remote, /restore_edge/, 'the promote body must define an edge-restoration path');
});

/* ------------------------------------------------------------------------- *
 * UTV2-1922 — behavioural proof.
 *
 * The assertions above describe the shape of the promote body. These ones run
 * it. The script under test is extracted from `deploy.yml` by
 * `promoteRemoteBody()`, so it is the artifact the deploy actually ships, not a
 * transcription of it, and `docker` is replaced by a stub that can be told to
 * fail the way the 2026-09-16 promotion failed.
 *
 * What each case proves is a state of the HOST after the script exits: whether
 * the edge is serving, and whether the two release markers describe something
 * that really happened.
 * ------------------------------------------------------------------------- */

const DOCKER_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$UTV2_1922_LOG"
mode="$(cat "$UTV2_1922_MODE")"
case "$1" in
  ps)
    # Reports whether caddy is running. The stub keeps a flag file so that a
    # removal is actually observable rather than assumed.
    if [ -f "$UTV2_1922_DIR/.caddy-removed" ]; then
      if [ -f "$UTV2_1922_DIR/.caddy-restored" ]; then printf 'cid\\n'; fi
    else
      printf 'cid\\n'
    fi
    exit 0
    ;;
  rm)
    : > "$UTV2_1922_DIR/.caddy-removed"
    exit 0
    ;;
  compose)
    verb=""
    nodeps=no
    for a in "$@"; do
      case "$a" in
        up) verb=up ;;
        pull) verb=pull ;;
        config) verb=config ;;
        --no-deps) nodeps=yes ;;
      esac
    done
    if [ "$verb" = pull ] || [ "$verb" = config ]; then exit 0; fi
    if [ "$verb" = up ] && [ "$nodeps" = yes ]; then
      # Restoring the edge on its pinned image. Always succeeds in these cases;
      # the case where it cannot is covered by the assertion on its || true.
      : > "$UTV2_1922_DIR/.caddy-restored"
      exit 0
    fi
    attempt=$(( $(cat "$UTV2_1922_DIR/.attempts" 2>/dev/null || echo 0) + 1 ))
    printf '%s' "$attempt" > "$UTV2_1922_DIR/.attempts"
    case "$mode" in
      ok) exit 0 ;;
      parse-fail)
        # \`up --remove-orphans\` reconciles the project before it can discover
        # every configuration error, so a failing activation can and does leave
        # containers stopped. Modelling the failure as leaving the edge intact
        # would make the edge-preservation assertions pass for free.
        : > "$UTV2_1922_DIR/.caddy-removed"
        printf 'service "command-center" env_file .env.command-center not found\\n' >&2
        exit 1
        ;;
      port-conflict-then-ok)
        if [ "$attempt" = 1 ]; then
          printf 'Error response from daemon: driver failed programming external connectivity on endpoint caddy: Bind for 0.0.0.0:443 failed: port is already allocated\\n' >&2
          exit 1
        fi
        exit 0
        ;;
      port-conflict-then-fail)
        printf 'Error response from daemon: driver failed programming external connectivity on endpoint caddy: Bind for 0.0.0.0:443 failed: port is already allocated\\n' >&2
        exit 1
        ;;
      caddy-name-conflict-then-ok)
        if [ "$attempt" = 1 ]; then
          printf 'Error response from daemon: Conflict. The container name "/caddy" is already in use by container "9f2c". You have to remove (or rename) that container to be able to reuse that name.\\n' >&2
          exit 1
        fi
        exit 0
        ;;
      foreign-port-conflict)
        # A port conflict that has nothing to do with the edge. Removing caddy
        # could not possibly clear :4300, so taking 80/443 down would be pure
        # collateral damage.
        : > "$UTV2_1922_DIR/.caddy-removed"
        printf 'Error response from daemon: driver failed programming external connectivity on endpoint command-center: Bind for 127.0.0.1:4300 failed: port is already allocated\\n' >&2
        exit 1
        ;;
      foreign-name-conflict)
        # The bare-'Conflict' case the first candidate matched. This is an
        # ordinary container-name collision on a DIFFERENT service.
        : > "$UTV2_1922_DIR/.caddy-removed"
        printf 'Error response from daemon: Conflict. The container name "/api" is already in use by container "4b1a". You have to remove (or rename) that container to be able to reuse that name.\\n' >&2
        exit 1
        ;;
    esac
    exit 1
    ;;
esac
exit 0
`;

const OLD_TAG = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const NEW_TAG = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

interface PromoteOutcome {
  exitCode: number;
  release: string;
  inflightPresent: boolean;
  caddyRemoved: boolean;
  edgeServing: boolean;
  output: string;
}

function runPromote(mode: string, profile = ''): PromoteOutcome {
  const dir = createTempWorkspace('utv2-1922-');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const dockerPath = join(bin, 'docker');
  writeFileSync(dockerPath, DOCKER_STUB, { mode: 0o755 });

  const host = join(dir, 'host');
  mkdirSync(host);
  writeFileSync(join(host, '.unit-talk-release'), `${OLD_TAG}\n`);
  writeFileSync(join(host, '.unit-talk-deploy-inflight'), '35114935565\n');
  writeFileSync(join(dir, 'mode'), mode);
  const logPath = join(dir, 'docker.log');
  writeFileSync(logPath, '');

  const scriptPath = join(dir, 'promote-remote.sh');
  writeFileSync(scriptPath, promoteRemoteBody());

  let exitCode = 0;
  let output = '';
  try {
    output = execFileSync('bash', [scriptPath, host, NEW_TAG, profile], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        UTV2_1922_LOG: logPath,
        UTV2_1922_MODE: join(dir, 'mode'),
        UTV2_1922_DIR: host,
      },
    });
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    exitCode = failure.status ?? 1;
    output = `${failure.stdout ?? ''}${failure.stderr ?? ''}`;
  }

  const outcome: PromoteOutcome = {
    exitCode,
    release: readFileSync(join(host, '.unit-talk-release'), 'utf8').trim(),
    inflightPresent: existsSync(join(host, '.unit-talk-deploy-inflight')),
    caddyRemoved: existsSync(join(host, '.caddy-removed')),
    edgeServing:
      !existsSync(join(host, '.caddy-removed')) || existsSync(join(host, '.caddy-restored')),
    output,
  };
  rmSync(dir, { recursive: true, force: true });
  return outcome;
}

test('UTV2-1922 behaviour: a successful promotion advances both markers and never touches the edge', () => {
  // The positive control. Deploy run 35119502596 is its production counterpart:
  // an activation that worked, after which the release record was true.
  const result = runPromote('ok');
  assert.equal(result.exitCode, 0, 'a successful activation must exit 0');
  assert.equal(result.release, NEW_TAG, 'a successful activation must record the new release');
  assert.equal(result.inflightPresent, false, 'a successful activation must clear the in-flight marker');
  assert.equal(result.caddyRemoved, false, 'a successful activation must not remove the edge at all');
  assert.equal(result.edgeServing, true, 'ports 80 and 443 must still be served');
});

test('UTV2-1922 behaviour: a compose configuration failure cannot leave the edge unserved', () => {
  // This is the 2026-09-16 sequence exactly: `docker compose up` fails at
  // config-parse because `.env.command-center` does not exist. Before this
  // repair the edge was already gone by the time that happened.
  const result = runPromote('parse-fail', '--profile command-center');
  assert.equal(result.exitCode, 1, 'a failed activation must fail the step');
  assert.equal(result.edgeServing, true, 'a failed activation must leave ports 80 and 443 served');
  // The step is not required to keep caddy running through a failed `up` --
  // compose owns the project -- but it IS required not to exit while the edge is
  // down. The acceptance condition is behavioural: ports 80 and 443 served.
  assert.match(
    result.output,
    /edge preserved/,
    'a failed activation must report the state of the edge rather than exiting silently',
  );
  // And the removal that the promote step itself performs stays conditional: a
  // config-parse failure is not a port conflict, so no retry may be attempted.
  assert.ok(
    !/the edge itself is holding ports 80\/443/.test(result.output),
    'a config-parse failure must not be treated as a port conflict',
  );
});

test('UTV2-1922 behaviour: a failed activation leaves release metadata describing reality', () => {
  const result = runPromote('parse-fail', '--profile command-center');
  assert.equal(
    result.release,
    OLD_TAG,
    'a failed activation must leave .unit-talk-release naming the release that is actually running',
  );
  assert.equal(
    result.inflightPresent,
    true,
    'a failed activation must leave the in-flight marker in place — it is the signal that the ' +
      'configuration on the host may not match the running release',
  );
});

test('UTV2-1922 behaviour: a genuine port conflict is still recovered, and only then', () => {
  // The removal introduced in ecab31704 exists for a real condition: a stale
  // caddy container from a prior partial deploy holding :80. Repairing the
  // unconditional removal must not remove the recovery.
  const result = runPromote('port-conflict-then-ok');
  assert.equal(result.exitCode, 0, 'a port conflict that clears on retry must succeed');
  assert.equal(result.caddyRemoved, true, 'the stale container must be cleared on a port conflict');
  assert.equal(result.release, NEW_TAG, 'a successful retry must record the new release');
  assert.equal(result.inflightPresent, false, 'a successful retry must clear the in-flight marker');
});

test('UTV2-1922 behaviour: a port conflict whose retry also fails still restores the edge', () => {
  // The one path that genuinely does take the edge down. It must put it back.
  const result = runPromote('port-conflict-then-fail');
  assert.equal(result.exitCode, 1, 'a failed retry must fail the step');
  assert.equal(result.caddyRemoved, true, 'the retry path removed caddy');
  assert.equal(result.edgeServing, true, 'and must have restored it before exiting');
  assert.equal(result.release, OLD_TAG, 'a failed retry must not advance the release record');
  assert.equal(result.inflightPresent, true, 'a failed retry must not clear the in-flight marker');
});

test('UTV2-1922: this regression suite is non-vacuous and is reachable from required verify', () => {
  // A mutation control for the behavioural cases. If `promoteRemoteBody()` ever
  // returned something inert -- an empty string, a comment block -- every
  // behavioural assertion above would pass against a script that does nothing,
  // because the markers it never touches are exactly the markers a failure must
  // not touch. Assert the extracted body really is the promotion.
  const remote = promoteRemoteBody();
  assert.ok(remote.trim().length > 0, 'the extracted promote body must not be empty');
  for (const token of ['docker compose', '.unit-talk-release', '.unit-talk-deploy-inflight', 'restore_edge']) {
    assert.ok(remote.includes(token), `the extracted promote body must contain ${token}`);
  }
  // And the positive control proves the harness can observe a marker CHANGING,
  // so "unchanged" is a real observation rather than a stub that writes nothing.
  assert.equal(runPromote('ok').release, NEW_TAG, 'the harness must be able to observe a successful advance');

  // Required-reachable: `pnpm verify` runs `test:ops`, and this file must be in it.
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  assert.match(
    pkg.scripts['test:ops'] ?? '',
    /nextjs-deploy-wiring\.test\.ts/,
    'this suite must stay wired into test:ops, or it stops being a required check',
  );
});

// ── UTV2-1922 (PM CHANGES_REQUIRED) ─────────────────────────────────────────
// Three defects were found in the first candidate at head b6ecf2722. Each is a
// case where a control was WIDER or NARROWER than the canonical behaviour it
// was meant to protect, and each repair is proven below by executing the real
// artifact rather than by reading it.

const CC_AUTH_CONTRACT_MARKER = '# UTV2-1922 (PM CHANGES_REQUIRED, defect 1)';

/**
 * The whole deploy-time accept/refuse decision starts at the required-value
 * loop, not at the auth comment. Slicing from the marker instead was a real
 * vacuity: the first candidate's defect -- the canonical token-only
 * configuration made undeployable -- lived in this loop's NAME LIST, above the
 * marker, so a mutation that put the three auth names back into it escaped the
 * suite entirely. The fragment must therefore begin here.
 */
const CC_REQUIRED_VALUE_LOOP = 'for name in SUPABASE_URL';

/**
 * The deploy-time Command Center auth contract, extracted from the real
 * env-write step so the assertions below execute the shipped code. The slice
 * stops before the `printf` that writes the file, so what runs is exactly the
 * accept/refuse decision and nothing that needs ssh or a host.
 */
function ccAuthContractFragment(jobId: string): string {
  const body = String(step(jobId, ENV_WRITE_STEP)['run']);
  const start = body.indexOf(CC_REQUIRED_VALUE_LOOP);
  assert.ok(start >= 0, `${jobId}: the env-write step must carry the required-value loop`);
  const marker = body.indexOf(CC_AUTH_CONTRACT_MARKER, start);
  assert.ok(marker > start, `${jobId}: the env-write step must carry the Command Center auth contract`);
  const end = body.indexOf("printf '%s\\n' \\", marker);
  assert.ok(end > marker, `${jobId}: the auth contract must precede the file write`);
  return body.slice(start, end);
}

/**
 * The non-auth values the enabled branch requires unconditionally. They are
 * present in every auth case so that what each case measures is the AUTH
 * decision; one case blanks one of them to keep the loop itself non-vacuous.
 * These are obvious placeholders, never real values.
 */
const CC_REQUIRED_NON_AUTH_ENV: Record<string, string> = {
  SUPABASE_URL: 'https://example.invalid',
  SUPABASE_SERVICE_ROLE_KEY: 'placeholder-not-a-real-key',
  UNIT_TALK_CC_API_KEY: 'placeholder-not-a-real-key',
};

interface AuthCase {
  label: string;
  env: Record<string, string>;
  accepted: boolean;
}

const CC_AUTH_CASES: AuthCase[] = [
  {
    label: 'token only — the canonical production configuration',
    env: { COMMAND_CENTER_AUTH_TOKEN: 'tok' },
    accepted: true,
  },
  {
    label: 'complete basic auth pair, no token',
    env: { COMMAND_CENTER_AUTH_USERNAME: 'op', COMMAND_CENTER_AUTH_PASSWORD: 'pw' },
    accepted: true,
  },
  {
    label: 'token and a complete pair together',
    env: { COMMAND_CENTER_AUTH_TOKEN: 'tok', COMMAND_CENTER_AUTH_USERNAME: 'op', COMMAND_CENTER_AUTH_PASSWORD: 'pw' },
    accepted: true,
  },
  {
    label: 'partial pair — username without password',
    env: { COMMAND_CENTER_AUTH_USERNAME: 'op' },
    accepted: false,
  },
  {
    label: 'partial pair — password without username',
    env: { COMMAND_CENTER_AUTH_PASSWORD: 'pw' },
    accepted: false,
  },
  {
    label: 'no auth material at all',
    env: {},
    accepted: false,
  },
  {
    // Keeps the required-value loop itself non-vacuous: complete auth is not
    // sufficient if a value the file interpolates is missing.
    label: 'complete auth but a required non-auth value missing',
    env: { COMMAND_CENTER_AUTH_TOKEN: 'tok', UNIT_TALK_CC_API_KEY: '' },
    accepted: false,
  },
];

function runAuthContract(fragment: string, env: Record<string, string>): { exitCode: number; output: string } {
  const dir = createTempWorkspace('utv2-1922-auth-');
  const scriptPath = join(dir, 'auth.sh');
  writeFileSync(scriptPath, `set -eu\n${fragment}\necho ACCEPTED\n`);
  try {
    const output = execFileSync('bash', [scriptPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      // A clean environment: the names under test must come only from `env`,
      // never leak in from the runner's own shell.
      env: { PATH: process.env.PATH ?? '', ...CC_REQUIRED_NON_AUTH_ENV, ...env },
    });
    return { exitCode: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { exitCode: failure.status ?? 1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('UTV2-1922 defect 1: deploy-time Command Center auth matches the canonical contract exactly', () => {
  // THE DEFECT. The first candidate required COMMAND_CENTER_AUTH_TOKEN,
  // _USERNAME and _PASSWORD all to be non-empty, which made the canonical
  // token-only production configuration undeployable. A deploy-time refusal
  // STRICTER than the runtime contract is still a defect: it fails a
  // configuration the product supports. The runtime contract is stated twice on
  // main — in deploy/production/nextjs-entrypoint.sh and in
  // assertCommandCenterAuthConfig — and both accept a token OR a complete
  // username/password pair, and both refuse a partial pair.
  for (const jobId of ['canary', 'promote']) {
    const fragment = ccAuthContractFragment(jobId);
    for (const testCase of CC_AUTH_CASES) {
      const result = runAuthContract(fragment, testCase.env);
      if (testCase.accepted) {
        assert.equal(
          result.exitCode,
          0,
          `${jobId}: ${testCase.label} must remain deployable — the deploy refused it: ${result.output}`,
        );
        assert.match(result.output, /ACCEPTED/, `${jobId}: ${testCase.label} must reach the file write`);
      } else {
        assert.equal(
          result.exitCode,
          1,
          `${jobId}: ${testCase.label} must fail closed, not be written to the host`,
        );
        assert.ok(
          !/ACCEPTED/.test(result.output),
          `${jobId}: ${testCase.label} must not reach the file write`,
        );
        assert.match(result.output, /::error::/, `${jobId}: the refusal must be a workflow error`);
      }
    }
  }
});

test('UTV2-1922 defect 1: the deploy-time contract and the entrypoint agree, so neither can drift alone', () => {
  // The two halves are written in different files and enforced at different
  // times. If only one is repaired, a deploy would accept a configuration the
  // container then refuses to start on — which is an outage with a green
  // deploy. Assert the same three refusals exist in both.
  const entrypoint = readFileSync(resolve(ROOT, 'deploy/production/nextjs-entrypoint.sh'), 'utf8');
  const promoteFragment = ccAuthContractFragment('promote');
  const pairs: Array<[RegExp, string]> = [
    [/COMMAND_CENTER_AUTH_USERNAME[^\n]*\n[^\n]*without[^\n]*PASSWORD|USERNAME is set without COMMAND_CENTER_AUTH_PASSWORD/, 'username without password'],
    [/PASSWORD is set without COMMAND_CENTER_AUTH_USERNAME/, 'password without username'],
    [/auth is not configured/i, 'neither a token nor a complete pair'],
  ];
  for (const [pattern, label] of pairs) {
    assert.match(entrypoint, pattern, `the entrypoint must still refuse ${label}`);
    assert.match(promoteFragment, pattern, `the deploy must also refuse ${label}`);
  }
  // And neither may demand the token unconditionally.
  assert.ok(
    !/COMMAND_CENTER_AUTH_TOKEN[^\n]*\n[^\n]*Refusing to start/.test(entrypoint),
    'the entrypoint must not require the token unconditionally',
  );
});

interface RollbackOutcome {
  exitCode: number;
  profiles: string;
  commandCenterConfigPresent: boolean;
  release: string;
  execs: string;
  output: string;
}

const ROLLBACK_STUB = `#!/usr/bin/env bash
# Records the COMPOSE_PROFILES the rollback actually selected. A rollback that
# selects \`command-center\` without the env file is the failure under test, so
# the stub refuses exactly as compose would.
if [ "\${1-}" = compose ] && [ "\${2-}" = exec ]; then
  # \`docker compose exec -T caddy caddy reload ...\`: recorded, and failed on demand.
  printf '%s\\n' "$*" >> "$UTV2_1922_DIR/.execs"
  if [ "\${UTV2_CADDY_RELOAD_FAIL-}" = 1 ]; then
    printf 'Error: loading new config: adapting config using caddyfile\\n' >&2
    exit 1
  fi
  exit 0
fi
printf '%s\\n' "profiles=\${COMPOSE_PROFILES-}" >> "$UTV2_1922_DIR/.profiles"
for a in "$@"; do
  if [ "$a" = up ] || [ "$a" = pull ]; then
    if [ "\${COMPOSE_PROFILES-}" = 'command-center' ] && [ ! -f .env.command-center ]; then
      printf 'service "command-center" env_file .env.command-center not found\\n' >&2
      exit 1
    fi
  fi
done
exit 0
`;

/**
 * Runs the REAL remote script `deploy/rollback.sh` emits, against a docker stub,
 * in a temporary directory standing in for the deploy host.
 */
function runRollback(options: { commandCenterFlag: boolean; snapshotPresent: boolean; caddyReloadFails?: boolean }): RollbackOutcome {
  const tag = 'cccccccccccccccccccccccccccccccccccccccc';
  const dir = createTempWorkspace('utv2-1922-rb-');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), ROLLBACK_STUB, { mode: 0o755 });

  const host = join(dir, 'host');
  mkdirSync(host);
  writeFileSync(join(host, '.unit-talk-release'), `${OLD_TAG}\n`);
  for (const name of ['.env.production', '.env.web', '.env.smart-form', '.env.edge']) {
    writeFileSync(join(host, `${name}.${tag}`), 'X=1\n');
  }
  // A stale Command Center configuration is always present at the start: the
  // question under test is whether the rollback leaves it, removes it, and
  // whether it selects a profile that needs it.
  writeFileSync(join(host, '.env.command-center'), 'STALE=1\n');
  if (options.snapshotPresent) {
    writeFileSync(join(host, `.env.command-center.${tag}`), 'CC=1\n');
  }

  const args = ['deploy/rollback.sh', '--tag', tag, '--path', host, '--dry-run'];
  if (options.commandCenterFlag) args.splice(3, 0, '--command-center');
  const dryRun = execFileSync('bash', args, { encoding: 'utf8', cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] });
  const remote = dryRun.slice(dryRun.indexOf('\n') + 1);

  const scriptPath = join(dir, 'rollback-remote.sh');
  writeFileSync(scriptPath, remote);

  let exitCode = 0;
  let output = '';
  try {
    // 2>&1 so the WARNING the rollback prints when it declines to honour the
    // flag is observable: it goes to stderr, and execFileSync returns stdout.
    output = execFileSync('bash', ['-c', `bash "${scriptPath}" 2>&1`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        UTV2_1922_DIR: host,
        UTV2_CADDY_RELOAD_FAIL: options.caddyReloadFails ? '1' : '0',
      },
    });
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    exitCode = failure.status ?? 1;
    output = `${failure.stdout ?? ''}${failure.stderr ?? ''}`;
  }

  const outcome: RollbackOutcome = {
    exitCode,
    profiles: existsSync(join(host, '.profiles')) ? readFileSync(join(host, '.profiles'), 'utf8') : '',
    commandCenterConfigPresent: existsSync(join(host, '.env.command-center')),
    release: readFileSync(join(host, '.unit-talk-release'), 'utf8').trim(),
    execs: existsSync(join(host, '.execs')) ? readFileSync(join(host, '.execs'), 'utf8') : '',
    output,
  };
  rmSync(dir, { recursive: true, force: true });
  return outcome;
}

test('UTV2-1922 defect 2: rollback to a pre-Command-Center release never selects a profile it cannot run', () => {
  // THE DEFECT. The first candidate passed `--command-center` whenever the
  // CURRENT deploy had the surface enabled, and the flag alone selected the
  // profile. Rolling back from an enabled release to one that predates the
  // Command Center therefore selected a profile whose env_file the target
  // release does not have — reintroducing the exact config-parse failure this
  // lane exists to prevent, on the recovery path, at the moment the edge is
  // least able to absorb it.
  const result = runRollback({ commandCenterFlag: true, snapshotPresent: false });
  assert.equal(result.exitCode, 0, `the rollback must succeed: ${result.output}`);
  assert.ok(
    !/profiles=command-center/.test(result.profiles),
    'the command-center profile must not be selected for a release with no Command Center snapshot',
  );
  assert.equal(
    result.commandCenterConfigPresent,
    false,
    'and the stale Command Center configuration must be removed, not left for a later selection',
  );
  assert.match(result.output, /profile is NOT selected/, 'the operator must be told the flag was not honoured');
  // Non-vacuity: the harness must have observed a selection at all, or
  // "not command-center" would be true of a rollback that never ran compose.
  assert.match(result.profiles, /profiles=/, 'the harness must actually observe the selection');
  assert.equal(result.release, 'cccccccccccccccccccccccccccccccccccccccc', 'a successful rollback records the target tag');
});

test('UTV2-1922 defect 2: rollback to a Command Center release restores it and selects the profile', () => {
  // The other half. Narrowing the selection must not disable the capability:
  // a rollback to a release that DID run the Command Center must bring it back.
  const result = runRollback({ commandCenterFlag: true, snapshotPresent: true });
  assert.equal(result.exitCode, 0, `the rollback must succeed: ${result.output}`);
  assert.match(
    result.profiles,
    /profiles=command-center/,
    'the command-center profile must be selected when the target release has its configuration',
  );
  assert.equal(result.commandCenterConfigPresent, true, 'and its configuration must be restored from the snapshot');
  assert.match(result.output, /restored \.env\.command-center/, 'the restore must be reported');
});

test('UTV2-1922 defect 2: without the flag the profile is never selected, snapshot or not', () => {
  // Operator intent is still required. The snapshot makes the profile POSSIBLE;
  // it must not make it automatic, or a routine rollback would start a surface
  // nobody asked for.
  for (const snapshotPresent of [true, false]) {
    const result = runRollback({ commandCenterFlag: false, snapshotPresent });
    assert.equal(result.exitCode, 0, `the rollback must succeed (snapshot=${snapshotPresent}): ${result.output}`);
    assert.ok(
      !/profiles=command-center/.test(result.profiles),
      `no flag must mean no profile (snapshot=${snapshotPresent})`,
    );
    assert.match(result.profiles, /profiles=/, 'the harness must actually observe the selection');
  }
});

test('UTV2-1922 defect 3: an unrelated container-name conflict cannot remove the public edge', () => {
  // THE DEFECT. The first candidate's recovery arm also matched a bare
  // 'Conflict', which Docker prints for ANY name or resource collision. An
  // ordinary name clash on `api` or `command-center` would have taken ports 80
  // and 443 down in the name of "clearing the edge ports" — collateral damage
  // that cannot possibly clear the conflict it was reacting to.
  const result = runPromote('foreign-name-conflict');
  assert.equal(result.exitCode, 1, 'the activation still failed, so the step must fail');
  assert.ok(
    !/the edge itself is holding ports 80\/443/.test(result.output),
    'a conflict on another container must not be treated as an edge port conflict',
  );
  assert.match(result.output, /edge preserved/, 'it must take the restore path instead');
  assert.equal(result.edgeServing, true, 'and ports 80 and 443 must be served when the step exits');
  assert.equal(result.release, OLD_TAG, 'release metadata must still describe reality');
  assert.equal(result.inflightPresent, true, 'the in-flight marker must survive a failed activation');
});

test('UTV2-1922 defect 3: a port conflict on a port the edge does not own cannot remove the edge', () => {
  // Removing caddy could not free 127.0.0.1:4300. The failure text names a real
  // port conflict, so the words alone are not enough — the evidence has to name
  // the edge's own ports.
  const result = runPromote('foreign-port-conflict', '--profile command-center');
  assert.equal(result.exitCode, 1, 'the activation still failed, so the step must fail');
  assert.ok(
    !/the edge itself is holding ports 80\/443/.test(result.output),
    'a conflict on :4300 must not be treated as an edge port conflict',
  );
  assert.match(result.output, /edge preserved/, 'it must take the restore path instead');
  assert.equal(result.edgeServing, true, 'and ports 80 and 443 must be served when the step exits');
});

test('UTV2-1922 defect 3: a stale caddy container by name is still a bounded recovery', () => {
  // The narrowing must not remove the recovery it was narrowing. Docker's
  // container-name conflict on `/caddy` is exactly the condition the original
  // `docker rm -f caddy` was added for in ecab31704.
  const result = runPromote('caddy-name-conflict-then-ok');
  assert.equal(result.exitCode, 0, 'a caddy name conflict that clears on retry must succeed');
  assert.equal(result.caddyRemoved, true, 'the stale caddy container must be cleared');
  assert.match(result.output, /the edge itself is holding ports 80\/443/, 'and the reason must be stated');
  assert.equal(result.release, NEW_TAG, 'a successful retry must record the new release');
  assert.equal(result.inflightPresent, false, 'a successful retry must clear the in-flight marker');
});

test('UTV2-1922 defect 3: the recovery is bounded to one retry, and the evidence test is not vacuous', () => {
  // A mutation control for the three cases above. If the narrowed condition
  // ever matched NOTHING, every "must not remove the edge" assertion would pass
  // for free. Prove the positive arm still fires, and that the negative cases
  // differ from it observably rather than by both doing nothing.
  const recovered = runPromote('port-conflict-then-ok');
  assert.equal(recovered.caddyRemoved, true, 'a true edge port conflict must still reach the removal');
  const refused = runPromote('foreign-port-conflict');
  assert.ok(
    /edge preserved/.test(refused.output) && !/edge preserved/.test(recovered.output),
    'the two paths must be distinguishable in the script’s own output, or neither assertion constrains anything',
  );
  // Bounded: exactly one retry, never a loop.
  const exhausted = runPromote('port-conflict-then-fail');
  assert.equal(exhausted.exitCode, 1, 'a conflict that does not clear must fail rather than retry forever');
  assert.equal(exhausted.edgeServing, true, 'and must restore the edge before exiting');
});

// ---------------------------------------------------------------------------
// WORK-2026112501 — deploy/production/command-center-edge.sh, the single writer
// of the public Command Center edge (Caddy site + Google sign-in gate).
// Exercised in `render` mode, which performs no ssh and masks credentials.
// These live in this already-wired file so they run under test:ops.
// ---------------------------------------------------------------------------
const SCRIPT = resolve(process.cwd(), 'deploy/production/command-center-edge.sh');

const BASE = {
  CC_ENABLED: 'true',
  CC_PUBLIC: 'true',
  CC_DOMAIN: 'cc.example.com',
  CC_ALLOWED_EMAILS: 'Operator@Example.com, second@example.com',
  CC_GOOGLE_CLIENT_ID: 'cc-client-id-value',
  CC_GOOGLE_CLIENT_SECRET: 'cc-client-secret-value',
  // Smart Form's own client shares the deploy step's environment. The edge
  // must never use it.
  GOOGLE_CLIENT_ID: 'smart-form-client-id-value',
  GOOGLE_CLIENT_SECRET: 'smart-form-client-secret-value',
  NEXTAUTH_SECRET: 'nextauth-secret-value',
  DEPLOY_USER: 'deploy',
  DEPLOY_HOST: 'host',
  DEPLOY_PATH: '/opt/unit-talk',
};

function render(overrides: Record<string, string | undefined> = {}) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '' };
  for (const [k, v] of Object.entries({ ...BASE, ...overrides })) if (v !== undefined) env[k] = v;
  const r = spawnSync('bash', [SCRIPT, 'render'], { env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('enabled: renders the gate env, allow-list and site, with credentials masked', () => {
  const r = render();
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /OAUTH2_PROXY_PROVIDER=google/);
  assert.match(r.out, /OAUTH2_PROXY_REDIRECT_URL=https:\/\/cc\.example\.com\/oauth2\/callback/);
  assert.match(r.out, /OAUTH2_PROXY_AUTHENTICATED_EMAILS_FILE=\/etc\/oauth2-proxy\/allowed-emails\.txt/);
  assert.match(r.out, /OAUTH2_PROXY_COOKIE_SECURE=true/);
  assert.match(r.out, /^cc\.example\.com \{$/m);
  assert.ok(!r.out.includes('__COMMAND_CENTER_DOMAIN__'));
  for (const secret of ['cc-client-secret-value', 'nextauth-secret-value', 'cc-client-id-value', 'smart-form-client-id-value', 'smart-form-client-secret-value']) {
    assert.ok(!r.out.includes(secret), `${secret} must never be printed`);
  }
  assert.ok(!/operator@|second@/i.test(r.out), 'allow-list addresses are masked in render output');
  assert.equal((r.out.match(/^\*\*\*@example\.com$/gm) ?? []).length, 2, 'two normalised, de-duplicated entries');
});

test('disabled: removes the gate env, allow-list and site and writes nothing', () => {
  for (const flag of [undefined, '', 'false', 'TRUE']) {
    const r = render({ CC_PUBLIC: flag });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /rm -f .*\.env\.command-center-auth.*allowed-emails\.txt.*caddy-sites\/command-center\.caddy/);
    assert.ok(!r.out.includes('OAUTH2_PROXY_'), 'nothing is written when disabled');
  }
});

test('refuses a public edge without a running Command Center', () => {
  const r = render({ CC_ENABLED: 'false' });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /UNIT_TALK_COMMAND_CENTER_ENABLED/);
});

test('refuses missing values, a bad hostname and a bad or empty allow-list', () => {
  for (const name of ['CC_DOMAIN', 'CC_ALLOWED_EMAILS', 'CC_GOOGLE_CLIENT_ID', 'CC_GOOGLE_CLIENT_SECRET', 'NEXTAUTH_SECRET']) {
    const r = render({ [name]: '' });
    assert.notEqual(r.code, 0, `${name} empty must be refused`);
  }
  for (const domain of ['CC.Example.com', 'cc.example.com/x', 'cc example.com', 'localhost', 'a.com;rm -rf /', '-x.example.com']) {
    assert.notEqual(render({ CC_DOMAIN: domain }).code, 0, `${domain} must be refused`);
  }
  for (const emails of [' , ', 'not-an-email', 'ok@example.com, bad']) {
    assert.notEqual(render({ CC_ALLOWED_EMAILS: emails }).code, 0, `${emails} must be refused`);
  }
});

test('the cookie secret is derived, 32 bytes, and changes with NEXTAUTH_SECRET', () => {
  // Re-derive exactly as the script does, without printing it from the script.
  const derive = (key: string) =>
    spawnSync('bash', ['-c', `printf '%s' 'unit-talk/command-center-auth/cookie/v1' | openssl dgst -sha256 -hmac "$K" -binary | base64 | tr '+/' '-_' | tr -d '=\\n'`], {
      env: { PATH: process.env.PATH ?? '', K: key },
      encoding: 'utf8',
    }).stdout;
  const a = derive('one');
  const b = derive('two');
  assert.equal(a.length, 43);
  assert.equal(Buffer.from(a, 'base64url').length, 32);
  assert.notEqual(a, b);
  assert.notEqual(a, 'one');
});

test('uses only the dedicated Command Center OAuth client, never Smart Form credentials', () => {
  // Smart Form values present, Command Center values absent: refused, no fallback.
  for (const name of ['CC_GOOGLE_CLIENT_ID', 'CC_GOOGLE_CLIENT_SECRET']) {
    const r = render({ [name]: undefined });
    assert.notEqual(r.code, 0, `${name} absent must be refused even when Smart Form credentials exist`);
    assert.match(r.err, new RegExp(name));
    assert.ok(!r.out.includes('OAUTH2_PROXY_'), 'nothing is rendered without the dedicated client');
  }
  // Reusing the Smart Form client under the Command Center name is refused.
  const sameId = render({ CC_GOOGLE_CLIENT_ID: 'smart-form-client-id-value' });
  assert.notEqual(sameId.code, 0);
  assert.match(sameId.err, /Smart Form GOOGLE_CLIENT_ID/);
  const sameSecret = render({ CC_GOOGLE_CLIENT_SECRET: 'smart-form-client-secret-value' });
  assert.notEqual(sameSecret.code, 0);
  // With Smart Form values absent entirely, the dedicated client alone is enough.
  const alone = render({ GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined });
  assert.equal(alone.code, 0, alone.err);
  // Statically: the gate's client lines read only the CC_ variables.
  const src = readFileSync(SCRIPT, 'utf8');
  assert.match(src, /"OAUTH2_PROXY_CLIENT_ID=\$CC_GOOGLE_CLIENT_ID"/);
  assert.match(src, /"OAUTH2_PROXY_CLIENT_SECRET=\$CC_GOOGLE_CLIENT_SECRET"/);
  assert.ok(!/OAUTH2_PROXY_CLIENT_(ID|SECRET)=\$GOOGLE_/.test(src));
});

test('deploy.yml wires the dedicated secrets into the verify inventory and both edge writers', () => {
  const wf = readFileSync(resolve(process.cwd(), '.github/workflows/deploy.yml'), 'utf8');
  assert.equal((wf.match(/CC_GOOGLE_CLIENT_ID: \$\{\{ secrets\.COMMAND_CENTER_GOOGLE_CLIENT_ID \}\}/g) ?? []).length, 2, 'canary and promote');
  assert.equal((wf.match(/CC_GOOGLE_CLIENT_SECRET: \$\{\{ secrets\.COMMAND_CENTER_GOOGLE_CLIENT_SECRET \}\}/g) ?? []).length, 2, 'canary and promote');
  assert.match(wf, /edge_missing\+=\(COMMAND_CENTER_GOOGLE_CLIENT_ID\)/);
  assert.match(wf, /edge_missing\+=\(COMMAND_CENTER_GOOGLE_CLIENT_SECRET\)/);
  assert.ok(!/CC_GOOGLE_CLIENT_(ID|SECRET): \$\{\{ secrets\.GOOGLE_/.test(wf), 'never mapped from Smart Form secrets');
});

test('every deploy.yml run block is valid bash (a syntax error would fail every deploy, even with the edge off)', () => {
  const wf = parseYaml(readFileSync(resolve(ROOT, '.github/workflows/deploy.yml'), 'utf8')) as {
    jobs: Record<string, { steps?: Array<{ name?: string; run?: string; shell?: string }> }>;
  };
  let checked = 0;
  const broken: string[] = [];
  for (const [jobName, job] of Object.entries(wf.jobs)) {
    for (const step of job.steps ?? []) {
      if (!step.run) continue;
      if (step.shell && !/\b(bash|sh)\b/.test(step.shell)) continue;
      checked += 1;
      const parsed = spawnSync('bash', ['-n'], { input: step.run, encoding: 'utf8' });
      if (parsed.status !== 0) broken.push(`${jobName} / ${step.name ?? '(unnamed)'}: ${parsed.stderr.trim()}`);
    }
  }
  assert.ok(checked > 0, 'no run blocks found in deploy.yml');
  assert.deepEqual(broken, []);
});

test('rollback fails, and does not record the target release, when the Caddy reload fails', () => {
  // PM CHANGES_REQUIRED on #1873: a failed reload used to be a WARNING, after
  // which the release record advanced -- reporting a successful rollback while
  // Caddy (whose reload is atomic) still served the previous release's
  // hostname and access policy.
  const failed = runRollback({ commandCenterFlag: true, snapshotPresent: true, caddyReloadFails: true });
  assert.notEqual(failed.exitCode, 0, `a failed Caddy reload must fail the rollback: ${failed.output}`);
  assert.equal(failed.release, OLD_TAG, 'the release record must still name the release Caddy is serving');
  assert.match(failed.output, /caddy reload failed/, 'the operator must be told why the rollback failed');
  assert.match(failed.output, /NOT recorded in \.unit-talk-release/, 'and that the release record was not advanced');
  // Non-vacuity: the reload was actually attempted, after compose activated.
  assert.match(failed.execs, /compose exec -T caddy caddy reload/, 'the harness must observe the reload attempt');
  assert.match(failed.profiles, /profiles=/, 'compose must have run before the reload');

  const ok = runRollback({ commandCenterFlag: true, snapshotPresent: true, caddyReloadFails: false });
  assert.equal(ok.exitCode, 0, `a rollback whose reload succeeds must succeed: ${ok.output}`);
  assert.equal(ok.release, 'cccccccccccccccccccccccccccccccccccccccc', 'and record the target release');
  assert.match(ok.execs, /compose exec -T caddy caddy reload/, 'the successful path must reload Caddy too');
});

test('an interrupted first public-edge deploy cannot manufacture an edge snapshot for the outgoing release', () => {
  // Codex review on 7998bb849: the snapshot step skipped absent files, and on a
  // retry (in-flight marker present) it preserved only snapshots that EXIST. So
  // a first public-edge deploy that wrote the edge files and then failed would,
  // on retry, snapshot those files under the outgoing internal-only tag, and a
  // later `rollback --command-center` to that tag would restore a public
  // hostname the release never ran. Exercised for both deploy jobs, using the
  // exact snapshot bytes deploy.yml sends and the real rollback script.
  const wf = parseYaml(readFileSync(resolve(ROOT, '.github/workflows/deploy.yml'), 'utf8')) as {
    jobs: Record<string, { steps?: Array<{ name?: string; run?: string }> }>;
  };
  const edgeFiles = ['.env.command-center-auth', 'command-center-auth/allowed-emails.txt', 'caddy-sites/command-center.caddy'];
  const outgoing = 'cccccccccccccccccccccccccccccccccccccccc';
  for (const jobId of ['canary', 'promote']) {
    const step = (wf.jobs[jobId]?.steps ?? []).find((s) => s.name === 'Snapshot outgoing configuration for rollback');
    assert.ok(step?.run, `${jobId} must have the snapshot step`);
    const body = /<<'SNAPSHOT_REMOTE'\n([\s\S]*?)\nSNAPSHOT_REMOTE/.exec(step!.run!)?.[1];
    assert.ok(body, `${jobId}: snapshot step must ship a SNAPSHOT_REMOTE heredoc`);

    const dir = createTempWorkspace('cc-edge-snap-');
    try {
      const host = join(dir, 'host');
      mkdirSync(host);
      writeFileSync(join(host, '.unit-talk-release'), `${outgoing}\n`);
      for (const name of ['.env.production', '.env.web', '.env.smart-form', '.env.edge', '.env.command-center']) {
        writeFileSync(join(host, name), 'X=1\n');
      }
      const snapshot = () => {
        const r = spawnSync('bash', ['-s', '--', host, 'run-1'], { input: body, encoding: 'utf8' });
        assert.equal(r.status, 0, `${jobId}: snapshot step failed: ${r.stderr}`);
        return r.stdout;
      };

      // Attempt 1: the outgoing release runs no public edge.
      const first = snapshot();
      assert.match(first, /recorded caddy-sites\/command-center\.caddy as absent/, `${jobId}: absence must be recorded`);
      // The deploy then writes the edge files and dies before advancing the
      // release record; the in-flight marker from attempt 1 is still on disk.
      mkdirSync(join(host, 'command-center-auth'), { recursive: true });
      mkdirSync(join(host, 'caddy-sites'), { recursive: true });
      for (const f of edgeFiles) writeFileSync(join(host, f), 'NEW-PUBLIC-EDGE\n');
      assert.ok(existsSync(join(host, '.unit-talk-deploy-inflight')), 'non-vacuity: the retry must be in-flight');

      // Attempt 2 (retry).
      snapshot();
      for (const f of edgeFiles) {
        assert.equal(existsSync(join(host, `${f}.${outgoing}`)), false, `${jobId}: retry must not snapshot ${f} under ${outgoing}`);
        assert.equal(existsSync(join(host, `${f}.${outgoing}.absent`)), true, `${jobId}: absence of ${f} must survive the retry`);
      }

      // A later rollback to the outgoing release removes the public edge.
      for (const name of ['.env.production', '.env.web', '.env.smart-form', '.env.edge', '.env.command-center']) {
        assert.ok(existsSync(join(host, `${name}.${outgoing}`)), `${jobId}: ${name} snapshot must exist`);
      }
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'docker'), '#!/usr/bin/env bash\nprintf "%s\\n" "profiles=${COMPOSE_PROFILES-} $*" >> "$UTV2_HOST/.docker"\nexit 0\n', { mode: 0o755 });
      const dry = execFileSync('bash', ['deploy/rollback.sh', '--tag', outgoing, '--path', host, '--command-center', '--dry-run'], {
        encoding: 'utf8', cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'],
      });
      const rb = spawnSync('bash', ['-s'], {
        input: dry.slice(dry.indexOf('\n') + 1),
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, UTV2_HOST: host },
      });
      assert.equal(rb.status, 0, `${jobId}: rollback must succeed: ${rb.stderr}`);
      const docker = readFileSync(join(host, '.docker'), 'utf8');
      assert.match(docker, /profiles=command-center /, `${jobId}: rollback must still run the Command Center`);
      assert.doesNotMatch(docker, /command-center-public/, `${jobId}: rollback must not select the public edge`);
      for (const f of edgeFiles) {
        assert.equal(existsSync(join(host, f)), false, `${jobId}: rollback must remove ${f}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
