// WORK-2026121532: may this push to main skip the shared staging DB proof?
//
// post-merge-lane-close.yml pushes one commit per closed lane. It changes only
// that lane's records, yet it used to hold the single staging-ci-db slot for
// about 35 minutes. Only that exact shape may skip. Any doubt, unreadable state
// or unexpected file means "no", and the full proof runs.
//
// A merged PR never qualifies, even when its diff holds only lane or proof files
// (WORK-2026100701): the merge SHA still owes its own staging receipt.
//
// A closed lane does not mean its proof passed: a lane can close while its
// product commit's proof was cancelled or is still running. So the skip also needs
// both checks green on that product commit, read from GitHub.
//
// ci.yml runs this twice: to decide whether the proof job runs, and again inside
// `verify` (--require), which accepts a skipped proof only on its own answer.
// No dependencies, so it runs before `pnpm install`.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const SHA = /^[0-9a-f]{40}$/u;
const ISSUE = '([A-Z][A-Z0-9]*-[0-9]+)';
const MANIFEST = new RegExp(`^docs/06_status/lanes/${ISSUE}\\.json$`, 'u');
const SYNC = new RegExp(`^\\.ops/sync/${ISSUE}\\.yml$`, 'u');
const PROOF = new RegExp(`^docs/06_status/proof/${ISSUE}/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\\.(?:md|json)$`, 'u');
const REGULAR_FILE = new Set(['100644', '100755']);
const ABSENT = '000000';
/** GitHub makes every PR merge itself, so it is the committer. The close job is not. */
const PR_MERGE_COMMITTER = 'noreply@github.com';
export const REQUIRED_CHECKS = ['Writable DB proof (staging only)', 'verify'];

const full = (reason) => ({ skip: false, reason, issue: null, productSha: null });

/** `git diff --raw -z --no-renames` output: a rename is a deletion plus an addition. */
export function parseRawDiff(raw) {
  const fields = raw.split('\0');
  if (fields.pop() !== '') throw new Error('truncated diff output');
  if (fields.length % 2 !== 0) throw new Error('unpaired diff output');
  const entries = [];
  for (let i = 0; i < fields.length; i += 2) {
    const match = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([AMDT])$/u.exec(fields[i]);
    if (!match || !fields[i + 1]) throw new Error('unrecognised diff entry');
    entries.push({ oldMode: match[1], newMode: match[2], status: match[3], path: fields[i + 1] });
  }
  return entries;
}

/** Pure path rule. Returns the one lane the files belong to, or the reason they do not qualify. */
export function classifyEntries(entries) {
  if (entries.length === 0) return { issue: null, reason: 'the push changes no file' };
  const issues = new Set();
  let manifest = null;
  for (const entry of entries) {
    const match = MANIFEST.exec(entry.path) ?? SYNC.exec(entry.path) ?? PROOF.exec(entry.path);
    if (!match) return { issue: null, reason: `${JSON.stringify(entry.path)} is not a lane record` };
    for (const mode of [entry.oldMode, entry.newMode]) {
      if (mode !== ABSENT && !REGULAR_FILE.has(mode)) {
        return { issue: null, reason: `${JSON.stringify(entry.path)} is not a regular file` };
      }
    }
    issues.add(match[1]);
    if (MANIFEST.test(entry.path)) manifest = entry;
  }
  if (issues.size !== 1) return { issue: null, reason: 'the files belong to more than one lane' };
  if (!manifest || manifest.newMode === ABSENT) return { issue: null, reason: 'no lane manifest is closed by this push' };
  return { issue: [...issues][0], reason: null };
}

