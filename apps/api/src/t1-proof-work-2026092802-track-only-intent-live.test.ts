/**
 * T1 Live-DB Proof: an explicit Track Only request stays Track Only
 * (WORK-2026092802)
 *
 * The defect this proves fixed was found in production, not in a test. On
 * 2026-09-28 griff843 -- on the human-capper delivery allow-list -- submitted
 * pick c12f1e2f through the deployed Smart Form with
 * `distributionMode: 'track-only'`. The API rewrote the mode to
 * `delivery-eligible`, recorded an `authorized` decision and queued an outbox
 * row for `discord:official-picks`. Only the killed switch stopped the post.
 *
 * The in-memory suite (`t1-proof-utv2-1923-human-capper-delivery.test.ts`,
 * section 7) proves the handler logic and carries the mutation control that
 * restores the pre-fix block. What it cannot prove is that the persisted rows
 * say so, because in memory nothing is persisted. This file drives the real
 * handler against the real staging tables under the posture that makes
 * delivery MOST reachable -- posture on, capper allow-listed, target released,
 * the capper's own picks destination configured -- and reads the result back
 * through PostgREST, not through the object the handler returned:
 *
 *   1. The production request shape persists `track-only`, records the
 *      `track-only-requested` refusal, and has zero `distribution_outbox`,
 *      zero `distribution_receipts` and zero `execution_intents` rows.
 *   2. The same capper under the same posture asking for `delivery-eligible`
 *      still gets exactly one pending outbox row on the governed human target.
 *      The fix must not have disabled the capability.
 *   3. A capper NOT on the allow-list asking for `delivery-eligible` is refused
 *      with 403 and persists no pick at all.
 *
 * Fixture honesty. The capper is run-namespaced and seeded here; it is not
 * griff843, and its Discord destination is a fixture snowflake, never a real
 * channel. The participant resolution is the manual `canonical-coverage-gap`
 * path with invented, run-namespaced team names, because staging carries no
 * canonical team catalog to resolve a real matchup against; the production pick
 * used the canonical path. The defect lived entirely in the handler's
 * mode/authorization decision, which reads neither the resolution nor the
 * event, so the difference does not bear on what is proven. No worker runs
 * against staging, so the pending row in (2) is never delivered anywhere.
 *
 * Isolation: `CI_FIXTURE_RUN_ID` namespaces every identifier. Rows are NOT
 * deleted, matching every other T1 live proof. The one ordinary pick put on a
 * board is voided at the end, so it stops counting against that board's limit. In
 * the credentialed CI job a missing credential is a RED test, never a skip.
 *
 * Run ONLY through `pnpm test:t1-proof:live`, whose `&&` chain begins with
 * `pnpm ci:assert-staging`. That guard is what pins the target to the staging
 * project, as for the sibling proofs in the chain (`apps/api` cannot import
 * the guard: its `rootDir` is `src`). As a second, narrower belt this file
 * refuses outright to construct a client against the production project.
 */
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { loadEnvironment } from '@unit-talk/config';
import {
  humanDeliveryTargets,
  isHumanCapperDeliveryAuthorized,
  isMemberVisibleOfficialPick,
  isMemberVisibleDeliveryAudience,
  readHumanCapperDeliveryAuthorization,
} from '@unit-talk/contracts';
import {
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  isApprovedLiveProofTarget,
  type RepositoryBundle,
} from '@unit-talk/db';

import { overridePromotionController } from './controllers/override-promotion-controller.js';
import { handleSubmitPick } from './handlers/submit-pick.js';
import { transitionPickLifecycle } from './lifecycle-service.js';
import { recordPickSettlement } from './settlement-service.js';
import { processSubmission } from './submission-service.js';
import { filterMemberVisibleDeliveryPicks } from './capper-delivery-authorization.js';

function readEnv(): ReturnType<typeof loadEnvironment> | null {
  try {
    return loadEnvironment();
  } catch {
    return null;
  }
}

