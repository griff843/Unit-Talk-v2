// One-time SportsGameOdds connectivity proof: account usage once, then leagues once.
//
// Reads only SGO_API_KEY from ~/code/Unit-Talk-v2/local.env. Prints a sanitized receipt and
// never the key, other settings, account details or response bodies. No redirects, no retries,
// no odds, no database. A receipt file in the home folder stops a second run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ORIGIN = 'https://api.sportsgameodds.com';
const ENV_FILE = path.join(os.homedir(), 'code', 'Unit-Talk-v2', 'local.env');
const RECEIPT = path.join(os.homedir(), 'sgo-connectivity-receipt.json');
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

function finish(result) {
  receipt.result = result;
  if (receipt.usage) fs.writeFileSync(RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(JSON.stringify(receipt, null, 2));
  process.exit(result === 'ok' ? 0 : 1);
}

function readKey() {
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
  // A bad character would otherwise surface, key included, in a fetch error message.
  if (!/^[A-Za-z0-9._-]+$/.test(key)) {
    return finish('blocked: SGO_API_KEY has quotes, spaces or other unexpected characters');
  }
  return key;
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

const key = readKey();
try {
  fs.writeFileSync(RECEIPT, `${JSON.stringify(receipt)}\n`, { flag: 'wx' });
} catch (error) {
  console.log(
    error.code === 'EEXIST'
      ? `blocked: a check already ran or is running. Its receipt is ${RECEIPT}`
      : `blocked: could not create the receipt (${error.code ?? 'unknown'})`,
  );
  process.exit(1);
}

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