function defaultGit(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Git facts only. `decide` adds the product commit's own proof. */
export function evaluatePush({ before, after, forced }, git = defaultGit) {
  try {
    if (!SHA.test(before ?? '') || /^0+$/u.test(before)) return full('the push has no usable "before" commit');
    if (!SHA.test(after ?? '') || /^0+$/u.test(after)) return full('the push has no usable "after" commit');
    if (forced !== 'false') return full('the push is forced, or that could not be read');

    // Exactly one ordinary commit on top of `before`, so before..after is the whole push.
    const parents = git(['rev-list', '--parents', '-n', '1', after]).trim().split(' ');
    if (parents.length !== 2 || parents[0] !== after || parents[1] !== before) {
      return full('the push is not exactly one commit on top of "before"');
    }

    const raw = git(['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', before, after]);
    const { issue, reason } = classifyEntries(parseRawDiff(raw));
    if (!issue) return full(reason);

    const committer = git(['show', '-s', '--format=%ce', after]).trim();
    if (!committer || committer === PR_MERGE_COMMITTER) return full('the commit is a pull request merge');

    const file = `docs/06_status/lanes/${issue}.json`;
    const earlier = JSON.parse(git(['show', `${before}:${file}`])); // throws when there was none
    if (!earlier.status || earlier.status === 'done') return full(`lane ${issue} was not open before this push`);
    const manifest = JSON.parse(git(['show', `${after}:${file}`]));
    if (manifest.issue_id !== issue) return full('the manifest names another lane');
    if (manifest.status !== 'done') return full(`lane ${issue} is ${JSON.stringify(manifest.status)}, not done`);
    const productSha = manifest.commit_sha;
    if (!SHA.test(productSha ?? '')) return full(`lane ${issue} records no product commit`);
    git(['merge-base', '--is-ancestor', productSha, before]); // throws when it is not
    return { skip: true, reason: 'lane records only', issue, productSha };
  } catch (error) {
    return full(`the push could not be read: ${String(error?.message ?? error).split('\n')[0]}`);
  }
}

/** Why these check runs do not prove `sha`, or null when they do. */
export function checkProblem(name, sha, body) {
  const runs = body?.check_runs;
  if (!Array.isArray(runs) || body.total_count !== runs.length) return `"${name}" on ${sha} could not be read in full`;
  if (runs.length === 0) return `"${name}" never ran on ${sha}`;
  for (const run of runs) {
    if (run.name !== name || run.head_sha !== sha || run.app?.slug !== 'github-actions') return `"${name}" on ${sha} is not a CI result`;
    if (run.status !== 'completed' || run.conclusion !== 'success') return `"${name}" on ${sha} is ${run.conclusion ?? run.status}, not success`;
  }
  return null;
}

async function defaultReadChecks(name, sha, env) {
  const url = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/commits/${sha}/check-runs?filter=latest&per_page=100&check_name=${encodeURIComponent(name)}`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${env.GITHUB_TOKEN}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
      return await response.json();
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise((done) => setTimeout(done, attempt * 2_000));
    }
  }
}

export async function decide(push, { git = defaultGit, readChecks = defaultReadChecks, env = process.env } = {}) {
  const result = evaluatePush(push, git);
  if (!result.skip) return result;
  try {
    for (const name of REQUIRED_CHECKS) {
      const problem = checkProblem(name, result.productSha, await readChecks(name, result.productSha, env));
      if (problem) return full(problem);
    }
    return result;
  } catch (error) {
    return full(`the checks on product commit ${result.productSha} could not be read: ${String(error?.message ?? error).split('\n')[0]}`);
  }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const result = await decide({ before: env.PUSH_BEFORE, after: env.PUSH_AFTER, forced: env.PUSH_FORCED }, { env });
  const text = result.skip
    ? `Staging DB proof skipped: lane records only. It closes ${result.issue}; the proof passed on product commit ${result.productSha}.`
    : `Staging DB proof required: ${result.reason}.`;
  console.log(text);
  if (argv.includes('--require') && !result.skip) {
    console.error('::error::the staging DB proof was skipped, but this push does not qualify; failing closed.');
    return 1;
  }
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `skip=${result.skip}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