const env = readEnv() as (ReturnType<typeof loadEnvironment> & Record<string, string | undefined>) | null;
const hasCredential = Boolean(env && env['SUPABASE_URL'] && env['SUPABASE_SERVICE_ROLE_KEY']);
const PRODUCTION_PROJECT_REF = 'zfzdnfwdarxucxtaojxm';
const ciFixtureRunId = process.env['CI_FIXTURE_RUN_ID'];
const mustRun = Boolean(ciFixtureRunId);

const skipReason = mustRun
  ? false
  : hasCredential && /^https:\/\/[a-z0-9]+\.supabase\.co\/?$/u.test(env?.['SUPABASE_URL'] ?? '')
    ? false
    : 'no hosted Supabase target configured — skipping live DB proof';

const RUN_NAMESPACE = (ciFixtureRunId ?? `local-${randomUUID().slice(0, 8)}`)
  .replace(/[^A-Za-z0-9-]/g, '-')
  .slice(0, 48);

const CAPPER = `t1-proof-2801-${RUN_NAMESPACE}`.toLowerCase();
const OUTSIDER = `t1-proof-2801-outsider-${RUN_NAMESPACE}`.toLowerCase();
const HUMAN_DELIVERY_TARGET = `discord:${humanDeliveryTargets[0]}`;

// Fixture snowflakes, never a real guild or channel.
const GUILD_ID = '100000000000000001';
const PICKS_CHANNEL_ID = '100000000000000002';
const DISCUSSION_CHANNEL_ID = '100000000000000003';
const RESERVED_CAPPER_CHANNEL_ID = '100000000000000004';

/** Posture on, capper allow-listed, human target released: delivery maximally reachable. */
const PRODUCTION_POSTURE: Record<string, string> = {
  UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED: 'true',
  UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: CAPPER,
  UNIT_TALK_ENABLED_TARGETS: humanDeliveryTargets[0],
  UNIT_TALK_APP_ENV: 'production',
  DISCORD_GUILD_ID: GUILD_ID,
  DISCORD_CAPPER_CHANNEL_ID: RESERVED_CAPPER_CHANNEL_ID,
};

let repositories: RepositoryBundle;
let supabaseUrl: string;
let serviceRoleKey: string;

before(async () => {
  if (skipReason) return;
  assert.ok(env, 'environment failed to load, so the target cannot be identified');
  assert.ok(
    hasCredential,
    'CI_FIXTURE_RUN_ID is set, so this run must reach staging, but SUPABASE_URL/' +
      'SUPABASE_SERVICE_ROLE_KEY are not configured. Failing rather than skipping.',
  );
  supabaseUrl = env['SUPABASE_URL']!;
  assert.ok(
    isApprovedLiveProofTarget(supabaseUrl, process.env),
    'live proof fixtures may only be written to the approved staging project',
  );
  assert.ok(
    !supabaseUrl.includes(PRODUCTION_PROJECT_REF),
    'refusing to write proof fixtures to the production project',
  );
  serviceRoleKey = env['SUPABASE_SERVICE_ROLE_KEY']!;
  repositories = createDatabaseRepositoryBundle(createServiceRoleDatabaseConnectionConfig(env));

  for (const id of [CAPPER, OUTSIDER]) {
    await restUpsert('cappers', {
      id,
      display_name: `WORK-2026092802 proof capper ${id}`,
      active: true,
      metadata: {
        discord: {
          guildId: GUILD_ID,
          picksChannelId: PICKS_CHANNEL_ID,
          discussionChannelId: DISCUSSION_CHANNEL_ID,
        },
      },
    });
  }
});

function restHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

async function restQuery<T>(path: string): Promise<T[]> {
  const resp = await fetch(`${supabaseUrl}/rest/v1/${path}`, { headers: restHeaders() });
  const body = await resp.json();
  if (!resp.ok) throw new Error(`GET ${path} failed: ${JSON.stringify(body)}`);
  return body as T[];
}

async function restUpsert(table: string, row: Record<string, unknown>): Promise<void> {
  const resp = await fetch(`${supabaseUrl}/rest/v1/${table}`, {
    method: 'POST',
    headers: restHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
    body: JSON.stringify([row]),
  });
  if (!resp.ok) throw new Error(`UPSERT ${table} failed: ${resp.status} ${await resp.text()}`);
}

