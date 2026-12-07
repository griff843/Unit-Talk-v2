/**
 * WORK-2026120704 — resolve the upgrade leg's baseline: the SHA actually running in
 * production, i.e. the latest successful production promotion of deploy.yml.
 *
 * A release tag is not good enough (owner review on #1883): the newest `release-*`
 * tag was 1bb041a while production ran a6c561b5. Same migration tree, different
 * release code, and the upgrade leg populates the DB with that code.
 *
 * Fail-closed: no token, an API error, or no qualifying run exits non-zero. Reads
 * only GitHub Actions metadata with the job's GITHUB_TOKEN (actions: read); it holds
 * no deployment secret and touches no database.
 *
 *   tsx scripts/ci/ephemeral-db/production-baseline.ts --out <file.json>
 *   writes {sha, run_id, run_url, run_created_at} and, in Actions, GITHUB_OUTPUT keys.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEPLOY_WORKFLOW = 'deploy.yml';
export const PROMOTE_JOB = 'Promote production';

export interface DeployRun {
  id: number;
  head_sha: string;
  created_at: string;
  conclusion: string | null;
  html_url: string;
}

export interface ProductionBaseline {
  sha: string;
  run_id: number;
  run_url: string;
  run_created_at: string;
}

/**
 * Newest deploy run whose whole run succeeded AND whose "Promote production" job
 * succeeded. A run whose promotion succeeded but whose later smoke failed is not
 * trusted as what production runs (it may have been rolled back).
 */
export function selectProductionBaseline(runs: DeployRun[], promoteConclusion: (runId: number) => string | null): ProductionBaseline | null {
  const ordered = [...runs].sort((a, b) => b.created_at.localeCompare(a.created_at));
  for (const run of ordered) {
    if (run.conclusion !== 'success') continue;
    if (!/^[0-9a-f]{40}$/u.test(run.head_sha)) continue;
    if (promoteConclusion(run.id) !== 'success') continue;
    return { sha: run.head_sha, run_id: run.id, run_url: run.html_url, run_created_at: run.created_at };
  }
  return null;
}

async function gh<T>(url: string, token: string): Promise<T> {
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } });
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${url}`);
  return (await res.json()) as T;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const out = outIdx >= 0 ? args[outIdx + 1] : undefined;
  const token = process.env['GITHUB_TOKEN'];
  const repo = process.env['GITHUB_REPOSITORY'];
  const api = process.env['GITHUB_API_URL'] ?? 'https://api.github.com';
  if (!token || !repo) throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY are required (fail-closed)');
  const { workflow_runs: runs } = await gh<{ workflow_runs: DeployRun[] }>(
    `${api}/repos/${repo}/actions/workflows/${DEPLOY_WORKFLOW}/runs?status=success&per_page=30`, token);
  const promote = new Map<number, string | null>();
  for (const run of [...runs].sort((a, b) => b.created_at.localeCompare(a.created_at))) {
    const { jobs } = await gh<{ jobs: Array<{ name: string; conclusion: string | null }> }>(
      `${api}/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`, token);
    promote.set(run.id, jobs.find((j) => j.name === PROMOTE_JOB)?.conclusion ?? null);
    if (promote.get(run.id) === 'success') break;
  }
  const baseline = selectProductionBaseline(runs, (id) => promote.get(id) ?? null);
  if (!baseline) throw new Error(`no successful "${PROMOTE_JOB}" run of ${DEPLOY_WORKFLOW} found (fail-closed)`);
  console.log(`production baseline: ${baseline.sha} from deploy run ${baseline.run_id} (${baseline.run_created_at})`);
  if (out) {
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(baseline, null, 2)}\n`);
  }
  if (process.env['GITHUB_OUTPUT']) {
    appendFileSync(process.env['GITHUB_OUTPUT'], `sha=${baseline.sha}\nrun_id=${baseline.run_id}\nrun_url=${baseline.run_url}\nrun_created_at=${baseline.run_created_at}\n`);
  }
}

const invoked = process.argv[1];
if (invoked && path.resolve(invoked) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(`::error title=production baseline::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
