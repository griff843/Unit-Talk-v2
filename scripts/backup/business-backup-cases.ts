/**
 * WORK-2026122991: how the business backup is wired. What it actually does is proved by
 * business-backup-drill.sh, which needs Docker and so is run by hand, not here.
 */
import assert from 'node:assert/strict';
import { createHash, createHmac, pbkdf2Sync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

import { roleSql, scramVerifier } from './business-backup-setup.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
const source = read('.github/workflows/business-backup.yml');
const workflow = parse(source) as {
  on: Record<string, unknown>;
  permissions: unknown;
  jobs: Record<string, { environment?: string; steps: Array<{ name?: string; uses?: string; run?: string; env?: Record<string, string> }> }>;
};

test('it runs daily or by hand, never for a pull request, and only from main', () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ['schedule', 'workflow_dispatch']);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(workflow.jobs), ['backup']);
  const job = workflow.jobs['backup']!;
  assert.equal(job.environment, 'business-backup');
  assert.match(job.steps[0]!.run ?? '', /refs\/heads\/main/);
  assert.equal(job.steps[0]!.uses, undefined);
});

test('nothing is uploaded before the restore has been proved, and nothing is kept in GitHub', () => {
  const steps = workflow.jobs['backup']!.steps;
  const proof = steps.findIndex((step) => step.run?.includes('business-backup.sh'));
  const upload = steps.findIndex((step) => step.run?.includes('r2-backup.sh'));
  assert.ok(proof > 0 && upload > proof);
  assert.doesNotMatch(source, /upload-artifact|continue-on-error|SHOW_ERRORS/);
  const backup = read('scripts/backup/business-backup.sh');
  assert.ok(backup.indexOf('business-restore.sh" "$W/unproven.sql.gz" --throwaway') < backup.indexOf('mv "$W/unproven.sql.gz"'));
});

test('the production login and the storage key never share a step', () => {
  for (const step of workflow.jobs['backup']!.steps) {
    const names = Object.values(step.env ?? {}).join(' ');
    assert.ok(!(names.includes('BUSINESS_BACKUP_SOURCE_URL') && names.includes('R2_SECRET_ACCESS_KEY')), step.name);
  }
});

test('the SQL the owner runs holds a valid one-way hash and never the password', () => {
  const sql = roleSql('correct horse');
  assert.ok(!sql.includes('correct horse') && !sql.includes('__VERIFIER__'));
  assert.doesNotMatch(sql, /grant (?!pg_read_all_data )/i);
  const salt = Buffer.from('0123456789abcdef');
  const salted = pbkdf2Sync('pw', salt, 4096, 32, 'sha256');
  const stored = createHash('sha256').update(createHmac('sha256', salted).update('Client Key').digest()).digest('base64');
  assert.ok(scramVerifier('pw', salt).startsWith(`SCRAM-SHA-256$4096:${salt.toString('base64')}$${stored}:`));
});