async function withEnv<T>(overrides: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function body(capperId: string, label: string, distributionMode: string) {
  const teams = `Northgate Foundry ${RUN_NAMESPACE} at Southport Ironworks ${RUN_NAMESPACE}`;
  return {
    source: 'smart-form',
    market: 'NFL moneyline',
    selection: `Northgate Foundry ${RUN_NAMESPACE} ML ${label}`,
    odds: -110,
    stakeUnits: 1,
    confidence: 0.7,
    eventName: `${teams} (${label})`,
    metadata: {
      sport: 'NFL',
      capper: capperId,
      distributionMode,
      proof_issue: 'WORK-2026092802',
      proof_run: RUN_NAMESPACE,
      participantResolution: {
        resolution: 'manual',
        sportId: 'NFL',
        eventId: null,
        manualOverride: true,
        reason: 'canonical-coverage-gap',
        enteredEventName: `${teams} (${label})`,
        enteredParticipants: [
          { role: 'away', displayName: `Northgate Foundry ${RUN_NAMESPACE}`, canonicalParticipantId: null },
          { role: 'home', displayName: `Southport Ironworks ${RUN_NAMESPACE}`, canonicalParticipantId: null },
        ],
      },
    },
  };
}

function auth(capperId: string) {
  return { role: 'capper' as const, capperId, identity: capperId };
}

interface PickRow {
  id: string;
  capper_id: string | null;
  status: string;
  source: string;
  metadata: Record<string, unknown>;
}

async function readPick(pickId: string): Promise<PickRow> {
  const rows = await restQuery<PickRow>(`picks?id=eq.${pickId}&select=id,capper_id,status,source,metadata`);
  assert.equal(rows.length, 1, `pick ${pickId} must exist`);
  return rows[0]!;
}

async function deliveryArtifacts(pickId: string) {
  const outbox = await restQuery<{ id: string; target: string; status: string }>(
    `distribution_outbox?pick_id=eq.${pickId}&select=id,target,status`,
  );
  const receipts =
    outbox.length === 0
      ? []
      : await restQuery<{ id: string }>(
          `distribution_receipts?outbox_id=in.(${outbox.map((row) => row.id).join(',')})&select=id`,
        );
  const intents = await restQuery<{ id: string }>(`execution_intents?pick_id=eq.${pickId}&select=id`);
  return { outbox, receipts, intents };
}

test(
  'WORK-2026092802 live: the production request shape persists Track Only with zero delivery artifacts',
  { skip: skipReason },
  async () => {
    const response = await withEnv(PRODUCTION_POSTURE, () =>
      handleSubmitPick({ body: body(CAPPER, 'track-only', 'track-only'), auth: auth(CAPPER) }, repositories),
    );
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.ok(response.body.ok);
    if (!response.body.ok) return;
    assert.equal(response.body.data.deliveryPosture, 'track-only');
    assert.equal(response.body.data.outboxEnqueued, false);

    const pick = await readPick(response.body.data.pickId);
    assert.equal(pick.source, 'smart-form');
    // Positive control for the capper_id reads below: the submit path populates it.
    assert.equal(pick.capper_id, CAPPER, 'persisted capper_id, read from the database');
    assert.notEqual(pick.status, 'queued', 'a Track Only pick is never queued');
    assert.equal(pick.metadata['distributionMode'], 'track-only', 'persisted mode, read from the database');
    assert.equal(isHumanCapperDeliveryAuthorized(pick.metadata), false);
    const authorization = readHumanCapperDeliveryAuthorization(pick.metadata);
    assert.equal(authorization?.decision, 'refused');
    assert.equal(authorization?.reason, 'track-only-requested');
    assert.equal(authorization?.capperId, CAPPER);

    const artifacts = await deliveryArtifacts(pick.id);
    assert.equal(artifacts.outbox.length, 0, 'zero distribution_outbox rows');
    assert.equal(artifacts.receipts.length, 0, 'zero distribution_receipts rows');
    assert.equal(artifacts.intents.length, 0, 'zero execution_intents rows');
  },
);

test(
  'WORK-2026092802 live: the same capper explicitly asking for delivery still gets one governed outbox row',
  { skip: skipReason },
  async () => {
    const response = await withEnv(PRODUCTION_POSTURE, () =>
      handleSubmitPick(
        { body: body(CAPPER, 'delivery', 'delivery-eligible'), auth: auth(CAPPER) },
        repositories,
      ),
    );
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.ok(response.body.ok);
    if (!response.body.ok) return;
    assert.equal(response.body.data.deliveryPosture, 'delivered');

    const pick = await readPick(response.body.data.pickId);
    assert.equal(pick.metadata['distributionMode'], 'delivery-eligible');
    assert.equal(pick.capper_id, CAPPER, 'persisted capper_id, read from the database');
    assert.equal(isHumanCapperDeliveryAuthorized(pick.metadata), true);
    assert.equal(readHumanCapperDeliveryAuthorization(pick.metadata)?.capperId, CAPPER);

    const artifacts = await deliveryArtifacts(pick.id);
    assert.equal(artifacts.outbox.length, 1, 'exactly one delivery row');
    assert.equal(artifacts.outbox[0]?.target, HUMAN_DELIVERY_TARGET);
    assert.equal(artifacts.outbox[0]?.status, 'pending');
    assert.equal(artifacts.receipts.length, 0, 'nothing has been delivered; no worker runs against staging');
  },
);

test(
  'WORK-2026092802 live: a capper not on the allow-list asking for delivery is refused and persists nothing',
  { skip: skipReason },
  async () => {
    const label = 'outsider-delivery';
    const response = await withEnv(PRODUCTION_POSTURE, () =>
      handleSubmitPick(
        { body: body(OUTSIDER, label, 'delivery-eligible'), auth: auth(OUTSIDER) },
        repositories,
      ),
    );
    assert.equal(response.status, 403);
    assert.ok(!response.body.ok);
    if (!response.body.ok) assert.equal(response.body.error.code, 'CAPPER_TRACK_ONLY_REQUIRED');

    // Every pick the run-namespaced outsider could have created, under any selection.
    // capper_id is indexed; selection is not, and a scan of it outruns staging's
    // statement timeout as retained fixtures accumulate (WORK-2026103001).
    const rows = await restQuery<{ id: string }>(`picks?capper_id=eq.${encodeURIComponent(OUTSIDER)}&select=id`);
    assert.equal(rows.length, 0, 'a refused request persists no pick');
  },
);

// WORK-2026103005: prove the release-time outbox audience pin through the actual
// handler and Database repositories. These fixtures remain queued; no worker,
// Discord adapter, receipt fabrication or kill-switch change is involved.
for (const audience of ['staff-canary', 'members'] as const) {
  test(
    `WORK-2026103005 live: ${audience} release persists its outbox pin and member-reader decision`,
    { skip: skipReason },
    async () => {
      const capperId = `t1-proof-3005-${audience}-${RUN_NAMESPACE}`.toLowerCase();
      await restUpsert('cappers', {
        id: capperId,
        display_name: `WORK-2026103005 ${audience} fixture`,
        active: true,
        metadata: {
          discord: {
            guildId: GUILD_ID,
            picksChannelId: PICKS_CHANNEL_ID,
            discussionChannelId: DISCUSSION_CHANNEL_ID,
            audience,
          },
        },
      });
      const request = body(capperId, `3005-${audience}`, 'delivery-eligible');
      request.metadata.proof_issue = 'WORK-2026103005';
      const response = await withEnv(
        { ...PRODUCTION_POSTURE, UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: capperId },
        () => handleSubmitPick({ body: request, auth: auth(capperId) }, repositories),
      );
      assert.equal(response.status, 201, JSON.stringify(response.body));
      assert.ok(response.body.ok);
      if (!response.body.ok) return;

      const pick = await readPick(response.body.data.pickId);
      assert.equal(pick.capper_id, capperId);
      assert.equal(pick.status, 'queued');
      assert.equal(pick.metadata['distributionMode'], 'delivery-eligible');
      assert.equal(readHumanCapperDeliveryAuthorization(pick.metadata)?.decision, 'authorized');
      // The insert-time pick audience pin belongs to the separately scoped
      // successor. This assertion must detect the outbox pin independently.
      const rows = await restQuery<{
        id: string;
        pick_id: string;
        target: string;
        status: string;
        payload: Record<string, unknown>;
      }>(`distribution_outbox?pick_id=eq.${pick.id}&select=id,pick_id,target,status,payload`);
      assert.equal(rows.length, 1, 'one persisted outbox row for this canonical pick');
      const outbox = rows[0]!;
      assert.equal(outbox.pick_id, pick.id);
      assert.equal(outbox.target, HUMAN_DELIVERY_TARGET);
      assert.equal(outbox.status, 'pending');
      assert.deepEqual(outbox.payload['deliveryDestination'], {
        version: 'capper-discord-routing/v1',
        guildId: GUILD_ID,
        channelId: PICKS_CHANNEL_ID,
        audience,
        capperId,
        source: 'cappers.metadata.discord.picksChannelId',
      });
      const visible = audience === 'members';
      assert.equal(isMemberVisibleDeliveryAudience(pick.metadata, [outbox.payload]), visible);
      const persistedPick = await repositories.picks.findPickById(pick.id);
      assert.ok(persistedPick, 'real Database repository reads the canonical pick');
      const memberRows = await filterMemberVisibleDeliveryPicks([persistedPick], repositories.outbox);
      assert.deepEqual(memberRows.map((row) => row.id), visible ? [pick.id] : []);
      const artifacts = await deliveryArtifacts(pick.id);
      assert.equal(artifacts.receipts.length, 0, 'no Discord delivery is performed');
      assert.equal(artifacts.intents.length, 0, 'no delivery intent is fabricated');
    },
  );
}

// ---------------------------------------------------------------------------
// WORK-2026092901: the member read and the dispatch-ledger read, against real
// Postgres. Both are READ-ONLY. The JSON-path filters behind
// listMemberVisibleOfficialPicks and the prefix filter behind listByEntity are
// only checked by PostgREST at run time, so an in-memory test cannot prove them.
// ---------------------------------------------------------------------------

test(
  'WORK-2026092901 live: the member read returns only member-visible official picks, never this run\'s Track Only or queued fixtures',
  { skip: skipReason },
  async () => {
    const reader = repositories.picks.listMemberVisibleOfficialPicks;
    assert.ok(reader, 'the Database pick repository implements the member read');
    const rows = await reader.call(repositories.picks, ['posted', 'settled'], 200);

    for (const row of rows) {
      assert.ok(
        isMemberVisibleOfficialPick({
          status: row.status,
          metadata: row.metadata as Record<string, unknown> | null,
        }),
        `pick ${row.id} (${row.status}) is not member-visible but was returned`,
      );
    }
    for (let index = 1; index < rows.length; index += 1) {
      assert.ok((rows[index - 1]?.created_at ?? '') >= (rows[index]?.created_at ?? ''), 'rows are newest first');
    }

    // This run's fixtures are all CAPPER's; read them through the indexed capper_id.
    const runPicks = await restQuery<{ id: string }>(`picks?capper_id=eq.${encodeURIComponent(CAPPER)}&select=id`);
    assert.ok(
      runPicks.length >= 2,
      `expected this run's Track Only and queued delivery-eligible fixtures, found ${runPicks.length}`,
    );
    const returned = new Set(rows.map((row) => row.id));
    for (const pick of runPicks) {
      assert.ok(!returned.has(pick.id), `this run's fixture pick ${pick.id} must not be member-visible`);
    }

    const postedOnly = await reader.call(repositories.picks, ['posted'], 200);
    assert.ok(postedOnly.every((row) => row.status === 'posted'), 'the status filter is applied');
  },
);

test(
  'WORK-2026092901 live: the dispatch ledger reads through listByEntity with its prefix filter',
  { skip: skipReason },
  async () => {
    const reader = repositories.audit.listByEntity;
    assert.ok(reader, 'the Database audit repository implements the ledger read');
    const ledger = await reader.call(repositories.audit, 'distribution_outbox', randomUUID(), 'distribution.dispatch_');
    assert.deepEqual(ledger, [], 'an entity with no ledger rows reads as an empty ledger, not an error');
    const unprefixed = await reader.call(repositories.audit, 'distribution_outbox', randomUUID());
    assert.deepEqual(unprefixed, []);
  },
);

// WORK-2026121580: pick sizes are 1 to 5 units in half steps.
test(
  'WORK-2026121580 live: a 1.5 unit pick is saved, and other sizes are refused without a saved pick',
  { skip: skipReason },
  async () => {
    const capperId = `t1-proof-1580-${RUN_NAMESPACE}`.toLowerCase();
    await restUpsert('cappers', {
      id: capperId,
      display_name: 'WORK-2026121580 fixture',
      active: true,
      metadata: {},
    });
    const submit = (label: string, stakeUnits: number, source = 'smart-form') => {
      const request = { ...body(capperId, `1580-${label}`, 'track-only'), source, stakeUnits };
      request.metadata.proof_issue = 'WORK-2026121580';
      return handleSubmitPick(
        source === 'smart-form' ? { body: request, auth: auth(capperId) } : { body: request },
        repositories,
      );
    };
    const saved = () =>
      restQuery<{ id: string; stake_units: number | string }>(
        `picks?capper_id=eq.${encodeURIComponent(capperId)}&select=id,stake_units`,
      );

    const accepted = await submit('valid', 1.5);
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    for (const [source, units] of [
      ['smart-form', 0.5],
      ['smart-form', 5.5],
      ['discord-bot', 0.5],
      ['api', 1.25],
      ['feed', 0.5],
    ] as const) {
      const refused = await submit(`${source}-${units}`, units, source);
      assert.equal(refused.status, source === 'smart-form' ? 422 : 400, `${source} ${units}: ${JSON.stringify(refused.body)}`);
    }
    assert.deepEqual((await saved()).map((row) => Number(row.stake_units)), [1.5]);
  },
);

test(
  'WORK-2026121580 live: a saved 0.5 unit pick settles at its own size',
  { skip: skipReason },
  async () => {
    // The service below the API's size check, which is how a pick saved before the rule looks.
    const { pick } = await processSubmission(
      {
        source: 'api',
        market: 'NBA points',
        selection: `Northgate ${RUN_NAMESPACE} over 18.5`,
        odds: 100,
        stakeUnits: 0.5,
        metadata: { proof_issue: 'WORK-2026121580', proof_run: RUN_NAMESPACE },
      },
      repositories,
    );
    await transitionPickLifecycle(repositories.picks, pick.id, 'queued', 'WORK-2026121580 proof');
    await transitionPickLifecycle(repositories.picks, pick.id, 'posted', 'WORK-2026121580 proof', 'poster');
    await recordPickSettlement(
      pick.id,
      {
        status: 'settled',
        result: 'win',
        source: 'operator',
        confidence: 'confirmed',
        evidenceRef: 'ci-proof://WORK-2026121580',
        settledBy: 'ci-proof',
      },
      repositories,
    );
    const [row] = await restQuery<{ status: string; stake_units: number | string }>(
      `picks?id=eq.${pick.id}&select=status,stake_units`,
    );
    assert.deepEqual([row?.status, Number(row?.stake_units)], ['settled', 0.5]);
    const settlements = await restQuery<{ result: string; stake_units: number | string }>(
      `settlement_records?pick_id=eq.${pick.id}&select=result,stake_units`,
    );
    assert.deepEqual(
      settlements.map((entry) => [entry.result, Number(entry.stake_units)]),
      [['win', 0.5]],
    );
  },
);

// WORK-2026122106: a Track Only pick cannot be force-promoted. The rows are read
// back through PostgREST in full, so a write to any of them would show.
async function promotionState(pickId: string) {
  const [picks, history, audit, outbox] = await Promise.all([
    restQuery<Record<string, unknown>>(`picks?id=eq.${pickId}&select=*`),
    restQuery<Record<string, unknown>>(`pick_promotion_history?pick_id=eq.${pickId}&select=*&order=id`),
    restQuery<Record<string, unknown>>(`audit_log?entity_ref=eq.${pickId}&select=*&order=id`),
    restQuery<Record<string, unknown>>(`distribution_outbox?pick_id=eq.${pickId}&select=*&order=id`),
  ]);
  return { picks, history, audit, outbox };
}

test(
  'WORK-2026122106 live: force promote on a Track Only pick is refused and changes no stored row',
  { skip: skipReason },
  async () => {
    const capperId = `t1-proof-2106-${RUN_NAMESPACE}`.toLowerCase();
    await restUpsert('cappers', {
      id: capperId,
      display_name: 'WORK-2026122106 fixture',
      active: true,
      metadata: {},
    });
    const request = body(capperId, '2106-track-only', 'track-only');
    request.metadata.proof_issue = 'WORK-2026122106';
    const response = await handleSubmitPick({ body: request, auth: auth(capperId) }, repositories);
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.ok(response.body.ok);
    if (!response.body.ok) return;
    const pickId = response.body.data.pickId;
    assert.equal((await readPick(pickId)).metadata['distributionMode'], 'track-only');

    const before = await promotionState(pickId);
    assert.equal(before.picks.length, 1);
    assert.ok(before.history.length > 0, 'submission recorded promotion history');
    assert.ok(before.audit.length > 0, 'submission recorded audit rows');
    assert.equal(before.outbox.length, 0);

    for (const target of [undefined, 'best-bets', 'trader-insights', 'exclusive-insights']) {
      const refused = await overridePromotionController(
        pickId,
        {
          action: 'force_promote',
          reason: 'WORK-2026122106 proof',
          actor: 'ci-proof',
          ...(target ? { target } : {}),
        },
        repositories,
      );
      assert.equal(refused.status, 409, `target ${target ?? '(none)'}`);
      assert.ok(!refused.body.ok);
      if (!refused.body.ok) assert.equal(refused.body.error.code, 'TRACK_ONLY_PICK');
      assert.deepEqual(await promotionState(pickId), before, `target ${target ?? '(none)'}`);
    }

    // Positive control on the same pick: suppress is allowed, and the same reads see it.
    const suppressed = await overridePromotionController(
      pickId,
      { action: 'suppress', reason: 'WORK-2026122106 proof', actor: 'ci-proof' },
      repositories,
    );
    assert.equal(suppressed.status, 200, JSON.stringify(suppressed.body));
    const after = await promotionState(pickId);
    assert.equal(after.history.length, before.history.length + 1);
    assert.equal(after.audit.filter((row) => row['action'] === 'promotion.override.suppress').length, 1);
    assert.equal(after.outbox.length, 0);
  },
);

test(
  'WORK-2026122106 live: an ordinary pick can still be force-promoted, and nothing is queued',
  { skip: skipReason },
  async (t) => {
    const { pick } = await processSubmission(
      {
        source: 'api',
        market: 'NBA points',
        selection: `Northgate ${RUN_NAMESPACE} 2106 over 21.5`,
        odds: 100,
        stakeUnits: 1,
        metadata: { proof_issue: 'WORK-2026122106', proof_run: RUN_NAMESPACE },
      },
      repositories,
    );
    // A pick left on best-bets counts against the board limit for seven days, and enough runs fill
    // it for every other staging proof.
    t.after(async () => {
      await transitionPickLifecycle(repositories.picks, pick.id, 'voided', `WORK-2026122106 cleanup ${RUN_NAMESPACE}`, 'operator_override');
      assert.equal((await readPick(pick.id)).status, 'voided');
    });
    const promoted = await overridePromotionController(
      pick.id,
      { action: 'force_promote', target: 'best-bets', reason: 'WORK-2026122106 proof', actor: 'ci-proof' },
      repositories,
    );
    assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
    const after = await promotionState(pick.id);
    assert.equal(after.picks[0]?.['promotion_status'], 'qualified');
    assert.equal(after.picks[0]?.['promotion_target'], 'best-bets');
    assert.equal(after.history.filter((row) => row['override_action'] === 'force_promote').length, 1);
    assert.equal(after.outbox.length, 0, 'an override queues nothing');
  },
);
