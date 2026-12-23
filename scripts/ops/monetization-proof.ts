/**
 * UTV2-678: Monetization Controls Proof Script
 *
 * Checks the P0 monetization controls. Every verdict comes from a check made in
 * this run; anything the run does not check is listed under `not_checked`.
 *   1. Customer tier access rules match the membership contract
 *   2. Trial transitions are correct
 *   3. Discord bot role gates agree with the customer tier access rules
 *   4. Staff role capabilities are unchanged (partial by design)
 *   5. Stored member tier rows are internally consistent (partial by design)
 *
 * Read-only against the database. Exits 1 when any check fails.
 *
 * Usage: npx tsx scripts/ops/monetization-proof.ts
 */

import {
  evaluateTierTransition,
  hasAccess,
  type AccessSurface,
} from '@unit-talk/domain';
import { memberTiers, type MemberTier } from '@unit-talk/contracts';
import { loadEnvironment } from '@unit-talk/config';
import {
  createServiceRoleDatabaseConnectionConfig,
  createDatabaseClientFromConnection,
} from '@unit-talk/db';
import fs from 'node:fs';
import path from 'node:path';
import {
  requireActivePickRoles,
  requireVipPlusRoles,
} from '../../apps/discord-bot/src/role-guard.js';

interface ProofResult {
  control: string;
  verdict: 'PROVEN' | 'PARTIALLY_PROVEN' | 'UNPROVEN';
  evidence: Record<string, unknown>;
  failures: string[];
  not_checked: string[];
}

const SURFACES: readonly AccessSurface[] = [
  'recaps',
  'best-bets',
  'trader-insights',
  'exclusive-insights',
  'submission',
  'operator-tools',
];

const CUSTOMER_TIERS = ['free', 'trial', 'vip', 'vip-plus'] as const satisfies readonly MemberTier[];
const STAFF_ROLES = ['capper', 'operator'] as const satisfies readonly MemberTier[];

/**
 * Expected access, stated independently of TIER_ACCESS. Trial equals VIP
 * (MEMBERSHIP_PRODUCT_CONTRACT.md §4.2); Trader Insights starts at VIP+.
 * Capper and Operator are staff capabilities as the code grants them today
 * (UTV2-1947). They are never evidence of member access.
 */
const VIP_SURFACES: readonly AccessSurface[] = ['recaps', 'best-bets'];
const EXPECTED_ACCESS: Record<MemberTier, readonly AccessSurface[]> = {
  free: ['recaps'],
  trial: VIP_SURFACES,
  vip: VIP_SURFACES,
  'vip-plus': [...VIP_SURFACES, 'trader-insights'],
  capper: [...VIP_SURFACES, 'trader-insights', 'exclusive-insights', 'submission'],
  operator: SURFACES,
};

const EXPECTED_TRIAL_TRANSITIONS: ReadonlyArray<{
  from: MemberTier;
  to: MemberTier;
  reason: string | null;
}> = [
  { from: 'free', to: 'trial', reason: 'trial_start' },
  { from: 'trial', to: 'free', reason: 'trial_expired' },
  { from: 'trial', to: 'vip', reason: 'trial_converted' },
  { from: 'trial', to: 'vip-plus', reason: 'trial_converted' },
  { from: 'trial', to: 'capper', reason: null },
];

const MAX_TIER_ROWS = 1000;

function compareAccess(tiers: readonly MemberTier[]): {
  accessMatrix: Record<string, AccessSurface[]>;
  failures: string[];
} {
  const failures: string[] = [];
  const accessMatrix: Record<string, AccessSurface[]> = {};
  for (const tier of tiers) {
    accessMatrix[tier] = SURFACES.filter((surface) => hasAccess(tier, surface));
    for (const surface of SURFACES) {
      const expected = EXPECTED_ACCESS[tier].includes(surface);
      if (hasAccess(tier, surface) !== expected) {
        failures.push(`${tier}→${surface}: expected ${expected ? 'allowed' : 'blocked'}`);
      }
    }
  }
  return { accessMatrix, failures };
}

function proveCustomerTierAccess(): ProofResult {
  const { accessMatrix, failures } = compareAccess(CUSTOMER_TIERS);
  return {
    control: 'Customer tier access rules match the membership contract',
    verdict: failures.length === 0 ? 'PROVEN' : 'UNPROVEN',
    evidence: {
      access_matrix: accessMatrix,
      authority_doc: 'docs/03_product/MEMBERSHIP_PRODUCT_CONTRACT.md §4',
    },
    failures,
    not_checked: [],
  };
}

function proveStaffCapabilities(): ProofResult {
  const { accessMatrix, failures } = compareAccess(STAFF_ROLES);
  return {
    control: 'Staff role capabilities are unchanged',
    verdict: failures.length === 0 ? 'PARTIALLY_PROVEN' : 'UNPROVEN',
    evidence: { capabilities: accessMatrix },
    failures,
    not_checked: [
      'Whether a staff role should hold these surfaces: DISCORD_SERVER_ARCHITECTURE_CONTRACT.md §3 requires a Capper to have an independent entitlement outside the professional workspace',
    ],
  };
}

