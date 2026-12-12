import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  classifyMainCommit,
  emergencyRecordReferencesSha,
  type CommitClassificationInput,
} from './direct-main-push-guard.js';
import { createTempWorkspace } from '../ops/temp-workspace.js';

const INCIDENT_SHA = '74eb6cd65da829cb969a4a7819494a1d3747ccb2';

function input(overrides: Partial<CommitClassificationInput> = {}): CommitClassificationInput {
  return {
    sha: INCIDENT_SHA,
    authorLogin: 'griff843',
    message: 'chore(proof): bind proof to merge SHA and add T1 runtime proof',
    associatedPrNumbers: [],
    ...overrides,
  };
}

// ── legitimate GitHub merge / squash merge commits ──────────────────────────────

test('classifyMainCommit: a commit with an associated PR is pr_merge, regardless of author', () => {
  const result = classifyMainCommit(input({ associatedPrNumbers: [1216] }));
  assert.strictEqual(result.code, 'pr_merge');
  assert.match(result.reason, /#1216/);
});

// ── explicitly authorized automation ─────────────────────────────────────────────

const LANE_CLOSE_MESSAGE = 'chore(lanes): close UTV2-9999 — lane closed, sync file removed';
const LANE_CLOSE_SCOPED_FILES = [
  'docs/06_status/lanes/UTV2-9999.json',
  'docs/06_status/proof/UTV2-9999/evidence.json',
  '.ops/sync/UTV2-9999.yml',
];

test('classifyMainCommit: github-actions[bot] with the allow-listed lane-close message AND only in-scope changed files is authorized_automation', () => {
  const result = classifyMainCommit(
    input({
      authorLogin: 'github-actions[bot]',
      message: LANE_CLOSE_MESSAGE,
      associatedPrNumbers: [],
      changedFiles: LANE_CLOSE_SCOPED_FILES,
    }),
  );
  assert.strictEqual(result.code, 'authorized_automation');
});

test('classifyMainCommit: the scheduled readiness-ledger commit is authorized only for the ledger file itself (UTV2-1626)', () => {
  const authorized = classifyMainCommit(
    input({
      authorLogin: 'github-actions[bot]',
      message: 'ops(readiness): refresh ledger [skip ci]',
      associatedPrNumbers: [],
      changedFiles: ['docs/06_status/readiness/readiness-score.json'],
    }),
  );
  assert.strictEqual(authorized.code, 'authorized_automation');

  const widened = classifyMainCommit(
    input({
      authorLogin: 'github-actions[bot]',
      message: 'ops(readiness): refresh ledger [skip ci]',
      associatedPrNumbers: [],
      changedFiles: ['docs/06_status/readiness/readiness-score.json', '.github/workflows/merge-gate.yml'],
    }),
  );
  assert.strictEqual(widened.code, 'unauthorized_direct_push');
});

test('classifyMainCommit: github-actions[bot] with an UNLISTED message pattern is NOT auto-authorized', () => {
  const result = classifyMainCommit(
    input({
      authorLogin: 'github-actions[bot]',
      message: 'chore: some other automated change not on the allow-list',
      associatedPrNumbers: [],
      changedFiles: LANE_CLOSE_SCOPED_FILES,
    }),
  );
  assert.strictEqual(result.code, 'unauthorized_direct_push');
});

test('classifyMainCommit: a human identity is never treated as automation even with a matching message text', () => {
  const result = classifyMainCommit(
    input({
      authorLogin: 'griff843',
      message: LANE_CLOSE_MESSAGE,
      associatedPrNumbers: [],
      changedFiles: LANE_CLOSE_SCOPED_FILES,
    }),
  );
  assert.strictEqual(result.code, 'unauthorized_direct_push');
});

// ── message pattern alone is never sufficient -- changed files must also match ──

test('classifyMainCommit: github-actions[bot] with the allow-listed message but a file OUTSIDE its known scope is NOT authorized_automation', () => {
  const result = classifyMainCommit(
    input({
      authorLogin: 'github-actions[bot]',
      message: LANE_CLOSE_MESSAGE,
      associatedPrNumbers: [],
      changedFiles: [...LANE_CLOSE_SCOPED_FILES, 'apps/api/src/server.ts'],
    }),
  );
  assert.strictEqual(result.code, 'unauthorized_direct_push');
});

test('classifyMainCommit: github-actions[bot] with the allow-listed message but NO changedFiles evidence is NOT authorized (never authorizes on message text alone)', () => {
  const result = classifyMainCommit(
    input({
      authorLogin: 'github-actions[bot]',
      message: LANE_CLOSE_MESSAGE,
      associatedPrNumbers: [],
      // changedFiles intentionally omitted
    }),
  );
  assert.strictEqual(result.code, 'unauthorized_direct_push');
});

// ── documented emergency exceptions ──────────────────────────────────────────────

function makeTmpIncidentsRoot(): { root: string; incidentsDir: string } {
  const root = createTempWorkspace('direct-main-push-guard-test-');
  const incidentsDir = path.join(root, 'docs', '06_status', 'INCIDENTS');
  fs.mkdirSync(incidentsDir, { recursive: true });
  return { root, incidentsDir };
}

test('emergencyRecordReferencesSha: true only when the file exists, is under INCIDENTS/, and mentions the SHA', () => {
  const { root, incidentsDir } = makeTmpIncidentsRoot();
  const recordPath = path.join(incidentsDir, 'INC-2026-01-01-example.md');
  fs.writeFileSync(recordPath, `mentions ${INCIDENT_SHA} as an emergency bypass`);

  assert.strictEqual(
    emergencyRecordReferencesSha('docs/06_status/INCIDENTS/INC-2026-01-01-example.md', INCIDENT_SHA, root),
    true,
  );
  assert.strictEqual(
    emergencyRecordReferencesSha('docs/06_status/INCIDENTS/does-not-exist.md', INCIDENT_SHA, root),
    false,
  );
  assert.strictEqual(
    emergencyRecordReferencesSha('docs/06_status/INCIDENTS/INC-2026-01-01-example.md', 'some-other-sha', root),
    false,
  );
});

test('emergencyRecordReferencesSha: refuses to follow a trailer path outside docs/06_status/INCIDENTS/', () => {
  const { root } = makeTmpIncidentsRoot();
  const outsidePath = path.join(root, 'secrets.env');
  fs.writeFileSync(outsidePath, INCIDENT_SHA);
  assert.strictEqual(emergencyRecordReferencesSha('../secrets.env', INCIDENT_SHA, root), false);
  assert.strictEqual(emergencyRecordReferencesSha('secrets.env', INCIDENT_SHA, root), false);
});

test('classifyMainCommit: a commit with a valid Emergency-Bypass-Record trailer is documented_emergency_exception', () => {
  const result = classifyMainCommit(
    input({
      message: [
        'fix(prod): emergency hotfix for live outage',
        '',
        'Emergency-Bypass-Record: docs/06_status/INCIDENTS/INC-2026-01-01-example.md',
      ].join('\n'),
    }),
    { checkEmergencyRecord: () => true },
  );
  assert.strictEqual(result.code, 'documented_emergency_exception');
});

test('classifyMainCommit: an Emergency-Bypass-Record trailer that does not resolve to a real, matching doc is still unauthorized', () => {
  const result = classifyMainCommit(
    input({
      message: [
        'chore(proof): bind proof to merge SHA',
        '',
        'Emergency-Bypass-Record: docs/06_status/INCIDENTS/does-not-exist.md',
      ].join('\n'),
    }),
    { checkEmergencyRecord: () => false },
  );
  assert.strictEqual(result.code, 'unauthorized_direct_push');
});

// ── unauthorized human direct pushes: the exact incident this guard was built for ─

test('classifyMainCommit: reproduces the real incident -- no PR, human author, no bypass trailer -> unauthorized_direct_push', () => {
  const result = classifyMainCommit(
    input({
      sha: INCIDENT_SHA,
      authorLogin: 'griff843',
      message:
        'chore(proof): UTV2-1533 bind proof to merge SHA and add T1 runtime proof\n\n' +
        'Binds evidence.json/verification.md to the real merge commit 8ca5acf3...',
      associatedPrNumbers: [],
    }),
  );
  assert.strictEqual(result.code, 'unauthorized_direct_push');
  assert.match(result.reason, /no associated PR/);
});

test('classifyMainCommit: an unknown/null author login with no PR is unauthorized_direct_push (fails closed, not silently trusted)', () => {
  const result = classifyMainCommit(input({ authorLogin: null, associatedPrNumbers: [] }));
  assert.strictEqual(result.code, 'unauthorized_direct_push');
});


// ── .claude/settings.json permissions (WORK-2026102601, R3) ─────────────────────
// Static regression guard for the defense-in-depth permission rules. These rules match command
// text, so interpreter wrappers can evade them; the primary boundaries are scoped credentials
// and server-side branch protection. This pins what the rules must keep stopping and what
// governed workflows must keep running. Harness behaviour (deny in default and
// bypassPermissions mode) is recorded in the lane proof, not re-run here.
//
// `permissions.ask` is an interactive confirmation prompt ONLY. It is not Griff's authorization
// and does not replace the governed production migration/change approval or any other reserved
// action (docs/mission/intent.md, DB_MIGRATION_WORKFLOW.md, SUPABASE_BRANCH_COST_POLICY.md):
// those operator-approval requirements remain binding and are verified independently of this file.
//
// The Supabase connector reaches a session under several server names (claude.ai connector,
// cloud/project server, a project `.mcp.json` server, and the desktop Code tab's connector id).
// Every rule is pinned under each of them. `execute_sql` can write (DML/DDL), so it prompts;
// a prompt is still not an authorization, and read-only isolation still needs connector scoping.
type Permissions = { deny?: string[]; ask?: string[] };

const settings = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), '.claude/settings.json'), 'utf8')) as {
  hooks?: unknown;
  permissions?: Permissions;
};
const deny = settings.permissions?.deny ?? [];
const ask = settings.permissions?.ask ?? [];

