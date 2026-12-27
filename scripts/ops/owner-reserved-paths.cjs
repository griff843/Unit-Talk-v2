'use strict';

// WORK-2026122516: the single list of paths whose merge needs the owner.
//
// A change that touches any path below merges only on the owner's own approval,
// whatever its tier. Everything else merges on green required checks plus an
// independent-review/v1 comment (docs/05_operations/schemas/independent-review-v1.md).
//
// CommonJS for the same reason as merge-gate-verdict.cjs: merge-gate.yml loads
// it with require() from the PR's BASE commit. A PR does control its own copy of
// the workflow file, so the merge wrapper decides again from main's copy.
//
// `scripts/ops/owner-reserved-paths-cases.ts` fails when a workflow that holds production
// credentials, and that no environment approval stops, runs a script this list does not cover,
// following imports into the workspace packages as well.

// A test file in these places runs in CI only. The tests that hold a rule in place are named below.
const NOT_A_TEST = '(?!.*\\.test\\.[cm]?tsx?$)';

const PACKAGE_JSON = /^(?:.*\/)?package\.json$/u;

const RESERVED_GROUPS = [
  {
    id: 'production_database',
    reason: 'changes the production database',
    prefixes: ['supabase/migrations/', 'db/migrations-rollback/'],
    // Run by hand, these change it directly.
    files: ['apps/api/src/apply-all-migrations.ts', 'apps/api/src/grant-rpc-access.ts'],
  },
  {
    id: 'deployment_and_automation',
    // Scheduled workflows run from main with production credentials, so a merge
    // here takes effect at once, without a deploy.
    reason: 'changes deployment or automation that runs with production credentials',
    // Jobs that anyone can start by hand copy files from deploy/ to the production server and run them.
    prefixes: ['.github/', 'deploy/', 'scripts/warehouse/', 'packages/alert-runtime/'],
    files: [
      // What those workflows install and run. See isTestOnlyPackageJsonChange.
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'scripts/ci/ingestor-alert-wiring.test.ts',
      'scripts/ci/isolated-proof-attestation.ts',
      'scripts/ci/privilege-only-view-drill.ts',
      'scripts/db-inspect/lib.ts',
      'scripts/effective-settlements.ts',
      'scripts/grading-alert-evaluate.ts',
      'scripts/provider-ingestion-posture.ts',
      'scripts/ops/db-health-checks.ts',
      'scripts/ops/outbox-triage.ts',
      'scripts/ops/pipeline-health-classification.ts',
      'scripts/deploy.sh',
      'scripts/deploy-check.ts',
      'scripts/ops/verify-supervisor.sh',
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
    patterns: [
      // Installing runs every workspace project's lifecycle scripts, and tsx follows
      // the root tsconfig's path aliases.
      PACKAGE_JSON,
      /^tsconfig[^/]*\.json$/u,
      /^(?:.*\/)?(?:\.npmrc|\.?pnpmfile\.c?js)$/u,
      // The code those scripts import. A merge to it runs on the next schedule, with the
      // production keys, before any deploy.
      new RegExp(`^packages/(?:config|contracts|db|domain|observability)/${NOT_A_TEST}`, 'u'),
      // How production is built and started.
      /^(?:(?:apps\/[^/]+\/)?Dockerfile|docker-compose\.prod\.yml)$/u,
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
      // The API code that posts to Discord itself, or puts a pick in the queue to be sent.
      'apps/api/src/grading-service.ts',
      'apps/api/src/run-audit-service.ts',
      'apps/api/src/controllers/requeue-controller.ts',
      'apps/api/src/controllers/retry-delivery-controller.ts',
      'apps/api/src/controllers/review-pick-controller.ts',
      'apps/api/src/controllers/submit-pick-controller.ts',
      'apps/api/src/routes/qa-seed.ts',
      'apps/api/src/routes/recap.ts',
      // The button that releases or stops a target.
      'apps/command-center/src/app/operations/discord/actions.ts',
      'docs/05_operations/DELIVERY_KILL_SWITCH.md',
      // The tests that hold those rules in place.
      'apps/api/src/capper-delivery-authorization.test.ts',
      'apps/api/src/distribution-service.test.ts',
      'apps/api/src/recap-service.test.ts',
      'apps/worker/src/delivery-adapters.test.ts',
      'packages/db/src/privileged-client-boundary.test.ts',
      'apps/api/src/official-picks-release-controls.test.ts',
      'apps/api/src/routes/kill-switch.test.ts',
      'packages/contracts/src/promotion.test.ts',
    ],
    patterns: [
      // The processes that send to members, answer them and set their roles, and the cards they post.
      new RegExp(`^(?:apps/(?:worker|discord-bot|alert-agent)|packages/presentation-cards)/${NOT_A_TEST}`, 'u'),
      // Recaps are posted by the API, not by the worker.
      new RegExp(`^apps/api/src/(?:distribution|recap|settlement-recap)-${NOT_A_TEST}`, 'u'),
    ],
  },
  {
    id: 'pricing_and_access',
    reason: 'changes prices or what each membership includes',
    // Every public page that states a price or what a membership includes.
    prefixes: ['apps/web/src/app/pricing/', 'apps/web/src/app/faq/', 'apps/web/src/app/how-it-works/'],
    files: [
      'apps/web/src/app/page.tsx',
      'apps/web/src/lib/faq.ts',
      'apps/web/src/lib/site-config.ts',
      'packages/domain/src/member-lifecycle.ts',
      'apps/api/src/routes/member-tiers.ts',
      'apps/api/src/trial-expiry-service.ts',
      // The documents that set them.
      'docs/03_product/COMMERCIAL_FEATURE_LEDGER.md',
      'docs/03_product/MEMBERSHIP_PRODUCT_CONTRACT.md',
      'docs/03_product/MEMBER_ROLE_ACCESS_AUTHORITY.md',
      'docs/03_product/WHOP_MEMBERSHIP_LIFECYCLE_CONTRACT.md',
      'docs/05_operations/MEMBER_TIER_MODEL_CONTRACT.md',
    ],
    // The terms page states the trial price and the refund rule.
    patterns: [/^apps\/web\/src\/app\/terms\//u],
  },
  {
    id: 'secrets',
    reason: 'changes an environment file that can hold secrets',
    patterns: [/^(?:.*\/)?\.env(?!\.example$)(?:\..*)?$/u, /^(?:.*\/)?local\.env$/u],
  },
  {
    id: 'approval_rules',
    reason: 'changes the approval rules themselves',
    prefixes: [
      '.claude/hooks/',
      '.agent-os/',
      'docs/governance/',
      'docs/05_operations/policies/',
      'docs/05_operations/schemas/',
    ],
    files: [
      'CLAUDE.md',
      'AGENTS.md',
      '.claude/commands/dispatch.md',
      '.claude/commands/loop-dispatch.md',
      '.claude/commands/dispatch-board.md',
      '.claude/commands/three-brain.md',
      '.claude/commands/lane-management.md',
      '.claude/commands/pr-unblock.md',
      '.claude/commands/t1-proof.md',
      '.claude/commands/verification.md',
      'docs/mission/intent.md',
      'docs/00_constitution/UNIT_TALK_CONSTITUTION_V1.md',
      'docs/05_operations/docs_authority_map.md',
      'docs/05_operations/CLOSEOUT_TRUTH_POLICY.md',
      'docs/05_operations/INTERNAL_PICK_APPROVAL_PROTOCOL.md',
      'docs/05_operations/LANE_MANIFEST_SPEC.md',
      'docs/05_operations/LAUNCH_GATE_DEFINITION.md',
      'docs/05_operations/MECHANICAL_TIER_CLASSIFIER_SPEC.md',
      'docs/05_operations/MERGE_DEPLOY_DISCIPLINE.md',
      'docs/05_operations/OPERATING_MODEL_SONNET5.md',
      'docs/05_operations/P0_PROTOCOL_SPEC.md',
      'docs/05_operations/PREFLIGHT_SPEC.md',
      'docs/05_operations/SGO_REACTIVATION_GATE.md',
      'docs/05_operations/BREAK_GLASS_PROTOCOL.md',
      'docs/05_operations/EXECUTION_TRUTH_MODEL.md',
      'docs/05_operations/REQUIRED_CI_CHECKS.md',
      'docs/05_operations/TRUTH_CHECK_SPEC.md',
      'docs/05_operations/WORKFLOW_SPEC.md',
      'docs/05_operations/DELEGATION_POLICY.md',
      'docs/05_operations/DIRECT_MAIN_BYPASS_POLICY.md',
      'docs/05_operations/STANDING_GUARDRAILS.md',
      'docs/05_operations/T1_PRODUCTION_READINESS_CONTRACT.md',
      'scripts/ops/apply-branch-protection.sh',
      'scripts/ops/approval-carry-forward.ts',
      'scripts/ops/bootstrap-authorization.ts',
      'scripts/ops/carry-forward-collect.ts',
      // These run with the token that can write to main.
      'scripts/lane-contract.ts',
      'scripts/ops/ci-db-proof-harvest.ts',
      'scripts/ops/historical-closeout.ts',
      'scripts/ops/lane-close-repair-packet.ts',
      'scripts/ops/lane-close.test.ts',
      'scripts/ops/lane-close.ts',
      'scripts/ops/lane-execution.ts',
      'scripts/ops/lease-registry.ts',
      'scripts/ops/model-routing.ts',
      'scripts/ops/proof-rebind.ts',
      'scripts/ops/shared.ts',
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
      // What the owner decided about these rules.
      /^docs\/06_status\/[^/]*(?:RATIFICATION|DECISION)[^/]*\.md$/u,
      // Rules that checks read, including the delegation switch. See isListedTestOnlyChange.
      /^docs\/05_operations\/[^/]*\.json$/u,
      /^scripts\/ops\/(?:approval-|concurrency|executor-result|merge|ops-merge|owner-reserved|p0|pre-merge|tier|truth-check)[^/]*\.(?:ts|cjs|mjs)$/u,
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

// Adding a test means editing package.json, and that must not need the owner.
// Everything else in the file decides what runs with production credentials.
const TEST_SCRIPT_LINE = /^[+-]\s*"(test(?::[\w:-]+)?)":\s*"((?:[^"\\]|\\.)*)",?\s*$/u;
const TEST_FILE = /^[\w./*][\w./*-]*\.test\.[cm]?[jt]sx?$/u;
const RUN_TESTS = 'tsx --test';
const ORDINARY_TESTS = `${RUN_TESTS} <files>`;

/**
 * A test script without its ordinary test files. What is left, in order, is what the script must
 * keep doing: the staging check before the live database tests, the other scripts it runs, its
 * options, and the tests that are reserved because they enforce a rule.
 */
function fixedPartOf(command) {
  return command
    .split(' && ')
    .map((step) => {
      const words = step.split(' ');
      const files = words.slice(2).map((word) => /^\\"(.+)\\"$/u.exec(word)?.[1] ?? word);
      // Position and quotes change what runs, so only `tsx --test` followed by nothing but whole
      // test files is open. Any other step is compared as it is.
      if (words.slice(0, 2).join(' ') !== RUN_TESTS || files.length === 0 || !files.every((file) => TEST_FILE.test(file))) {
        return step;
      }
      return [ORDINARY_TESTS, ...files.filter((file) => reservedGroupFor(file))].join(' ');
    })
    .filter((step, i, steps) => step !== ORDINARY_TESTS || steps[i - 1] !== ORDINARY_TESTS)
    .join(' && ');
}

/**
 * True when a package.json patch only adds or drops ordinary test files in existing `test` or
 * `test:*` scripts. A script that is new needs the owner: a second line with the name of an
 * existing script replaces it, and the patch does not show the first one.
 */
function isTestOnlyPackageJsonChange(patch) {
  if (typeof patch !== 'string') return false;
  const before = new Map();
  const after = new Map();
  for (const line of patch.split('\n').filter((text) => /^[+-]/u.test(text))) {
    const [, name, command] = TEST_SCRIPT_LINE.exec(line) ?? [];
    const side = line.startsWith('+') ? after : before;
    if (!name || side.has(name)) return false;
    side.set(name, fixedPartOf(command));
  }
  return after.size > 0 && after.size === before.size && [...after].every(([name, fixed]) => before.get(name) === fixed);
}

// Every new live database test must be listed in this file. The list grants no access: the
// credentials come from the workflow and the command, which are judged on their own. The file's
// production entrypoints and workflow modes, and every existing entry, still need the owner.
const DB_TEST_LIST = 'docs/05_operations/db-writer-classification.json';
const DB_TEST_LIST_START = '   "credentialed_tests": [';
const DB_TEST_ENTRY = [
  /^\+ {4}\{$/u,
  /^\+ {6}"path": "apps\/(?:[\w-]+\/)+[\w-]+(?:\.[\w-]+)*\.test\.ts",$/u,
  /^\+ {6}"owner": "[\w-]+",$/u,
  /^\+ {6}"execution": \["pnpm test:t1-proof:live"\]$/u,
  /^\+ {4}\},$/u,
];

/**
 * True when a patch of DB_TEST_LIST only adds whole entries at the top of `credentialed_tests`.
 * The unchanged line above them proves which list they are in, so an entry added anywhere else
 * in the file still needs the owner.
 */
function isListedTestOnlyChange(patch) {
  if (typeof patch !== 'string') return false;
  const lines = patch.split('\n');
  const changed = lines.filter((line) => /^[+-]/u.test(line));
  const first = lines.findIndex((line) => /^[+-]/u.test(line));
  return (
    changed.length > 0 &&
    changed.length % DB_TEST_ENTRY.length === 0 &&
    lines[first - 1] === DB_TEST_LIST_START &&
    changed.every((line, i) => lines[first + i] === line && DB_TEST_ENTRY[i % DB_TEST_ENTRY.length].test(line))
  );
}

/** True when the patch shows that a reserved file changed only in a part that is left open. */
function isOpenPartOnly(name, file) {
  if (file.previous_filename) return false;
  if (PACKAGE_JSON.test(name)) return isTestOnlyPackageJsonChange(file.patch);
  return name === DB_TEST_LIST && isListedTestOnlyChange(file.patch);
}

/**
 * Every reserved path in `files`, with why it is reserved. Accepts paths or
 * GitHub's file entries; only an entry can show that a change is limited to a part
 * that is left open.
 */
function findOwnerReservedPaths(files) {
  const found = [];
  for (const entry of files) {
    const file = typeof entry === 'string' ? { filename: entry } : entry;
    for (const name of [file.filename, file.previous_filename]) {
      const group = name ? reservedGroupFor(name) : null;
      if (!group) continue;
      if (isOpenPartOnly(name, file)) continue;
      found.push({ path: normalizePath(name), group: group.id, reason: group.reason });
    }
  }
  return found;
}

module.exports = { RESERVED_GROUPS, findOwnerReservedPaths };
