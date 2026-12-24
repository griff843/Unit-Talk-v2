// One-time SportsGameOdds connectivity proof: account usage once, then leagues once.
//
// Two routes, one attempt between them:
//   local   reads only SGO_API_KEY from ~/code/Unit-Talk-v2/local.env and prints the full
//           sanitized receipt.
//   hosted  (SGO_PROOF_ROUTE=hosted) reads only SGO_TRIAL_API_KEY from the environment. Its log
//           is public, so it prints the outcome and never the account's limits.
//
// Before any request, the run creates a claim on GitHub that only one run can ever create. An
// interrupted run keeps its claim, so nothing is requested twice. No redirects, no retries, no
// odds, no database, and never the key, account details or a response body.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ORIGIN = 'https://api.sportsgameodds.com';
const HOSTED = process.env.SGO_PROOF_ROUTE === 'hosted';
const CHECKOUT = HOSTED ? process.cwd() : path.join(os.homedir(), 'code', 'Unit-Talk-v2');
const ENV_FILE = path.join(CHECKOUT, 'local.env');
const RECEIPT = HOSTED ? null : path.join(os.homedir(), 'sgo-connectivity-receipt.json');
// Outside refs/heads and refs/tags, so creating one starts no workflow.
const CLAIM_REF = 'refs/sgo-proof/claim-1';
const OUTCOME_REF = 'refs/sgo-proof/outcome-1';
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
// Anything here would mean the trial shares a process with production or delivery.
const FORBIDDEN = /^(SGO_API_KEY|SGO_API_KEYS|SGO_API_KEY_FALLBACK|UT_SGO_API_KEY|SUPABASE_|DATABASE_URL|DISCORD_|ODDS_API_)/;
/** The high estimate for one NBA roster read, from `cli.ts estimate`. */
const NBA_ROSTER_OBJECTS = 780;
const WANTED = ['MLB', 'NBA', 'NFL', 'NHL'];
const TIMEOUT_MS = 20_000;
// The object cost of /leagues is not documented. One per league is assumed, with room to spare.
const MIN_OBJECTS_LEFT = 250;
const INTERVALS = ['per-second', 'per-minute', 'per-hour', 'per-day', 'per-month'];
// SGO documents both spellings: `maxRequestsPerInterval` and `max-requests`.
const FIELDS = {
  maxRequests: ['maxRequestsPerInterval', 'max-requests'],
  usedRequests: ['currentIntervalRequests', 'current-requests'],
  maxObjects: ['maxEntitiesPerInterval', 'max-entities'],
  usedObjects: ['currentIntervalEntities', 'current-entities'],
};

const receipt = { startedAt: new Date().toISOString(), result: 'started', usage: null, leagues: null };

let claimed = false;

/** Enough to act on, and safe in a public log or commit. It holds no limit and no account detail. */
function publicOutcome() {
  const month = receipt.usage?.limits?.['per-month']?.objectsLeft;
  const listed = receipt.leagues?.enabledIds;
  return {
    route: HOSTED ? 'hosted' : 'local',
    startedAt: receipt.startedAt,
    result: receipt.result,
    usageStatus: receipt.usage?.status ?? null,
    leaguesStatus: receipt.leagues?.status ?? null,
    leaguesListed: receipt.leagues?.count ?? null,
    ourLeaguesListed: listed ? WANTED.filter((id) => listed.includes(id)) : null,
    roomForNbaRosterRead: month === undefined || month === 'unknown' ? null : enough(month, NBA_ROSTER_OBJECTS),
  };
}

function finish(result) {
  receipt.result = result;
  const outcome = publicOutcome();
  const shown = HOSTED ? outcome : receipt;
  if (claimed) {
    if (RECEIPT) fs.writeFileSync(RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
    try {
      pushNew(OUTCOME_REF, JSON.stringify(outcome));
    } catch {
      shown.note = 'the outcome could not be saved on GitHub; the claim still stands';
    }
  }
  console.log(JSON.stringify(shown, null, 2));
  process.exit(result === 'ok' ? 0 : 1);
}

function git(args, input) {
  return execFileSync('git', ['-C', CHECKOUT, ...args], {
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 60_000,
    env: {
      ...process.env,
      SGO_TRIAL_API_KEY: '',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'sgo-proof', GIT_AUTHOR_EMAIL: 'sgo-proof@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'sgo-proof', GIT_COMMITTER_EMAIL: 'sgo-proof@users.noreply.github.com',
    },
  }).trim();
}

/** Creates a ref on GitHub, or throws if it already exists. The empty lease means "must be new". */
function pushNew(ref, message) {
  git(['hash-object', '-w', '-t', 'tree', '--stdin'], '');
  const commit = git(['commit-tree', EMPTY_TREE, '-F', '-'], message);
  git(['push', '--quiet', `--force-with-lease=${ref}:`, 'origin', `${commit}:${ref}`]);
}

function claimAttempt() {
  // A fixed reason only: Git's own message can name the remote and its credentials.
  try {
    if (git(['ls-remote', 'origin', CLAIM_REF])) {
      return finish('blocked: this one-time check was already claimed by an earlier run, here or on the other route');
    }
  } catch {
    return finish('blocked: GitHub could not be reached to check for an earlier run');
  }
  try {
    pushNew(CLAIM_REF, JSON.stringify({ route: HOSTED ? 'hosted' : 'local', at: receipt.startedAt, id: randomUUID() }));
  } catch {
    return finish('blocked: the one-time claim could not be created, because another run got there first or this checkout may not push');
  }
  claimed = true;
}

function readHostedKey() {
  const mixed = Object.keys(process.env).filter((name) => FORBIDDEN.test(name) && process.env[name]);
  if (mixed.length > 0) return finish(`blocked: ${mixed.sort().join(', ')} must not be set for the trial check`);
  const key = process.env.SGO_TRIAL_API_KEY?.trim();
  if (!key) return finish('blocked: SGO_TRIAL_API_KEY is not set in the sgo-trial environment');
  return usable(key, 'SGO_TRIAL_API_KEY');
}

function usable(key, name) {
  // A bad character would otherwise surface, key included, in a fetch error message.
  return /^[A-Za-z0-9._-]+$/.test(key) ? key : finish(`blocked: ${name} has quotes, spaces or other unexpected characters`);
}

function readLocalKey() {
  let text;
  try {
    text = fs.readFileSync(ENV_FILE, 'utf8');
  } catch (error) {
    return finish(`blocked: local.env not readable (${error.code ?? 'unknown'})`);
  }
  // Same rule as packages/config: the last SGO_API_KEY line wins.
  const values = text.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*SGO_API_KEY\s*=(.*)$/.exec(line);
    return match ? [match[1].trim()] : [];
  });
  const key = values.at(-1);
  if (!key) return finish('blocked: SGO_API_KEY is missing or empty in local.env');
  return usable(key, 'SGO_API_KEY');
}