function proveTrialTransitions(): ProofResult {
  const failures: string[] = [];
  const transitions: Record<string, string> = {};
  for (const { from, to, reason } of EXPECTED_TRIAL_TRANSITIONS) {
    const result = evaluateTierTransition(from, to);
    transitions[`${from}→${to}`] = result.allowed ? `allowed (${result.reason})` : 'rejected';
    if (result.allowed !== (reason !== null) || result.reason !== reason) {
      failures.push(`${from}→${to}: expected ${reason ?? 'rejected'}, got ${result.reason ?? 'rejected'}`);
    }
  }
  return {
    control: 'Trial transitions are correct',
    verdict: failures.length === 0 ? 'PROVEN' : 'UNPROVEN',
    evidence: { transitions },
    failures,
    not_checked: [
      'Whether a trial really ends: Whop owns trial end and Discord role removal',
    ],
  };
}

function proveBotRoleGates(): ProofResult {
  const roleConfig = {
    trialRoleId: 'trial',
    vipRoleId: 'vip',
    vipPlusRoleId: 'vip-plus',
    capperRoleId: 'capper',
    operatorRoleId: 'operator',
  };
  const gates: Array<{ gate: string; surface: AccessSurface; roles: string[] }> = [
    { gate: 'requireActivePickRoles', surface: 'best-bets', roles: requireActivePickRoles(roleConfig) },
    { gate: 'requireVipPlusRoles', surface: 'trader-insights', roles: requireVipPlusRoles(roleConfig) },
  ];
  const failures: string[] = [];
  for (const { gate, surface, roles } of gates) {
    for (const tier of CUSTOMER_TIERS) {
      if (roles.includes(tier) !== hasAccess(tier, surface)) {
        failures.push(`${gate} and hasAccess(${tier}, ${surface}) disagree`);
      }
    }
  }
  return {
    control: 'Discord bot role gates agree with the customer tier access rules',
    verdict: failures.length === 0 ? 'PROVEN' : 'UNPROVEN',
    evidence: {
      gates: Object.fromEntries(gates.map(({ gate, surface, roles }) => [gate, { surface, roles }])),
    },
    failures,
    not_checked: [
      'Live Discord channel permissions',
      'Access checks outside these two bot gates',
      'Staff roles that these gates also admit',
    ],
  };
}

async function proveStoredTiers(): Promise<ProofResult> {
  const env = loadEnvironment();
  const db = createDatabaseClientFromConnection(createServiceRoleDatabaseConnectionConfig(env));
  const { data, error, count } = await db
    .from('member_tiers')
    .select('id, discord_id, tier, effective_from, effective_until', { count: 'exact' })
    .order('created_at', { ascending: false })
    .limit(MAX_TIER_ROWS);
  if (error) {
    throw new Error(`Failed to read member_tiers: ${error.message}`);
  }

  const now = Date.now();
  const failures: string[] = [];
  const openRows = new Set<string>();
  const activeByTier: Record<string, number> = {};
  for (const row of data) {
    if (!(memberTiers as readonly string[]).includes(row.tier)) {
      failures.push(`row ${row.id}: unknown tier '${row.tier}'`);
    }
    if (row.effective_until === null) {
      const key = `${row.discord_id}:${row.tier}`;
      if (openRows.has(key)) {
        failures.push(`row ${row.id}: more than one open '${row.tier}' row for the same member`);
      }
      openRows.add(key);
    } else if (Date.parse(row.effective_until) < Date.parse(row.effective_from)) {
      failures.push(`row ${row.id}: ends before it starts`);
    }
    if (row.effective_until === null || Date.parse(row.effective_until) > now) {
      activeByTier[row.tier] = (activeByTier[row.tier] ?? 0) + 1;
    }
  }

  return {
    control: 'Stored member tier rows are internally consistent',
    verdict: failures.length === 0 ? 'PARTIALLY_PROVEN' : 'UNPROVEN',
    evidence: {
      rows_total: count,
      rows_checked: data.length,
      active_rows_by_tier: activeByTier,
    },
    failures,
    not_checked: [
      'Whether stored tiers match live Discord roles or Whop memberships',
      'Whether tier writes follow evaluateTierTransition()',
    ],
  };
}

async function main(): Promise<void> {
  console.log('=== UTV2-678: Monetization Controls Proof ===');

  const proofs = [
    proveCustomerTierAccess(),
    proveTrialTransitions(),
    proveBotRoleGates(),
    proveStaffCapabilities(),
    await proveStoredTiers(),
  ];

  for (const p of proofs) {
    const icon = p.verdict === 'PROVEN' ? 'PASS' : p.verdict === 'PARTIALLY_PROVEN' ? 'PARTIAL' : 'FAIL';
    console.log(`\n[${icon}] ${p.control}`);
    for (const failure of p.failures) console.log(`  Failed: ${failure}`);
    for (const gap of p.not_checked) console.log(`  Not checked: ${gap}`);
  }

  const proven = proofs.filter((p) => p.verdict === 'PROVEN').length;
  console.log(`\nSummary: ${proven} proven out of ${proofs.length} controls`);

  const artifact = {
    schema: 'monetization-proof/v1',
    issue_id: 'UTV2-678',
    run_at: new Date().toISOString(),
    controls_proven: proven,
    controls_total: proofs.length,
    proofs,
  };

  const outDir = path.resolve('docs/06_status/proof/UTV2-678');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'monetization-proof.json');
  fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2) + '\n');
  console.log(`\nProof artifact written to: ${outPath}`);

  if (proofs.some((p) => p.verdict === 'UNPROVEN')) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
