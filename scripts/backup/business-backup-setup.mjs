#!/usr/bin/env node
// Owner-run, once: node scripts/backup/business-backup-setup.mjs
// Sets up everything the Business Backup workflow needs, except two things only the owner can do:
// create the R2 bucket and its key first, and run the SQL this prints in production afterwards.
//
// It makes a new database password and a new encryption key, and sends the values straight to a
// main-only GitHub environment. Secret values are never printed. Needs `gh` (signed in) and `gpg`.
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const REPO = 'griff843/Unit-Talk-v2';
const ENVIRONMENT = 'business-backup';
const PROJECT = 'zfzdnfwdarxucxtaojxm';

/** PostgreSQL's one-way form of a password, so the password is never in SQL that Supabase logs. */
export function scramVerifier(password, salt = randomBytes(16), iterations = 4096) {
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const hmac = (text) => createHmac('sha256', salted).update(text).digest();
  const stored = createHash('sha256').update(hmac('Client Key')).digest('base64');
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${stored}:${hmac('Server Key').toString('base64')}`;
}

export function roleSql(password) {
  const template = readFileSync(new URL('./business-backup-role.sql', import.meta.url), 'utf8');
  return template.slice(template.indexOf('begin;')).replace("'__VERIFIER__'", () => `'${scramVerifier(password)}'`);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} ${args.slice(0, 2).join(' ')} failed: ${(result.error?.message ?? result.stderr ?? '').trim().slice(0, 300)}`);
  }
  return result.stdout;
}

const lines = [];
let waiting = null;
function ask(question, pattern) {
  process.stdout.write(`${question}: `);
  return new Promise((resolve) => {
    waiting = resolve;
    if (lines.length > 0) { waiting = null; resolve(lines.shift()); }
  }).then((answer) => {
    if (!pattern.test(answer.trim())) throw new Error(`That doesn't look right for "${question}". Nothing was changed. Start again.`);
    return answer.trim();
  });
}

async function main() {
  run('gh', ['auth', 'status']);
  run('gpg', ['--version']);
  const keyFile = join(homedir(), 'unit-talk-backup-private-key.asc');
  if (existsSync(keyFile)) throw new Error(`${keyFile} already exists. A second run would make older backups need a different key. Move it to your password manager first.`);

  const reader = createInterface({ input: process.stdin });
  reader.on('line', (line) => { if (waiting) { const w = waiting; waiting = null; w(line); } else lines.push(line); });
  // Everything is asked for before anything is changed.
  const host = await ask('Supabase session pooler host (Connect > Session pooler, ends in pooler.supabase.com)', /^[a-z0-9.-]+\.pooler\.supabase\.com$/);
  const account = await ask('Cloudflare account ID', /^[0-9a-f]{32}$/);
  const bucket = await ask('R2 bucket name', /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
  const keyId = await ask('R2 access key ID', /^[0-9a-f]{32}$/);
  const secret = await ask('R2 secret access key', /^[0-9a-f]{64}$/);
  reader.close();

  run('gh', ['api', '-X', 'PUT', `repos/${REPO}/environments/${ENVIRONMENT}`, '--input', '-'], {
    input: JSON.stringify({ deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } }),
  });
  const policies = `repos/${REPO}/environments/${ENVIRONMENT}/deployment-branch-policies`;
  const branches = () => run('gh', ['api', policies, '--jq', '.branch_policies[].name']).split('\n').filter(Boolean);
  if (!branches().includes('main')) run('gh', ['api', '-X', 'POST', policies, '-f', 'name=main']);
  if (branches().join() !== 'main') throw new Error(`The ${ENVIRONMENT} environment allows branches other than main. No secret was sent.`);

  const work = mkdtempSync(join(tmpdir(), 'ut-'));
  try {
    // Run inside the folder and name it ".", which gpg accepts on Windows as well.
    const gpg = (...args) => run('gpg', ['--homedir', '.', '--batch', '--quiet', ...args], { cwd: work });
    gpg('--passphrase', '', '--quick-generate-key', 'Unit Talk business backup', 'default', 'default', 'never');
    const fingerprint = /^fpr:+([0-9A-F]{40}):/m.exec(gpg('--with-colons', '--list-keys'))?.[1];
    if (!fingerprint) throw new Error('gpg did not make a key');
    writeFileSync(keyFile, gpg('--armor', '--export-secret-keys', fingerprint), { mode: 0o600, flag: 'wx' });

    const password = randomBytes(32).toString('hex');
    const values = {
      BUSINESS_BACKUP_SOURCE_URL: `postgresql://business_backup_reader.${PROJECT}:${password}@${host}:5432/postgres?sslmode=require&connect_timeout=15&keepalives_idle=30&keepalives_interval=10&keepalives_count=3`,
      R2_ACCOUNT_ID: account, R2_BUCKET: bucket, R2_ENDPOINT: `https://${account}.r2.cloudflarestorage.com`,
      R2_ACCESS_KEY_ID: keyId, R2_SECRET_ACCESS_KEY: secret, GPG_BACKUP_KEY_ID: fingerprint,
    };
    for (const [name, value] of Object.entries(values)) run('gh', ['secret', 'set', name, '--env', ENVIRONMENT, '--repo', REPO], { input: value });
    run('gh', ['variable', 'set', 'BACKUP_GPG_PUBLIC_KEY', '--env', ENVIRONMENT, '--repo', REPO], { input: gpg('--armor', '--export', fingerprint) });

    console.log(`\n\nGitHub is ready. Two things are left:\n
1. Save this file in your password manager. Without it no backup can be read.
   Delete the file only after the restore test has passed with the saved copy:
   ${keyFile}\n
2. Run this in the Supabase SQL editor for the PRODUCTION project (it holds a one-way hash, not the password):\n
${roleSql(password)}`);
  } finally {
    spawnSync('gpgconf', ['--homedir', '.', '--kill', 'gpg-agent'], { cwd: work });
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(() => process.exit(0), (error) => { console.error(`\nERROR: ${error.message}`); process.exit(1); });
}
