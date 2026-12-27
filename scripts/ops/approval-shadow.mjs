// Shadow stage of the new merge approval rules (merge-approval.cjs). It decides nothing.
// For open and recently merged PRs, compares the live Merge Gate result with what the new rules would say.
// Read-only: `gh api` GET requests, and a report on stdout.
//
//   node scripts/ops/approval-shadow.mjs [merged PR count, default 60] [--json]
//
// It reads comments as they are now. PRs merged under the live rules were never asked for a separate
// review, so many of them are refused here; that is a difference in rules, not an error. The result
// that would matter is `newly_allowed`: a PR the live gate refuses and the new rules would let through.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const { evaluateMergeApproval } = createRequire(import.meta.url)('./merge-approval.cjs');
const REPO = 'repos/griff843/unit-talk-v2';
const OWNERS = new Set(['griff843']);

/** What the new rules would do with a PR, next to what the live gate did. */
export function compareDecision(tier, live, decision) {
  // The switch proves an approval carried over a sync with main inside Merge Gate. Here only the live
  // gate's own answer can stand for that.
  const carried = decision.ownerVerdict.onlyStale && live === 'success';
  const byOwner = tier === 'T1' && !decision.ownerRefusal && (decision.ownerVerdict.valid || carried);
  const allowed = decision.satisfied || byOwner;
  return {
    live,
    next: allowed ? 'allow' : 'refuse',
    basis: decision.satisfied ? decision.basis : byOwner ? (carried ? 'owner_verdict_carried' : 'owner_verdict') : null,
    newly_allowed: allowed && live !== 'success',
    newly_refused: !allowed && live === 'success',
    why: allowed ? [] : decision.errors,
  };
}

const api = (path) =>
  JSON.parse(execFileSync('gh', ['api', `${REPO}/${path}`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }));

function list(path) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const got = api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    all.push(...got);
    if (got.length < 100) return all;
  }
}

function recentlyMerged(count) {
  const merged = [];
  for (let page = 1; merged.length < count; page += 1) {
    const got = api(`pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=${page}`);
    if (got.length === 0) break;
    merged.push(...got.filter((pull) => pull.merged_at));
  }
  return merged.slice(0, count);
}

function shadow({ number }) {
  const pull = api(`pulls/${number}`);
  const tier = pull.labels.map((label) => /^tier:(T[123])$/iu.exec(label.name)?.[1]?.toUpperCase()).find(Boolean);
  const issueId = /(?<![a-z0-9])(?:utv2|uni|work)-\d+(?![a-z0-9])/iu.exec(pull.head.ref)?.[0].toUpperCase();
  const row = { number, state: pull.merged_at ? 'merged' : 'open', tier: tier ?? null };
  if (!tier || !issueId) return { ...row, skipped: 'no tier label or work id' };
  const runs = api(`commits/${pull.head.sha}/check-runs?check_name=Merge%20Gate&per_page=100`).check_runs;
  const live = runs.sort((a, b) => a.id - b.id).at(-1)?.conclusion ?? 'none';
  const decision = evaluateMergeApproval({
    issueId,
    tier,
    prNumber: number,
    headSha: pull.head.sha,
    p0Required: false,
    authorizedReviewers: OWNERS,
    pull,
    files: list(`pulls/${number}/files`),
    commits: list(`pulls/${number}/commits`),
    comments: list(`issues/${number}/comments`),
    reviews: list(`pulls/${number}/reviews`),
  });
  return { ...row, ...compareDecision(tier, live, decision) };
}

function report(rows) {
  const judged = rows.filter((row) => !row.skipped);
  const lines = [
    '## Shadow result of the new merge approval rules',
    '',
    `PRs judged: ${judged.length}. Skipped, no tier label or work id: ${rows.length - judged.length}.`,
    `Refused by the live gate but allowed by the new rules: ${judged.filter((row) => row.newly_allowed).length}.`,
    '',
    '| PR | State | Tier | Live gate | New rules | Why |',
    '|---|---|---|---|---|---|',
    ...judged
      .filter((row) => row.newly_allowed || row.newly_refused)
      .map((row) => `| #${row.number} | ${row.state} | ${row.tier} | ${row.live} | ${row.next} | ${(row.basis ?? row.why.join(' ')).replaceAll('|', '/')} |`),
  ];
  return lines.join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const count = Number(process.argv.slice(2).find((arg) => /^\d+$/u.test(arg)) ?? 60);
  const rows = [...list('pulls?state=open&base=main'), ...recentlyMerged(count)].map(shadow);
  console.log(process.argv.includes('--json') ? JSON.stringify(rows, null, 2) : report(rows));
}