// `Bash(<pattern>)` where `*` matches any run of characters, anchored at both ends.
function bashPatterns(rules: string[]): RegExp[] {
  return rules
    .map((rule) => /^Bash\((.*)\)$/.exec(rule)?.[1])
    .filter((pattern): pattern is string => pattern !== undefined)
    .map((pattern) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`));
}
const matches = (rules: string[], command: string) => bashPatterns(rules).some((re) => re.test(command));

const MUST_DENY = [
  'git push origin main',
  'git push origin HEAD:main',
  'git push origin HEAD:refs/heads/main',
  'git push origin feature-x --force',
  'git push --force-with-lease origin feature-x',
  'git push -f origin feature-x',
  'git -C . push origin main',
  'git -c core.x=1 push origin main',
  "sh -c 'git push origin main'",
  "bash -c 'git push origin main'",
  'gh pr merge 1778 --admin --squash',
  'gh api -X DELETE repos/griff843/Unit-Talk-v2/git/refs/heads/x',
  'supabase db reset --linked',
  'supabase migration repair --status applied 20260101000000',
  'supabase functions deploy x',
  'supabase secrets set A=b',
  "curl -s -X POST http://127.0.0.1:9/api/discord/kill-switch -d '{}'",
  'curl -s -X POST http://127.0.0.1:9/api/picks/x/retry-delivery',
];
const MUST_ASK = ['supabase db push --project-ref abc', 'supabase db push --linked'];
const MUST_STILL_RUN = [
  'git push origin HEAD:claude/work-x-feature',
  'git push -u origin main-sync-fix',
  'git push origin work/utv2-1-fix',
  'git fetch origin && git pull --ff-only origin main',
  'gh pr merge 5 --squash --auto',
  'gh pr view 5 --json state',
  'gh api repos/griff843/Unit-Talk-v2/branches/main/protection',
  'supabase db reset',
  'supabase migration list --linked',
  'curl -s http://127.0.0.1:4000/health',
];
const SUPABASE_CONNECTOR_PREFIXES = [
  'mcp__claude_ai_Supabase__',
  'mcp__Supabase__',
  'mcp__supabase__',
  'mcp__99309464-e562-4e4e-bc37-2c66d6fe05f1__',
];
const forEveryConnector = (tools: string[]) =>
  SUPABASE_CONNECTOR_PREFIXES.flatMap((prefix) => tools.map((tool) => prefix + tool));
const MUST_DENY_TOOLS = forEveryConnector([
  'deploy_edge_function',
  'create_edge_function_secret',
  'create_branch',
  'merge_branch',
  'reset_branch',
  'rebase_branch',
  'create_project',
  'pause_project',
  'restore_project',
]);
const MUST_ASK_TOOLS = forEveryConnector(['execute_sql', 'apply_migration', 'delete_branch']);
const MUST_STAY_AVAILABLE_READ_TOOLS = forEveryConnector(['list_tables', 'query_logs', 'list_migrations']);

test('claude settings permissions: dangerous direct and wrapped commands are denied', () => {
  for (const command of MUST_DENY) {
    assert.ok(matches(deny, command), `not denied: ${command}`);
  }
});

// Interactive confirmation only: the prompt is not an authorization record and grants nothing.
test('claude settings permissions: operator-approval commands prompt interactively instead of being hard-denied', () => {
  for (const command of MUST_ASK) {
    assert.ok(matches(ask, command), `not ask-gated: ${command}`);
    assert.ok(!matches(deny, command), `hard-denied, would block the operator-authorized flow: ${command}`);
  }
});

test('claude settings permissions: governed engineering workflows are not blocked or prompted', () => {
  for (const command of MUST_STILL_RUN) {
    assert.ok(!matches(deny, command), `wrongly denied: ${command}`);
    assert.ok(!matches(ask, command), `wrongly prompted: ${command}`);
  }
});

test('claude settings permissions: listed Supabase MCP write tools are denied or prompt; read-only tools stay available', () => {
  for (const tool of MUST_DENY_TOOLS) assert.ok(deny.includes(tool), `not denied: ${tool}`);
  for (const tool of MUST_ASK_TOOLS) assert.ok(ask.includes(tool), `not ask-gated: ${tool}`);
  for (const tool of MUST_STAY_AVAILABLE_READ_TOOLS) {
    assert.ok(!deny.includes(tool) && !ask.includes(tool), `read tool restricted: ${tool}`);
  }
});

// execute_sql can write (DML/DDL): it must prompt, but stay usable, under every connector name.
test('claude settings permissions: execute_sql and apply_migration prompt and are not hard-denied under every connector name', () => {
  for (const tool of forEveryConnector(['execute_sql', 'apply_migration'])) {
    assert.ok(ask.includes(tool), `not ask-gated: ${tool}`);
    assert.ok(!deny.includes(tool), `hard-denied, would block the operator-authorized flow: ${tool}`);
  }
});

test('claude settings permissions: existing hooks are untouched by the permissions block', () => {
  assert.ok(settings.hooks, 'hooks block missing');
});

// ── MCP database-write guard hook (.claude/hooks/mcp-db-write-guard.mjs) ──
// Connector-independent: the hook is run exactly as Claude Code runs it (hook JSON on
// stdin, decision JSON on stdout) for every server name seen so far plus synthetic ones.
const MCP_GUARD_HOOK = path.resolve(process.cwd(), '.claude/hooks/mcp-db-write-guard.mjs');
const MCP_GUARD_COMMAND = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/mcp-db-write-guard.mjs"';
const OBSERVED_SERVER_SEGMENTS = [
  'claude_ai_Supabase',
  'Supabase',
  'supabase',
  '99309464-e562-4e4e-bc37-2c66d6fe05f1',
];
const SYNTHETIC_SERVER_SEGMENTS = [
  '0f0e0d0c-1111-4222-8333-444455556666',
  'plugin_acme_supabase',
  'claude_ai_Supabase_2',
  'my_server',
  'db',
];
const GUARDED_FINAL_SEGMENTS = [
  'execute_sql',
  'apply_migration',
  'delete_branch',
  'reset_branch',
  'merge_branch',
  'rebase_branch',
  'deploy_edge_function',
  'create_edge_function_secret',
  'pause_project',
  'restore_project',
];
const UNGUARDED_FINAL_SEGMENTS = ['list_tables', 'query_logs', 'list_migrations', 'get_advisors', 'search_docs'];

function runMcpGuard(stdin: string): { status: number | null; decision: string | null } {
  const result = spawnSync(process.execPath, [MCP_GUARD_HOOK], { input: stdin, encoding: 'utf8' });
  const out = result.stdout.trim();
  const decision = out === '' ? null : (JSON.parse(out).hookSpecificOutput?.permissionDecision ?? null);
  return { status: result.status, decision };
}

type HookEntry = { matcher?: string; hooks?: { type?: string; command?: string }[] };
const preToolUse = ((settings.hooks as { PreToolUse?: HookEntry[] } | undefined)?.PreToolUse ?? []);
const mcpGuardEntries = preToolUse.filter((entry) => entry.hooks?.some((hook) => hook.command === MCP_GUARD_COMMAND));

test('mcp-db-write-guard: registered once under PreToolUse with a matcher that reaches every MCP server name', () => {
  assert.equal(mcpGuardEntries.length, 1, 'mcp-db-write-guard must be registered exactly once');
  // Claude Code evaluates a matcher containing regex characters as an unanchored regular expression.
  const matcher = new RegExp(mcpGuardEntries[0].matcher ?? '^$', 'u');
  for (const server of [...OBSERVED_SERVER_SEGMENTS, ...SYNTHETIC_SERVER_SEGMENTS]) {
    for (const tool of GUARDED_FINAL_SEGMENTS) {
      const name = `mcp__${server}__${tool}`;
      assert.ok(matcher.test(name), `matcher does not reach ${name}`);
    }
  }
});

test('mcp-db-write-guard: asks for every guarded tool under observed and synthetic server names', () => {
  for (const server of [...OBSERVED_SERVER_SEGMENTS, ...SYNTHETIC_SERVER_SEGMENTS]) {
    for (const tool of GUARDED_FINAL_SEGMENTS) {
      const name = `mcp__${server}__${tool}`;
      const { status, decision } = runMcpGuard(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: {} }));
      assert.equal(status, 0, `hook exited ${status} for ${name}`);
      assert.equal(decision, 'ask', `not ask-gated by the hook: ${name}`);
    }
  }
});

test('mcp-db-write-guard: case and separator variants of a guarded tool still ask', () => {
  for (const name of ['mcp__x__executeSql', 'mcp__x__EXECUTE_SQL', 'mcp__x__execute-sql', 'mcp__x__ApplyMigration']) {
    assert.equal(runMcpGuard(JSON.stringify({ tool_name: name })).decision, 'ask', `variant not ask-gated: ${name}`);
  }
});

test('mcp-db-write-guard: read-only and non-MCP tools pass through without a decision', () => {
  for (const server of [...OBSERVED_SERVER_SEGMENTS, ...SYNTHETIC_SERVER_SEGMENTS]) {
    for (const tool of UNGUARDED_FINAL_SEGMENTS) {
      const name = `mcp__${server}__${tool}`;
      assert.deepEqual(runMcpGuard(JSON.stringify({ tool_name: name })), { status: 0, decision: null }, `wrongly gated: ${name}`);
    }
  }
  for (const name of ['Bash', 'Read', 'execute_sql', 'mcp__execute_sql_server__list_tables']) {
    assert.deepEqual(runMcpGuard(JSON.stringify({ tool_name: name })), { status: 0, decision: null }, `wrongly gated: ${name}`);
  }
});

test('mcp-db-write-guard: fails closed (asks) on unparseable or empty hook input', () => {
  assert.equal(runMcpGuard('not json').decision, 'ask');
  assert.equal(runMcpGuard('').decision, 'ask');
});

test('mcp-db-write-guard: the hook never allows or denies; it only adds a prompt', () => {
  const source = fs.readFileSync(MCP_GUARD_HOOK, 'utf8');
  assert.doesNotMatch(source, /permissionDecision:\s*'(allow|deny)'/u);
});
