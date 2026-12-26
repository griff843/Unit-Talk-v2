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
 *   writes {sha, run_id, run_url, run_created_at, promoted_at} and, in Actions, GITHUB_OUTPUT keys.
 *
 * Ordering is by PROMOTION time (completed_at of the run's latest-attempt "Promote
 * production" job), not run creation time: re-running an older deploy after a newer one
 * makes the older SHA what production runs while its run keeps the older created_at
 * (Codex 4833953228).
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
  promoted_at: string;
}

/** The run's latest-attempt "Promote production" job: its conclusion and completion time. */
export interface PromoteJob {
  conclusion: string | null;
  completed_at: string | null;
}

/**
 * The deploy run whose successful "Promote production" job COMPLETED most recently,
 * among runs whose whole run succeeded. A run whose promotion succeeded but whose later
 * smoke failed is not trusted as what production runs (it may have been rolled back).
 * A successful promotion without a completion time cannot be ordered and is skipped.
 */
export function selectProductionBaseline(runs: DeployRun[], promoteJob: (runId: number) => PromoteJob | null): ProductionBaseline | null {
  let best: ProductionBaseline | null = null;
  for (const run of runs) {
    if (run.conclusion !== 'success') continue;
    if (!/^[0-9a-f]{40}$/u.test(run.head_sha)) continue;
    const job = promoteJob(run.id);
    if (job?.conclusion !== 'success' || !job.completed_at) continue;
    if (best && Date.parse(job.completed_at) <= Date.parse(best.promoted_at)) continue;
    best = { sha: run.head_sha, run_id: run.id, run_url: run.html_url, run_created_at: run.created_at, promoted_at: job.completed_at };
  }
  return best;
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
  // Every listed run is inspected: an older run re-run later can hold the newest promotion,
  // so no early stop on the first success. filter=latest is the run's latest attempt.
  // Read together: one at a time took about 20 seconds of every upgrade leg. Any failed read rejects.
  const promote = new Map(await Promise.all(runs.map(async (run): Promise<[number, PromoteJob | null]> => {
    const { jobs } = await gh<{ jobs: Array<{ name: string; conclusion: string | null; completed_at: string | null }> }>(
      `${api}/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`, token);
    const job = jobs.find((j) => j.name === PROMOTE_JOB);
    return [run.id, job ? { conclusion: job.conclusion, completed_at: job.completed_at } : null];
  })));
  const baseline = selectProductionBaseline(runs, (id) => promote.get(id) ?? null);
  if (!baseline) throw new Error(`no successful "${PROMOTE_JOB}" run of ${DEPLOY_WORKFLOW} found (fail-closed)`);
  console.log(`production baseline: ${baseline.sha} from deploy run ${baseline.run_id} (promoted ${baseline.promoted_at}, run created ${baseline.run_created_at})`);
  if (out) {
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(baseline, null, 2)}\n`);
  }
  if (process.env['GITHUB_OUTPUT']) {
    appendFileSync(process.env['GITHUB_OUTPUT'], `sha=${baseline.sha}\nrun_id=${baseline.run_id}\nrun_url=${baseline.run_url}\nrun_created_at=${baseline.run_created_at}\npromoted_at=${baseline.promoted_at}\n`);
  }
}

const invoked = process.argv[1];
if (invoked && path.resolve(invoked) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(`::error title=production baseline::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
