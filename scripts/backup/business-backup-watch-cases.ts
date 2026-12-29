/** WORK-2026122991: the missed-backup check speaks up when it should, and only then. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const entry = (hours: number, event = 'schedule', repo = 'griff843/Unit-Talk-v2') => ({
  event,
  head_repository: { full_name: repo },
  run_started_at: new Date(Date.now() - hours * 3_600_000).toISOString().replace(/\.\d+Z/, 'Z'),
});
const hoursAgo = (hours: number) => ({ workflow_runs: [entry(hours)] });

test('it alerts on a missed backup, once per cooldown, and ages the last good run when GitHub is down', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'backup-watch-'));
  let runs: unknown = null;
  let webhookStatus = 204;
  const alerts: string[] = [];
  const server = createServer((request, response) => {
    if (request.url === '/runs') return void response.writeHead(runs ? 200 : 500).end(JSON.stringify(runs));
    let body = '';
    request.on('data', (chunk) => (body += chunk)).on('end', () => {
      if (webhookStatus === 204) alerts.push((JSON.parse(body) as { content: string }).content);
      response.writeHead(webhookStatus).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  writeFileSync(path.join(dir, 'env'), `DISCORD_OPS_WEBHOOK_URL=${base}/hook\n`);
  const run = (envFile = 'env') =>
    new Promise<number | null>((resolve) =>
      spawn('bash', [path.join(ROOT, 'deploy/monitoring/business-backup-watch.sh')], {
        env: {
          PATH: process.env['PATH'], NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1',
          MONITORING_ENV_FILE: path.join(dir, envFile), BACKUP_WATCH_STATE_DIR: dir, BACKUP_WATCH_RUNS_URL: `${base}/runs`,
        },
      }).on('close', resolve),
    );
  const setGood = (hours: number) =>
    writeFileSync(path.join(dir, 'business-backup.last-good'), String(Math.floor(Date.now() / 1000 - hours * 3600)));

  try {
    assert.equal(await run('missing'), 1, 'no webhook is an error, not silence');

    runs = { workflow_runs: [] };
    assert.equal(await run(), 0);
    assert.match(alerts.at(-1)!, /No good one is on record/);

    runs = hoursAgo(5);
    await run();
    assert.equal(alerts.length, 1, 'a recent backup is quiet');

    runs = null;
    await run();
    assert.equal(alerts.length, 1, 'GitHub down while the last good run is recent is quiet');

    setGood(40);
    webhookStatus = 500;
    assert.notEqual(await run(), 0);
    webhookStatus = 204;
    await run();
    assert.equal(alerts.length, 2, 'a failed alert is retried');
    assert.match(alerts[1]!, /40 hours ago\. GitHub could not be read/);
    await run();
    assert.equal(alerts.length, 2, 'the cooldown holds');

    runs = hoursAgo(31);
    rmSync(path.join(dir, 'business-backup.last-alert'));
    await run();
    assert.match(alerts.at(-1)!, /31 hours ago/);

    setGood(50);
    rmSync(path.join(dir, 'business-backup.last-alert'));
    runs = { workflow_runs: [entry(1, 'pull_request', 'someone/Unit-Talk-v2'), entry(1, 'schedule', 'someone/Unit-Talk-v2'), entry(40)] };
    await run();
    assert.match(alerts.at(-1)!, /40 hours ago/, "a fork's run is not a backup");

    rmSync(path.join(dir, 'business-backup.last-alert'));
    rmSync(path.join(dir, 'business-backup.last-good'));
    mkdirSync(path.join(dir, 'business-backup.last-good'));
    runs = hoursAgo(33);
    await run();
    assert.match(alerts.at(-1)!, /33 hours ago/, 'it still alerts when it cannot save its state');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the monitoring deploy installs it and schedules it', () => {
  const deploy = readFileSync(path.join(ROOT, '.github/workflows/deploy-monitoring.yml'), 'utf8');
  assert.match(deploy, /scp deploy\/monitoring\/business-backup-watch\.sh/);
  assert.match(deploy, /printf '25 \* \* \* \* \$\{SCRIPTS_PATH\}\/business-backup-watch\.sh/);
});
