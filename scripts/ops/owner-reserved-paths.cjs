'use strict';

// WORK-2026122516: the single list of paths whose merge needs the owner.
//
// A change that touches any path below merges only on the owner's own approval,
// whatever its tier. Everything else merges on green required checks plus an
// independent-review/v1 comment (docs/05_operations/schemas/independent-review-v1.md).
//
// CommonJS for the same reason as merge-gate-verdict.cjs: merge-gate.yml loads
// it with require() from the PR's BASE commit, so a PR can never shrink the
// list it is judged by.
//
// `scripts/ops/owner-reserved-paths.test.ts` fails when an automatic workflow
// that holds production credentials runs a script this list does not cover. It
// covers the scripts themselves, not the packages they import: a reviewer must
// look for that (see the schema doc).

const RESERVED_GROUPS = [
  {
    id: 'production_database',
    reason: 'changes the production database',
    prefixes: ['supabase/migrations/', 'db/migrations-rollback/'],
  },
  {
    id: 'deployment_and_automation',
    // Scheduled workflows run from main with production credentials, so a merge
    // here takes effect at once, without a deploy.
    reason: 'changes deployment or automation that runs with production credentials',
    prefixes: ['.github/', 'deploy/production/', 'scripts/warehouse/'],
    files: [
      'scripts/deploy.sh',
      'scripts/grading-alert-check.ts',
      'scripts/ingestor-alert-check.ts',
      'scripts/pipeline-health.ts',
      'scripts/roi-by-sport.ts',
      'scripts/ci/assert-unmodified-vs-base.ts',
      'scripts/ci/required-db-smoke.ts',
      'scripts/ops/burn-in-report.ts',
      'scripts/ops/burn-in-snapshot.ts',
      'scripts/ops/compare-databases.ts',
      'scripts/ops/db-health-tripwire.ts',
      'scripts/ops/readiness-ledger-store.ts',
      'scripts/ops/readiness-refresh.ts',
      'scripts/ops/track-a-monitor.ts',
      'scripts/ops/track-a-triggers.ts',
    ],
  },
  {
    id: 'member_posting_switches',
    reason: 'changes what is allowed to post to members',
    files: [
      'packages/contracts/src/promotion.ts',
      'apps/api/src/routes/kill-switch.ts',
      'apps/api/src/capper-delivery-authorization.ts',
      // Which sources may be sent, and to which targets.
      'apps/api/src/distribution-service.ts',
      'apps/api/src/human-capper-recap-gate.ts',
    ],
  },
  {
    id: 'pricing_and_access',
    reason: 'changes prices or what each membership includes',
    files: [
      'apps/web/src/lib/site-config.ts',
      'packages/domain/src/member-lifecycle.ts',
      'apps/api/src/routes/member-tiers.ts',
      'apps/api/src/trial-expiry-service.ts',
    ],
  },
  {
    id: 'secrets',
    reason: 'changes an environment file that can hold secrets',
    patterns: [/^(?:.*\/)?\.env(?!\.example$)(?:\..*)?$/u, /^(?:.*\/)?local\.env$/u],
  },
  {
    id: 'approval_rules',
    reason: 'changes the approval rules themselves',
    prefixes: ['.claude/hooks/', '.agent-os/', 'docs/governance/', 'docs/05_operations/schemas/'],
    files: [
      'CLAUDE.md',
      'AGENTS.md',
      '.claude/commands/dispatch.md',
      '.claude/commands/dispatch-board.md',
      '.claude/commands/three-brain.md',
      '.claude/commands/verification.md',
      'docs/mission/intent.md',
      'docs/05_operations/BREAK_GLASS_PROTOCOL.md',
      'docs/05_operations/DELEGATION_POLICY.md',
      'docs/05_operations/DIRECT_MAIN_BYPASS_POLICY.md',
      'docs/05_operations/STANDING_GUARDRAILS.md',
      'docs/05_operations/T1_PRODUCTION_READINESS_CONTRACT.md',
      'scripts/ops/apply-branch-protection.sh',
      'scripts/ops/approval-carry-forward.ts',
      'scripts/ops/bootstrap-authorization.ts',
      'scripts/ops/carry-forward-collect.ts',
      // These run with the token that can write to main.
      'scripts/ops/lane-close.ts',
      'scripts/ops/lane-link-pr.ts',
      'scripts/ops/proof-generate.ts',
      'scripts/ops/proof-repair.ts',
      'scripts/ops/reconcile.ts',
      'scripts/ops/lane-start.ts',
      'scripts/ops/orchestration-reconciler.ts',
      'scripts/ops/preflight.ts',
      'scripts/ops/proof-schema.ts',
    ],
    patterns: [
      /^\.claude\/settings[^/]*\.json$/u,
      /^scripts\/ops\/(?:concurrency|executor-result|merge|ops-merge|owner-reserved|p0|pre-merge|tier|truth-check)[^/]*\.(?:ts|cjs|mjs)$/u,
      /^scripts\/ci\/[^/]*(?:guard|gate|validator|parser|enforcement)[^/]*\.(?:ts|cjs|mjs)$/u,
    ],
  },
];

function normalizePath(filePath) {
  return String(filePath).replaceAll('\\', '/').replace(/^\.\//u, '');
}

/** The group that reserves `filePath`, or null. */
function reservedGroupFor(filePath) {
  const normalized = normalizePath(filePath);
  return (
    RESERVED_GROUPS.find(
      (group) =>
        (group.files ?? []).includes(normalized) ||
        (group.prefixes ?? []).some((prefix) => normalized.startsWith(prefix)) ||
        (group.patterns ?? []).some((pattern) => pattern.test(normalized)),
    ) ?? null
  );
}

/** Every reserved path in `files`, with why it is reserved. */
function findOwnerReservedPaths(files) {
  const found = [];
  for (const file of files) {
    const group = reservedGroupFor(file);
    if (group) found.push({ path: normalizePath(file), group: group.id, reason: group.reason });
  }
  return found;
}

module.exports = { RESERVED_GROUPS, findOwnerReservedPaths };