async function getOnce(pathname, key) {
  const begun = performance.now();
  const entry = { status: null, ms: null, at: new Date().toISOString() };
  let body = null;
  try {
    const response = await fetch(`${ORIGIN}${pathname}`, {
      headers: { accept: 'application/json', 'x-api-key': key },
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    entry.status = response.status;
    const text = await response.text();
    try {
      body = JSON.parse(text);
    } catch {
      entry.problem = 'answer was not JSON';
    }
  } catch (error) {
    // Codes only: a message can repeat request details.
    entry.problem = String(error?.cause?.code ?? error?.name ?? 'unknown');
  }
  entry.ms = Math.round(performance.now() - begun);
  return { entry, body };
}

/** A number, 'unlimited', or 'unknown'. Nothing else from the response is passed on. */
function limit(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return value === 'unlimited' ? 'unlimited' : 'unknown';
}

function remaining(max, used) {
  if (max === 'unlimited') return 'unlimited';
  return typeof max === 'number' && typeof used === 'number' ? max - used : 'unknown';
}

const pick = (row, names) => names.map((name) => row[name]).find((value) => value !== undefined);
const camel = (name) => name.replace(/-(.)/g, (_, letter) => letter.toUpperCase());

const enough = (left, need) => left === 'unlimited' || (typeof left === 'number' && left >= need);

const key = HOSTED ? readHostedKey() : readLocalKey();
if (RECEIPT && fs.existsSync(RECEIPT)) finish(`blocked: this check already ran on this computer. Its receipt is ${RECEIPT}`);
claimAttempt();

const usage = await getOnce('/v2/account/usage', key);
receipt.usage = usage.entry;
if (usage.entry.status !== 200) finish('blocked: the usage request did not return 200, so leagues was not requested');

const windows = usage.body?.data?.rateLimits ?? usage.body?.rateLimits ?? {};
const active = pick(usage.body?.data ?? usage.body ?? {}, ['isActive', 'is-active']);
receipt.usage.active = typeof active === 'boolean' ? active : 'unknown';
receipt.usage.limits = {};
for (const name of INTERVALS) {
  const row = windows[name] ?? windows[camel(name)];
  if (!row || typeof row !== 'object') continue;
  const requests = limit(pick(row, FIELDS.maxRequests));
  const objects = limit(pick(row, FIELDS.maxObjects));
  receipt.usage.limits[name] = {
    requests,
    requestsLeft: remaining(requests, pick(row, FIELDS.usedRequests)),
    objects,
    objectsLeft: remaining(objects, pick(row, FIELDS.usedObjects)),
  };
}

const rows = Object.values(receipt.usage.limits);
if (receipt.usage.active === false) finish('blocked: SGO reports this key as inactive, so leagues was not requested');
if (!receipt.usage.limits['per-month'] || !rows.every((row) => enough(row.requestsLeft, 1) && enough(row.objectsLeft, MIN_OBJECTS_LEFT))) {
  finish(`blocked: a limit is unreadable or leaves under 1 request or ${MIN_OBJECTS_LEFT} objects, so leagues was not requested`);
}

const leagues = await getOnce('/v2/leagues', key);
receipt.leagues = leagues.entry;
const list = Array.isArray(leagues.body?.data) ? leagues.body.data : null;
if (leagues.entry.status !== 200 || !list) finish('blocked: the leagues request did not return a list');
const idsWhere = (test) =>
  list.filter(test).map((row) => row?.leagueID).filter((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(id)).sort();
receipt.leagues.count = list.length;
receipt.leagues.enabledIds = idsWhere((row) => row?.enabled !== false);
receipt.leagues.disabledIds = idsWhere((row) => row?.enabled === false);
finish('ok');
