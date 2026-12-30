// Install at .github/scripts/independent-review.mjs. See independent-review.yml.
import { execFileSync } from 'node:child_process';
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const REVIEWER = 'chatgpt-codex-connector';
const SUMMARY = '<!-- codex-pull-request-review-summary -->';
const STATE = /<!-- codex-review-state:v1 (\{.*?\}) -->/su;
const isReviewer = (actor) => actor?.__typename === 'Bot' && actor.login.replace(/\[bot\]$/u, '') === REVIEWER;

/** Which paths have an owner in CODEOWNERS text: the last matching line wins, and no name means no owner. */
export function owned(codeowners, paths) {
  const rules = codeowners.split('\n').map((line) => line.split('#')[0].trim().split(/\s+/u)).filter(([pattern]) => pattern).map(([pattern, ...names]) => {
    if (/[[\]!\\?]/u.test(pattern)) throw new Error(`unsupported CODEOWNERS pattern: ${pattern}`);
    const body = pattern.replace(/^\/|\/$/gu, '').replace(/\*\*\/|\*\*|\*|[^*]+/gu, (part) =>
      ({ '**/': '(?:[^/]+/)*', '**': '.*', '*': '[^/]*' })[part] ?? part.replace(/[.+^${}()|]/gu, '\\$&'));
    const anywhere = pattern.replace(/\/$/u, '').includes('/') ? '' : '(?:.*/)?';
    return [new RegExp(`^${anywhere}${body}${pattern.endsWith('/') ? '/.*' : '(?:/.*)?'}$`, 'su'), names];
  });
  return paths.filter((path) => rules.findLast(([pattern]) => pattern.test(path))?.[1].length);
}

/**
 * GitHub lets the owner's own changes to owned paths through without an approval. While agents
 * share the owner's account that would skip the owner, so such a change also needs the comment
 * "/approve <full commit id>" from that account. It stops accidents, not an agent that posts the
 * comment itself: only a separate account for agents does that.
 */
export function approve(pr, owner, paths, verdict) {
  if (verdict.conclusion !== 'success' || !paths.length || (pr.author && pr.author.login !== owner)) return verdict;
  if (said(pr, owner, 'approve')) return { conclusion: 'success', reason: `${verdict.reason}, and the owner approved it` };
  return { conclusion: 'waiting', reason: `The owner decides on ${paths[0]}${paths.length > 1 ? ` and ${paths.length - 1} more` : ''}` };
}

/** The owner's comment naming this exact commit, which nobody else has edited. */
const said = (pr, owner, word) => pr.comments.nodes.some((c) =>
  c.author?.__typename === 'User' && c.author.login === owner && c.body.trim() === `/${word} ${pr.headRefOid}` &&
  (!(c.lastEditedAt || c.editor) || c.editor?.login === owner));

/**
 * `pr` is GitHub's GraphQL PullRequest. Returns { conclusion, reason }, where
 * conclusion is 'success', 'failure', or 'waiting' for a finished review of this commit.
 */
export function judge(pr, owner) {
  const wait = (reason) => ({ conclusion: 'waiting', reason });
  const fail = (reason) => ({ conclusion: 'failure', reason });
  if (pr.comments.pageInfo.hasPreviousPage)
    return fail('too many comments to check them all');
  const comment = pr.comments.nodes.filter((c) => isReviewer(c.author) && c.body.startsWith(SUMMARY)).at(-1);
  if (!comment) return wait('Codex has not reviewed this pull request');
  // Anyone who can push can edit this comment, and it would still show Codex as its author.
  if ((comment.lastEditedAt || comment.editor) && !isReviewer(comment.editor)) return fail('someone else edited the review');
  let state;
  try {
    state = JSON.parse(STATE.exec(comment.body)[1]);
  } catch {
    return fail('the review could not be read');
  }
  const { code_review: code, security_review: security } = state;
  if (code?.commit_sha !== pr.headRefOid) return wait('the review is for another commit');
  if (code.status !== 'completed') return wait('Codex is reviewing this commit');
  // A security review is optional. One of this commit counts too; an older one is not about
  // this code, and its open comments still block through conversation resolution.
  const current = security?.status && (!security.commit_sha || security.commit_sha === pr.headRefOid);
  if (current && security.status !== 'completed') return wait('Codex is reviewing the security of this commit');
  const reviews = [code, ...(current ? [security] : [])];
  if (reviews.some((r) => typeof r.has_any_findings !== 'boolean')) return fail('the review could not be read');
  if (!reviews.some((r) => r.has_any_findings)) return { conclusion: 'success', reason: 'Codex reviewed this commit and found nothing' };

  // Findings on this commit: fix them and get a new review. Resolving comments does not count,
  // because the author can do that. An owner who did not write the change may accept this exact
  // commit instead, with a comment nobody else has edited.
  const accepted = pr.author && pr.author.login !== owner && said(pr, owner, 'accept');
  if (accepted) return { conclusion: 'success', reason: 'Codex reviewed this commit and the owner accepted its findings' };
  return fail('Codex found problems in this commit');
}

const QUERY = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){
  headRefOid changedFiles author{login}
  comments(last:100){pageInfo{hasPreviousPage} nodes{body lastEditedAt author{__typename login} editor{__typename login}}}
}}}`;

const b64 = (value) => Buffer.from(value).toString('base64url');

export function appToken(id, key, now = Math.floor(Date.now() / 1000)) {
  const head = `${b64('{"alg":"RS256","typ":"JWT"}')}.${b64(JSON.stringify({ iat: now - 60, exp: now + 300, iss: id }))}`;
  return `${head}.${createSign('RSA-SHA256').update(head).sign(key, 'base64url')}`;
}

async function asGate(path, token, method, body) {
  const res = await fetch(`https://api.github.com/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'review-gate' },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`);
  return res.json();
}

async function main() {
  const { PR, GITHUB_REPOSITORY: repo, GATE_APP_ID: id, GATE_APP_KEY: key } = process.env;
  const [owner, name] = repo.split('/');
  const out = execFileSync('gh', ['api', 'graphql', '-f', `query=${QUERY}`, '-f', `o=${owner}`, '-f', `r=${name}`, '-F', `n=${Number(PR)}`], { encoding: 'utf8' });
  const pr = JSON.parse(out).data.repository.pullRequest;
  // One JSON pair per line. A moved file counts at both its old and its new path.
  const files = execFileSync('gh', ['api', '--paginate', `repos/${repo}/pulls/${Number(PR)}/files?per_page=100`, '--jq', '.[]|[.filename,.previous_filename]|tojson'],
    { encoding: 'utf8', maxBuffer: 1 << 26 }).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const { conclusion, reason } = files.length === pr.changedFiles
    ? approve(pr, owner, owned(readFileSync('.github/CODEOWNERS', 'utf8'), files.flat().filter(Boolean)), judge(pr, owner))
    : { conclusion: 'failure', reason: 'could not list every changed file' };
  console.log(`${pr.headRefOid}: ${conclusion}: ${reason}`);
  // Always publish, so an earlier green check never outlives what it was based on.
  const jwt = appToken(id, key);
  const { id: installation } = await asGate(`repos/${repo}/installation`, jwt, 'GET');
  const { token } = await asGate(`app/installations/${installation}/access_tokens`, jwt, 'POST', {
    repositories: [name],
    permissions: { checks: 'write' },
  });
  await asGate(`repos/${repo}/check-runs`, token, 'POST', {
    name: 'independent-review',
    head_sha: pr.headRefOid,
    ...(conclusion === 'waiting' ? { status: 'in_progress' } : { status: 'completed', conclusion }),
    output: { title: reason, summary: reason },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
