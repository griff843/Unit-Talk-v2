// Agent-OS lane-state kit, built from griff843/Agent-OS@ffefd6b791f0dc5bc48e7cbad0f6b63b9fe41aaf. Generated: do not edit.
// Rebuild with: pnpm kit:build (scripts/lane-state-kit.mjs)
const __agentOsKitModuleUrl = new URL('./.agent-os-kit-module', import.meta.url).href;

// packages/core/src/agent-scoreboard.ts
import fs4 from "node:fs";
import path4 from "node:path";

// packages/core/src/shared.ts
import { spawnSync } from "node:child_process";
import fs3 from "node:fs";
import path3 from "node:path";

// packages/core/src/config.ts
import fs2 from "node:fs";
import path2 from "node:path";

// packages/core/src/paths.ts
import fs from "node:fs";
import path from "node:path";
function canonicalizePath(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) {
      return resolved;
    }
    return path.join(canonicalizePath(parent), path.basename(resolved));
  }
}
function toPortablePath(targetPath) {
  return targetPath.replaceAll("\\", "/");
}
function isPathInside(root, target) {
  const relative = path.relative(canonicalizePath(root), canonicalizePath(target));
  return relative === "" || !relative.startsWith("..") && !path.isAbsolute(relative);
}
function relativePortablePath(root, target) {
  return toPortablePath(path.relative(canonicalizePath(root), canonicalizePath(target)));
}
function relativeOrPortableAbsolute(root, target) {
  return isPathInside(root, target) ? relativePortablePath(root, target) : toPortablePath(path.resolve(target));
}

// packages/core/src/errors.ts
var AgentOsOperatorError = class extends Error {
  operator_error;
  constructor(payload) {
    super(payload.message);
    this.name = "AgentOsOperatorError";
    this.operator_error = payload;
  }
};
function operatorError(input) {
  return new AgentOsOperatorError({
    ok: false,
    code: input.code,
    reason: input.reason,
    message: input.message,
    details: input.details ?? {},
    next_actions: input.next_actions ?? defaultNextActions(input.code)
  });
}
function leaseConflictOperatorError(input) {
  return operatorError({
    code: "lease_conflict",
    reason: "file_scope_already_reserved",
    message: input.message,
    details: {
      issue_id: input.issue_id,
      conflicting_issue_id: input.conflicting_issue_id,
      overlapping_files: input.overlapping_files ?? []
    },
    next_actions: [
      "Choose a non-overlapping file scope.",
      "Wait for the active lane to close.",
      "Use the lease reclaim flow only if the existing lease is stale."
    ]
  });
}
function invalidCwdOperatorError(input) {
  return operatorError({
    code: "lease_invalid_cwd",
    reason: input.message.includes("isolated install missing") ? "package_touching_lane_requires_isolated_install" : "lane_execution_cwd_invalid",
    message: input.message.includes("isolated install missing") ? "This lane requires an isolated install, but node_modules is missing." : input.message,
    details: {
      cwd: input.cwd,
      missing_path: input.missing_path,
      file_scope: input.file_scope ?? [],
      validation_error: input.message
    },
    next_actions: input.message.includes("isolated install missing") ? [
      "Run pnpm install --frozen-lockfile in the worktree.",
      "Use --skip-install only when dependency_policy.package_install is not_required.",
      "Retry the lane after dependency setup is valid."
    ] : [
      "Verify the lane worktree exists.",
      "Verify the lease cwd, worktree_path, and execution_location.cwd agree.",
      "Run agent-os doctor after fixing the path."
    ]
  });
}
function invalidLaneTypeOperatorError(input) {
  return operatorError({
    code: "invalid_lane_type",
    reason: "lane_type_not_supported",
    message: `Invalid lane_type: ${input.lane_type}`,
    details: {
      lane_type: input.lane_type,
      field: input.field ?? "lane_type",
      allowed_lane_types: input.allowed
    },
    next_actions: [
      `Use one of: ${input.allowed.join(", ")}.`,
      'For source/test verification work, use lane_type "verification" unless the lane is general cleanup, then use "hygiene".',
      "Rerun the dry-run before executing the lane."
    ]
  });
}
function missingConfigOperatorError(input) {
  return operatorError({
    code: "agent_os_config_unavailable",
    reason: "missing_or_invalid_config",
    message: `Cannot load Agent-OS config: ${input.config_path}`,
    details: {
      // Structured payload paths are forward-slash on every platform.
      config_path: toPortablePath(input.config_path),
      validation_error: input.message
    },
    next_actions: [
      "Run agent-os init in this repository.",
      "Restore the missing config file.",
      "Fix invalid JSON or required config fields."
    ]
  });
}
function defaultNextActions(code) {
  if (code.startsWith("lease_")) {
    return ["Inspect active leases with agent-os board.", "Retry after resolving the lease state."];
  }
  return ["Review the error details.", "Retry the command after correcting the input or state."];
}

// packages/core/src/config.ts
var DEFAULT_ISSUE_PATTERN = "[A-Z][A-Z0-9]*-\\d+[A-Z]?";
var cachedConfig = null;
var cachedRoot = null;
function loadAgentOsConfig(root = findAgentOsRoot()) {
  if (cachedConfig && cachedRoot === root) {
    return cachedConfig;
  }
  const configPath = path2.join(root, ".agent-os", "config.json");
  if (!fs2.existsSync(configPath)) {
    cachedRoot = root;
    cachedConfig = defaultAgentOsConfig(path2.basename(root));
    return cachedConfig;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs2.readFileSync(configPath, "utf8"));
  } catch (error) {
    throw missingConfigOperatorError({
      config_path: configPath,
      message: error instanceof Error ? error.message : String(error)
    });
  }
  const errors = validateAgentOsConfig(parsed);
  if (errors.length > 0) {
    throw missingConfigOperatorError({
      config_path: configPath,
      message: errors.join("; ")
    });
  }
  cachedRoot = root;
  cachedConfig = parsed;
  return cachedConfig;
}
function resolveConfigPath(root, repoRelativePath) {
  return path2.join(root, repoRelativePath.replaceAll("\\", "/"));
}
function issueMatchesConfig(issueId, config) {
  return new RegExp(`^(?:${config.issue_pattern})$`, "u").test(issueId);
}
function defaultAgentOsConfig(projectName) {
  return {
    schema_version: 1,
    project_name: projectName,
    issue_pattern: DEFAULT_ISSUE_PATTERN,
    base_branch: "main",
    manifest_dir: ".agent-os/lanes",
    proof_dir: ".agent-os/proof",
    concurrency_config: ".agent-os/concurrency-config.json",
    package_manager: "pnpm",
    agent_brief_path: null,
    issue_url_template: null,
    verification: {
      default: ["pnpm verify"],
      T1: ["pnpm verify"],
      T2: ["pnpm verify"],
      T3: ["pnpm verify"]
    }
  };
}
function findAgentOsRoot(startDir = process.cwd()) {
  let current = path2.resolve(startDir);
  while (true) {
    if (fs2.existsSync(path2.join(current, ".agent-os", "config.json"))) {
      return current;
    }
    if (fs2.existsSync(path2.join(current, ".git"))) {
      return current;
    }
    const parent = path2.dirname(current);
    if (parent === current) {
      return process.cwd();
    }
    current = parent;
  }
}
function validateAgentOsConfig(config) {
  const errors = [];
  if (config.schema_version !== 1) errors.push("schema_version must be 1");
  for (const key of [
    "project_name",
    "issue_pattern",
    "base_branch",
    "manifest_dir",
    "proof_dir",
    "concurrency_config",
    "package_manager"
  ]) {
    if (typeof config[key] !== "string" || !config[key]?.trim()) {
      errors.push(`${key} must be a non-empty string`);
    }
  }
  if (!config.verification || !Array.isArray(config.verification.default)) {
    errors.push("verification.default must be an array");
  }
  try {
    if (config.issue_pattern) {
      new RegExp(`^(?:${config.issue_pattern})$`, "u");
    }
  } catch (error) {
    errors.push(`issue_pattern is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  return errors;
}

// packages/core/src/shared.ts
var CANONICAL_LANE_TYPES = [
  "runtime",
  "modeling",
  "verification",
  "hygiene",
  "migration",
  "governance",
  "delivery-ui",
  "data-canonical"
];
var LEGACY_LANE_TYPES = [
  "claude",
  "codex",
  "codex-cli",
  "codex-cloud"
];
var VALID_LANE_TYPES = [
  ...CANONICAL_LANE_TYPES,
  ...LEGACY_LANE_TYPES
];
var CANONICAL_LANE_TYPE_SET = new Set(CANONICAL_LANE_TYPES);
var VALID_LANE_TYPE_SET = new Set(VALID_LANE_TYPES);
var LANE_EXECUTORS = /* @__PURE__ */ new Set(["claude", "codex-cli", "codex-cloud"]);
var ROOT = getRepoRoot();
function agentOsConfig() {
  return loadAgentOsConfig(ROOT);
}
function manifestDir() {
  return resolveConfigPath(ROOT, agentOsConfig().manifest_dir);
}
var PREFLIGHT_DIR = path3.join(ROOT, ".out", "ops", "preflight");
var PREFLIGHT_BASELINE_CACHE_PATH = path3.join(
  PREFLIGHT_DIR,
  ".baseline-cache.json"
);
var CI_DOCTOR_DIR = path3.join(ROOT, ".out", "ops", "ci-doctor");
var BRANCH_PATTERN = /^(?<owner>[a-z][a-z0-9-]*)\/(?<issue>[a-z][a-z0-9]*-\d+[a-z]?)-(?<slug>[a-z0-9]+(?:-[a-z0-9]+)*)$/;
var LEGACY_DISPATCH_AUTO_PREFLIGHT_TOKEN = "dispatch-auto";
var ACTIVE_LOCK_STATUSES = /* @__PURE__ */ new Set([
  "started",
  "in_progress",
  "in_review",
  "blocked",
  "reopened"
]);
var MANIFEST_STATUSES = /* @__PURE__ */ new Set([
  "started",
  "in_progress",
  "in_review",
  "merged",
  "done",
  "blocked",
  "reopened"
]);
function getRepoRoot() {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    stdio: "pipe"
  });
  if (result.status !== 0) {
    return findAgentOsRoot();
  }
  return canonicalizePath(result.stdout.trim());
}
function nowIso() {
  return (/* @__PURE__ */ new Date()).toISOString();
}
function ensureDir(dirPath) {
  fs3.mkdirSync(dirPath, { recursive: true });
}
function relativeToRoot(targetPath) {
  return relativePortablePath(ROOT, targetPath);
}
function issueToManifestPath(issueId) {
  return path3.join(manifestDir(), `${issueId.toUpperCase()}.json`);
}
function parseArgs(argv) {
  const positionals = [];
  const flags = /* @__PURE__ */ new Map();
  const bools = /* @__PURE__ */ new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index];
    if (!current.startsWith("--")) {
      positionals.push(current);
      continue;
    }
    const keyValue = current.slice(2).split("=", 2);
    const key = keyValue[0];
    if (keyValue.length === 2) {
      pushFlag(flags, key, keyValue[1] ?? "");
      continue;
    }
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      bools.add(key);
      continue;
    }
    pushFlag(flags, key, next);
    index += 1;
  }
  return { positionals, flags, bools };
}
function pushFlag(flags, key, value) {
  const existing = flags.get(key) ?? [];
  existing.push(value);
  flags.set(key, existing);
}
function getFlag(flags, key) {
  return flags.get(key)?.at(-1);
}
function getFlags(flags, key) {
  return [...flags.get(key) ?? []];
}
function requireIssueId(issueId) {
  const normalized = issueId.toUpperCase();
  if (!issueMatchesConfig(normalized, agentOsConfig())) {
    throw new Error(`Invalid issue id: ${issueId}`);
  }
  return normalized;
}
function validateTier(tier) {
  if (tier === "T1" || tier === "T2" || tier === "T3") {
    return tier;
  }
  throw new Error(`Invalid tier: ${tier}`);
}
function isCanonicalLaneType(value) {
  return CANONICAL_LANE_TYPE_SET.has(value);
}
function isValidLaneType(value) {
  return VALID_LANE_TYPE_SET.has(value);
}
function parseCanonicalLaneType(value, field = "lane_type") {
  if (isCanonicalLaneType(value)) {
    return value;
  }
  throw invalidLaneTypeOperatorError({
    lane_type: value,
    field,
    allowed: [...CANONICAL_LANE_TYPES]
  });
}
function validateBranchName(branch) {
  if (branch !== branch.toLowerCase()) {
    throw new Error(`Branch must be lowercase: ${branch}`);
  }
  const match = branch.match(BRANCH_PATTERN);
  if (!match?.groups) {
    throw new Error(
      `Branch must match <owner>/<issue-id-lowercase>-<slug>: ${branch}`
    );
  }
  if (!issueMatchesConfig(match.groups.issue.toUpperCase(), agentOsConfig())) {
    throw new Error(`Branch issue id does not match configured issue pattern: ${branch}`);
  }
}
function worktreePathForBranch(branch) {
  return path3.join(ROOT, ".out", "worktrees", branch.replaceAll("/", "__"));
}
function preflightTokenPathForBranch(branch) {
  return path3.join(PREFLIGHT_DIR, `${branch}.json`);
}
function normalizeRepoRelativePath(input, options = {}) {
  let normalized = input.trim().replaceAll("\\", "/");
  normalized = normalized.replace(/^\.\/+/, "");
  normalized = normalized.replace(/\/{2,}/g, "/");
  if (!normalized) {
    throw new Error("File scope path cannot be empty");
  }
  if (normalized.includes("../") || normalized.startsWith("..")) {
    throw new Error(`Parent traversal is not allowed: ${input}`);
  }
  if (path3.posix.isAbsolute(normalized)) {
    throw new Error(`Absolute paths are not allowed in file scope: ${input}`);
  }
  if (/[*?[\]{}]/.test(normalized)) {
    throw new Error(`Glob patterns are not allowed in file scope: ${input}`);
  }
  if (options.requireExistingFile) {
    const absolute = path3.join(options.root ?? ROOT, normalized);
    if (!fs3.existsSync(absolute)) {
      throw new Error(`File scope path does not exist: ${normalized}`);
    }
    if (!fs3.statSync(absolute).isFile()) {
      throw new Error(`File scope must reference a file, not a directory: ${normalized}`);
    }
  }
  return normalized;
}
function normalizeFileScopePath(input, options = {}) {
  const normalized = normalizeRepoRelativePath(input, options);
  if (normalized.endsWith("/")) {
    throw new Error(`File scope must reference a concrete file, not a directory: ${normalized}`);
  }
  const absolute = path3.join(options.root ?? ROOT, normalized);
  if (fs3.existsSync(absolute) && !fs3.statSync(absolute).isFile()) {
    throw new Error(`File scope must reference a file, not a directory: ${normalized}`);
  }
  return normalized;
}
function normalizeFileScope(pathsToNormalize, options = {}) {
  const seen = /* @__PURE__ */ new Set();
  const normalized = pathsToNormalize.map((entry) => normalizeFileScopePath(entry, options));
  for (const filePath of normalized) {
    seen.add(filePath);
  }
  return [...seen].sort((left, right) => left.localeCompare(right));
}
function validatePreflightTokenPathValue(preflightToken, options = {}) {
  if (preflightToken.trim() === LEGACY_DISPATCH_AUTO_PREFLIGHT_TOKEN) {
    throw new Error("preflight_token must reference a real preflight token file, not dispatch-auto");
  }
  if (path3.win32.isAbsolute(preflightToken)) {
    throw new Error(`preflight_token must be a repo-relative path: ${preflightToken}`);
  }
  const normalized = normalizeRepoRelativePath(preflightToken);
  if (normalized !== preflightToken) {
    throw new Error(`preflight_token must be canonical: ${preflightToken}`);
  }
  if (options.requireExistingFile) {
    const absolute = path3.join(options.root ?? ROOT, normalized);
    if (!fs3.existsSync(absolute)) {
      throw new Error(`preflight_token file does not exist: ${normalized}`);
    }
    if (!fs3.statSync(absolute).isFile()) {
      throw new Error(`preflight_token must reference a file, not a directory: ${normalized}`);
    }
  }
  return normalized;
}
function defaultProofPaths(issueId, tier) {
  const proofRoot = path3.posix.join(agentOsConfig().proof_dir.replaceAll("\\", "/"), issueId);
  if (tier === "T1") {
    return [`${proofRoot}/evidence.json`];
  }
  if (tier === "T2") {
    return [`${proofRoot}/diff-summary.md`, `${proofRoot}/verification.md`];
  }
  return [];
}
function git(args, cwd = ROOT) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe"
  });
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim()
  };
}
function currentHeadSha(cwd = ROOT) {
  const result = git(["rev-parse", "HEAD"], cwd);
  if (!result.ok || !result.stdout) {
    throw new Error(`Unable to determine HEAD SHA: ${result.stderr || "unknown error"}`);
  }
  return result.stdout;
}
function branchExists(branch) {
  return git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
}
function worktreeExists(worktreePath) {
  return fs3.existsSync(worktreePath);
}
function createBranchAndWorktree(branch, worktreePath) {
  ensureDir(path3.dirname(worktreePath));
  const result = git(["worktree", "add", worktreePath, "-b", branch, agentOsConfig().base_branch]);
  if (!result.ok) {
    throw new Error(`Failed to create worktree: ${result.stderr}`);
  }
}
function parseJsonFile(filePath) {
  return JSON.parse(fs3.readFileSync(filePath, "utf8"));
}
function writeJsonFile(filePath, value) {
  ensureDir(path3.dirname(filePath));
  fs3.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}
`, "utf8");
}
function readManifest(issueId) {
  return parseJsonFile(issueToManifestPath(issueId));
}
function manifestExists(issueId) {
  return fs3.existsSync(issueToManifestPath(issueId));
}
function readAllManifestPaths() {
  if (!fs3.existsSync(manifestDir())) {
    return [];
  }
  return fs3.readdirSync(manifestDir()).filter((entry) => entry.endsWith(".json")).map((entry) => path3.join(manifestDir(), entry)).sort((left, right) => left.localeCompare(right));
}
function readAllManifests() {
  return readAllManifestPaths().map((filePath) => parseJsonFile(filePath));
}
function validateManifest(manifest, filePath, options = {}) {
  const errors = [];
  const sourcePath = filePath ? relativeToRoot(filePath) : `${manifest.issue_id}.json`;
  if (manifest.schema_version !== 1) {
    errors.push(`${sourcePath}: schema_version must be 1`);
  }
  if (!issueMatchesConfig(manifest.issue_id, agentOsConfig())) {
    errors.push(`${sourcePath}: issue_id must match configured issue pattern`);
  }
  if (!MANIFEST_STATUSES.has(manifest.status)) {
    errors.push(`${sourcePath}: status is invalid`);
  }
  if (!isValidLaneType(manifest.lane_type)) {
    errors.push(`${sourcePath}: lane_type is invalid`);
  }
  if (!["claude", "codex-cli", "pm"].includes(manifest.created_by)) {
    errors.push(`${sourcePath}: created_by is invalid`);
  }
  if (!["T1", "T2", "T3"].includes(manifest.tier)) {
    errors.push(`${sourcePath}: tier is invalid`);
  }
  if (!isPortableAbsolutePath(manifest.worktree_path)) {
    errors.push(`${sourcePath}: worktree_path must be absolute`);
  }
  if (manifest.execution_location) {
    if (!isPortableAbsolutePath(manifest.execution_location.cwd)) {
      errors.push(`${sourcePath}: execution_location.cwd must be absolute`);
    }
    if (normalizePortableAbsolutePath(manifest.execution_location.cwd) !== normalizePortableAbsolutePath(manifest.worktree_path)) {
      errors.push(`${sourcePath}: execution_location.cwd must match worktree_path`);
    }
    if (!["worktree", "main-control"].includes(manifest.execution_location.mode)) {
      errors.push(`${sourcePath}: execution_location.mode is invalid`);
    }
    if (!["not_required", "required", "verified"].includes(
      manifest.execution_location.package_install
    )) {
      errors.push(`${sourcePath}: execution_location.package_install is invalid`);
    }
    if (manifest.execution_location.dependency_policy) {
      const policy = manifest.execution_location.dependency_policy;
      if (!["not_required", "required", "verified"].includes(policy.package_install)) {
        errors.push(`${sourcePath}: execution_location.dependency_policy.package_install is invalid`);
      }
      if (!["package_touching", "skip_install", "non_package_scope", "preverified"].includes(
        policy.reason
      )) {
        errors.push(`${sourcePath}: execution_location.dependency_policy.reason is invalid`);
      }
      if (typeof policy.ran_install !== "boolean") {
        errors.push(`${sourcePath}: execution_location.dependency_policy.ran_install is invalid`);
      }
    }
  }
  try {
    validateBranchName(manifest.branch);
  } catch (error) {
    errors.push(`${sourcePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (manifest.base_branch !== agentOsConfig().base_branch) {
    errors.push(`${sourcePath}: base_branch must be ${agentOsConfig().base_branch}`);
  }
  if (!Array.isArray(manifest.files_changed)) {
    errors.push(`${sourcePath}: files_changed must be an array`);
  }
  if (!Array.isArray(manifest.file_scope_lock) || manifest.file_scope_lock.length === 0) {
    errors.push(`${sourcePath}: file_scope_lock must contain at least one file`);
  }
  if (!Array.isArray(manifest.expected_proof_paths)) {
    errors.push(`${sourcePath}: expected_proof_paths must be an array`);
  }
  if (!Array.isArray(manifest.blocked_by)) {
    errors.push(`${sourcePath}: blocked_by must be an array`);
  }
  if (!Array.isArray(manifest.truth_check_history)) {
    errors.push(`${sourcePath}: truth_check_history must be an array`);
  }
  if (!Array.isArray(manifest.reopen_history)) {
    errors.push(`${sourcePath}: reopen_history must be an array`);
  }
  if (!manifest.preflight_token) {
    errors.push(`${sourcePath}: preflight_token is required`);
  } else {
    try {
      validatePreflightTokenPathValue(manifest.preflight_token, {
        requireExistingFile: ACTIVE_LOCK_STATUSES.has(manifest.status),
        root: options.root
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!(manifest.preflight_token === LEGACY_DISPATCH_AUTO_PREFLIGHT_TOKEN && (manifest.status === "merged" || manifest.status === "done"))) {
        errors.push(`${sourcePath}: ${message}`);
      }
    }
  }
  if (!manifest.started_at || Number.isNaN(Date.parse(manifest.started_at))) {
    errors.push(`${sourcePath}: started_at must be ISO-8601`);
  }
  if (!manifest.heartbeat_at || Number.isNaN(Date.parse(manifest.heartbeat_at))) {
    errors.push(`${sourcePath}: heartbeat_at must be ISO-8601`);
  }
  if (manifest.closed_at !== null && Number.isNaN(Date.parse(manifest.closed_at))) {
    errors.push(`${sourcePath}: closed_at must be null or ISO-8601`);
  }
  if (filePath && path3.basename(filePath, ".json") !== manifest.issue_id) {
    errors.push(`${sourcePath}: filename must match issue_id`);
  }
  for (const entry of manifest.file_scope_lock ?? []) {
    try {
      const normalized = normalizeRepoRelativePath(entry);
      if (normalized !== entry) {
        errors.push(`${sourcePath}: file_scope_lock entry must be canonical: ${entry}`);
      }
    } catch (error) {
      errors.push(
        `${sourcePath}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  return errors;
}
function isPortableAbsolutePath(value) {
  return value === "." || path3.isAbsolute(value) || path3.win32.isAbsolute(value) || path3.posix.isAbsolute(value);
}
function normalizePortableAbsolutePath(value) {
  const normalized = value.replaceAll("\\", "/");
  if (path3.win32.isAbsolute(value)) {
    return normalized.replace(/^([A-Z]):/, (_, drive) => `${drive.toLowerCase()}:`);
  }
  if (path3.posix.isAbsolute(value)) {
    return path3.posix.normalize(normalized);
  }
  return path3.resolve(value).replaceAll("\\", "/");
}
function writeManifest(manifest) {
  const manifestPath = issueToManifestPath(manifest.issue_id);
  const errors = validateManifest(manifest, manifestPath);
  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }
  writeJsonFile(manifestPath, manifest);
}
function normalizeLockPath(p) {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}
function pathsOverlap(a, b) {
  const na = normalizeLockPath(a);
  const nb = normalizeLockPath(b);
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}
function activeManifestOverlap(issueId, requestedFiles) {
  for (const manifest of readAllManifests()) {
    if (manifest.issue_id === issueId) {
      continue;
    }
    if (!ACTIVE_LOCK_STATUSES.has(manifest.status)) {
      continue;
    }
    const overlappingFiles = requestedFiles.filter(
      (requested) => manifest.file_scope_lock.some((locked) => pathsOverlap(requested, locked))
    );
    if (overlappingFiles.length > 0) {
      return {
        issue_id: manifest.issue_id,
        overlapping_files: overlappingFiles
      };
    }
  }
  return null;
}
function validatePreflightToken(issueId, branch, currentHead) {
  const tokenPath = preflightTokenPathForBranch(branch);
  if (!fs3.existsSync(tokenPath)) {
    throw new Error(`Missing preflight token: ${relativeToRoot(tokenPath)}`);
  }
  const tokenRelativePath = validatePreflightTokenPathValue(relativeToRoot(tokenPath), {
    requireExistingFile: true
  });
  const token = parseJsonFile(tokenPath);
  if (token.schema_version !== 1) {
    throw new Error("Preflight token schema_version must be 1");
  }
  if (token.status !== "pass") {
    throw new Error("Preflight token status must be pass");
  }
  if (token.issue_id !== issueId) {
    throw new Error("Preflight token issue_id does not match requested issue");
  }
  if (token.branch !== branch) {
    throw new Error("Preflight token branch does not match requested branch");
  }
  if (token.head_sha !== currentHead) {
    throw new Error("Preflight token head_sha does not match current HEAD");
  }
  if (Number.isNaN(Date.parse(token.expires_at))) {
    throw new Error("Preflight token expires_at must be ISO-8601");
  }
  if ((/* @__PURE__ */ new Date()).getTime() >= new Date(token.expires_at).getTime()) {
    throw new Error("Preflight token is expired");
  }
  return {
    token,
    tokenPath,
    tokenRelativePath
  };
}
function emitJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}
`);
}
function createManifest(input) {
  const timestamp = input.now ?? nowIso();
  const preflightToken = validatePreflightTokenPathValue(input.preflight_token, {
    requireExistingFile: input.requireExistingPreflightToken
  });
  return {
    schema_version: 1,
    issue_id: input.issue_id,
    lane_type: input.lane_type ?? "runtime",
    executor: input.executor,
    tier: input.tier,
    worktree_path: input.worktree_path,
    branch: input.branch,
    base_branch: agentOsConfig().base_branch,
    commit_sha: null,
    pr_url: null,
    files_changed: [],
    file_scope_lock: input.file_scope_lock,
    expected_proof_paths: input.expected_proof_paths,
    status: input.status ?? "started",
    started_at: timestamp,
    heartbeat_at: timestamp,
    closed_at: null,
    blocked_by: [],
    preflight_token: preflightToken,
    created_by: input.created_by ?? "codex-cli",
    truth_check_history: [],
    reopen_history: []
  };
}

// packages/core/src/agent-scoreboard.ts
var DONE_STATUSES = /* @__PURE__ */ new Set(["done", "merged", "closed", "cancelled", "abandoned"]);
var SUCCESS_STATUSES = /* @__PURE__ */ new Set(["done", "merged", "closed"]);
var STALE_MS = 24 * 60 * 60 * 1e3;
function agentName(lane) {
  return lane.created_by?.trim() || lane.lane_type?.trim() || "unknown";
}
function isActive(lane) {
  return !DONE_STATUSES.has(lane.status);
}
function parseTime(input) {
  if (!input) return null;
  const value = new Date(input).getTime();
  return Number.isFinite(value) ? value : null;
}
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const midpoint = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[midpoint];
  return (sorted[midpoint - 1] + sorted[midpoint]) / 2;
}
function hasTruthFailure(lane) {
  return (lane.truth_check_history ?? []).some((entry) => {
    const verdict = entry.verdict?.toLowerCase();
    return verdict === "fail" || entry.exit_code != null && entry.exit_code !== 0;
  });
}
function buildAgentScoreboard(lanes, now = /* @__PURE__ */ new Date()) {
  const nowMs = now.getTime();
  const groups = /* @__PURE__ */ new Map();
  for (const lane of lanes) {
    const key = agentName(lane);
    groups.set(key, [...groups.get(key) ?? [], lane]);
  }
  const agents = [];
  let activeLaneCount = 0;
  let staleLaneCount = 0;
  let missingClosedAtCount = 0;
  let truthFailureCount = 0;
  for (const [agent, agentLanes] of [...groups.entries()].sort(
    ([left], [right]) => left.localeCompare(right)
  )) {
    const cycleHours = [];
    let activeLanes = 0;
    let doneLanes = 0;
    let staleLanes = 0;
    let missingClosedAt = 0;
    let truthFailures = 0;
    for (const lane of agentLanes) {
      const active = isActive(lane);
      if (active) {
        activeLanes += 1;
        activeLaneCount += 1;
        const heartbeat = parseTime(lane.heartbeat_at);
        if (heartbeat == null || nowMs - heartbeat > STALE_MS) {
          staleLanes += 1;
          staleLaneCount += 1;
        }
      }
      if (SUCCESS_STATUSES.has(lane.status)) {
        doneLanes += 1;
        if (!lane.closed_at) {
          missingClosedAt += 1;
          missingClosedAtCount += 1;
        }
      }
      if (hasTruthFailure(lane)) {
        truthFailures += 1;
        truthFailureCount += 1;
      }
      const started = parseTime(lane.started_at);
      const closed = parseTime(lane.closed_at);
      if (started != null && closed != null && closed >= started) {
        cycleHours.push((closed - started) / 36e5);
      }
    }
    agents.push({
      agent,
      total_lanes: agentLanes.length,
      active_lanes: activeLanes,
      done_lanes: doneLanes,
      stale_lanes: staleLanes,
      missing_closed_at: missingClosedAt,
      truth_failures: truthFailures,
      stale_rate: activeLanes === 0 ? 0 : staleLanes / activeLanes,
      missing_closed_at_rate: doneLanes === 0 ? 0 : missingClosedAt / doneLanes,
      truth_failure_rate: agentLanes.length === 0 ? 0 : truthFailures / agentLanes.length,
      median_cycle_hours: median(cycleHours)
    });
  }
  return {
    generated_at: now.toISOString(),
    lane_count: lanes.length,
    active_lane_count: activeLaneCount,
    stale_lane_count: staleLaneCount,
    missing_closed_at_count: missingClosedAtCount,
    truth_failure_count: truthFailureCount,
    agents
  };
}
function readLanes(dir = path4.join(ROOT, "docs", "06_status", "lanes")) {
  if (!fs4.existsSync(dir)) return [];
  return fs4.readdirSync(dir).filter((entry) => entry.endsWith(".json")).map((entry) => {
    const raw = fs4.readFileSync(path4.join(dir, entry), "utf8");
    return JSON.parse(raw);
  });
}
function formatPct(value) {
  return `${(value * 100).toFixed(1)}%`;
}
function printHuman(report) {
  console.log(`Agent Scoreboard - ${report.generated_at}`);
  console.log("=".repeat(72));
  console.log(
    `lanes=${report.lane_count} active=${report.active_lane_count} stale=${report.stale_lane_count} missing_closed_at=${report.missing_closed_at_count} truth_failures=${report.truth_failure_count}`
  );
  console.log("");
  for (const agent of report.agents) {
    const cycle = agent.median_cycle_hours == null ? "n/a" : `${agent.median_cycle_hours.toFixed(1)}h`;
    console.log(
      `${agent.agent.padEnd(14)} total=${String(agent.total_lanes).padStart(3)} active=${String(agent.active_lanes).padStart(2)} stale=${formatPct(agent.stale_rate).padStart(6)} missing_closed_at=${formatPct(agent.missing_closed_at_rate).padStart(6)} truth_fail=${formatPct(agent.truth_failure_rate).padStart(6)} median_cycle=${cycle}`
    );
  }
}
function main() {
  const { bools } = parseArgs(process.argv.slice(2));
  const report = buildAgentScoreboard(readLanes());
  if (bools.has("json")) {
    emitJson(report);
    return;
  }
  printHuman(report);
}
if (process.argv[1]?.endsWith("agent-scoreboard.ts")) {
  main();
}

// packages/core/src/concurrency-config.ts
import fs5 from "node:fs";
import path5 from "node:path";
import { fileURLToPath } from "node:url";
var SCRIPT_ROOT = findRepoRoot(path5.dirname(fileURLToPath(__agentOsKitModuleUrl)));
var CONFIG_FILE_PATH = path5.join(
  SCRIPT_ROOT,
  ".agent-os",
  "concurrency-config.json"
);
var _cached = null;
function loadConcurrencyConfig() {
  if (_cached !== null) return _cached;
  try {
    _cached = JSON.parse(fs5.readFileSync(CONFIG_FILE_PATH, "utf8"));
    return _cached;
  } catch (error) {
    throw missingConfigOperatorError({
      config_path: CONFIG_FILE_PATH,
      message: `${error instanceof Error ? error.message : String(error)}. Ensure .agent-os/concurrency-config.json exists.`
    });
  }
}
function findRepoRoot(startDir) {
  let current = path5.resolve(startDir);
  while (true) {
    if (fs5.existsSync(path5.join(current, ".git")) || fs5.existsSync(path5.join(current, ".agent-os"))) {
      return current;
    }
    const parent = path5.dirname(current);
    if (parent === current) {
      return process.cwd();
    }
    current = parent;
  }
}
function getEffectiveConfig(config, now = /* @__PURE__ */ new Date()) {
  const trial = config.trial;
  const trialActive = trial !== void 0 && trial.enabled === true && (trial.allowed_until === null || new Date(trial.allowed_until) > now);
  if (trialActive && trial !== void 0) {
    return {
      ...config,
      total: trial.total,
      executors: { claude: trial.executors.claude, codex: trial.executors.codex },
      trial_active: true,
      trial_expires_at: trial.allowed_until,
      base_total: config.total,
      base_executors: { claude: config.executors.claude, codex: config.executors.codex },
      trial_safe_types_only: trial.safe_types_only
    };
  }
  return {
    ...config,
    total: config.total,
    executors: { claude: config.executors.claude, codex: config.executors.codex },
    trial_active: false,
    trial_expires_at: null,
    base_total: config.total,
    base_executors: { claude: config.executors.claude, codex: config.executors.codex },
    trial_safe_types_only: config.trial?.safe_types_only ?? []
  };
}

// packages/core/src/dependency-policy.ts
var DEFAULT_PACKAGE_INSTALL_COMMAND = "pnpm install --frozen-lockfile";
var PACKAGE_TOUCHING_PREFIXES = [
  "apps/api/",
  "apps/worker/",
  "apps/ingestor/",
  "packages/"
];
var PACKAGE_TOUCHING_FILES = /* @__PURE__ */ new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json"
]);
function buildDependencyPolicy(fileScope, options = {}) {
  const packageTouching = laneRequiresIsolatedInstall(fileScope);
  const setupCommand = packageTouching ? DEFAULT_PACKAGE_INSTALL_COMMAND : null;
  if (options.skipInstall) {
    return {
      package_install: "not_required",
      reason: "skip_install",
      setup_command: setupCommand,
      ran_install: false
    };
  }
  if (options.installVerified) {
    return {
      package_install: "verified",
      reason: "preverified",
      setup_command: setupCommand,
      ran_install: options.ranInstall ?? false
    };
  }
  if (packageTouching) {
    return {
      package_install: "required",
      reason: "package_touching",
      setup_command: setupCommand,
      ran_install: false
    };
  }
  return {
    package_install: "not_required",
    reason: "non_package_scope",
    setup_command: null,
    ran_install: false
  };
}
function policyRequiresIsolatedInstall(policy) {
  return policy.package_install !== "not_required";
}
function normalizeDependencyPolicy(input) {
  if (input.dependencyPolicy) {
    return input.dependencyPolicy;
  }
  if (input.packageInstall === "not_required") {
    return buildDependencyPolicy(input.fileScope, {
      skipInstall: laneRequiresIsolatedInstall(input.fileScope)
    });
  }
  if (input.packageInstall === "verified") {
    return buildDependencyPolicy(input.fileScope, {
      installVerified: true
    });
  }
  return buildDependencyPolicy(input.fileScope);
}
function laneRequiresIsolatedInstall(fileScope) {
  return fileScope.some((filePath) => isPackageTouchingPath(filePath));
}
function isPackageTouchingPath(filePath) {
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  return PACKAGE_TOUCHING_FILES.has(normalized) || PACKAGE_TOUCHING_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

// packages/core/src/execution-packet.ts
import fs7 from "node:fs";
import path7 from "node:path";
import { pathToFileURL } from "node:url";

// packages/core/src/lane-execution.ts
import { spawnSync as spawnSync2 } from "node:child_process";
import fs6 from "node:fs";
import path6 from "node:path";
function normalizeExecutionCwd(input) {
  return path6.resolve(input).replaceAll("\\", "/");
}
function buildLaneExecutionLocation(cwd, fileScope, options = {}) {
  const policy = buildDependencyPolicy(fileScope, {
    installVerified: options.installVerified,
    skipInstall: options.skipInstall || options.packageInstall === "not_required",
    ranInstall: options.ranInstall
  });
  const normalizedCwd = normalizeExecutionCwd(cwd);
  return {
    mode: options.mode ?? "worktree",
    cwd: normalizedCwd,
    package_install: policy.package_install,
    setup_command: policy.setup_command,
    main_checkout_control_only: true,
    dependency_policy: policy
  };
}
function validateExecutionCwd(expectedCwd, actualCwd = process.cwd()) {
  const expected = normalizeExecutionCwd(expectedCwd);
  const actual = normalizeExecutionCwd(actualCwd);
  return expected === actual ? [] : [`wrong cwd: expected ${expected}, actual ${actual}`];
}
function validateLeaseCwdCoherence(input) {
  const errors = [];
  const leaseCwd = normalizeExecutionCwd(input.lease_cwd);
  if (input.worktree_path && normalizeExecutionCwd(input.worktree_path) !== leaseCwd) {
    errors.push("worktree_path must match lease cwd");
  }
  if (input.execution_location?.cwd && normalizeExecutionCwd(input.execution_location.cwd) !== leaseCwd) {
    errors.push("execution_location.cwd must match lease cwd");
  }
  return errors;
}
function validateLaneCwd(input) {
  const errors = [];
  const cwd = normalizeExecutionCwd(input.cwd);
  if (!fs6.existsSync(cwd)) {
    return [`cwd does not exist: ${cwd}`];
  }
  if (!fs6.statSync(cwd).isDirectory()) {
    return [`cwd is not a directory: ${cwd}`];
  }
  if (!policyRequiresIsolatedInstall(
    normalizeDependencyPolicy({
      fileScope: input.fileScope,
      packageInstall: input.packageInstall,
      dependencyPolicy: input.dependencyPolicy
    })
  ) || !laneRequiresIsolatedInstall(input.fileScope)) {
    return errors;
  }
  const nodeModulesPath = path6.join(cwd, "node_modules");
  if (!fs6.existsSync(nodeModulesPath)) {
    errors.push(
      `isolated install missing: ${relativeOrAbsolute(nodeModulesPath)}`
    );
    return errors;
  }
  const nodeModulesStat = fs6.lstatSync(nodeModulesPath);
  if (nodeModulesStat.isSymbolicLink()) {
    errors.push(
      `node_modules must not be a symlink or junction: ${relativeOrAbsolute(nodeModulesPath)}`
    );
  }
  const laneNodeModulesRealPath = fs6.realpathSync(nodeModulesPath);
  const mainNodeModulesPath = path6.join(ROOT, "node_modules");
  if (fs6.existsSync(mainNodeModulesPath) && fs6.realpathSync(mainNodeModulesPath) === laneNodeModulesRealPath && normalizeExecutionCwd(cwd) !== normalizeExecutionCwd(ROOT)) {
    errors.push(
      "node_modules must not resolve to the main checkout node_modules"
    );
  }
  if (input.requireInstallVerified && errors.length === 0) {
    const pnpmDir = path6.join(nodeModulesPath, ".pnpm");
    if (!fs6.existsSync(pnpmDir)) {
      errors.push(
        `isolated pnpm install is not verified: ${relativeOrAbsolute(pnpmDir)} missing`
      );
    }
  }
  return errors;
}
function prepareLaneExecutionDirectory(input) {
  const runner = input.runner ?? spawnSync2;
  const executionLocation = buildLaneExecutionLocation(
    input.cwd,
    input.fileScope
  );
  const initialErrors = validateLaneCwd({
    cwd: executionLocation.cwd,
    fileScope: input.fileScope,
    requireInstallVerified: false
  }).filter((error) => !error.startsWith("isolated install missing:"));
  if (initialErrors.length > 0) {
    throw new Error(initialErrors.join("; "));
  }
  const isDetachedWorktree = normalizeExecutionCwd(executionLocation.cwd) !== normalizeExecutionCwd(ROOT);
  const worktreeNeedsInstall = isDetachedWorktree && !fs6.existsSync(path6.join(executionLocation.cwd, "node_modules"));
  if (!worktreeNeedsInstall && executionLocation.package_install !== "required") {
    return {
      execution_location: executionLocation,
      ran_install: false
    };
  }
  const result = runner("pnpm", ["install", "--frozen-lockfile"], {
    cwd: executionLocation.cwd,
    encoding: "utf8",
    stdio: "pipe"
  });
  if (result.status !== 0) {
    throw new Error(
      `pnpm install --frozen-lockfile failed in ${executionLocation.cwd}: ${result.stderr || result.stdout || "unknown error"}`
    );
  }
  if (executionLocation.package_install === "required") {
    const installErrors = validateLaneCwd({
      cwd: executionLocation.cwd,
      fileScope: input.fileScope,
      requireInstallVerified: true
    });
    if (installErrors.length > 0) {
      throw new Error(installErrors.join("; "));
    }
  }
  return {
    execution_location: {
      ...executionLocation,
      package_install: "verified",
      dependency_policy: buildDependencyPolicy(input.fileScope, {
        installVerified: true,
        ranInstall: true
      })
    },
    ran_install: true
  };
}
function relativeOrAbsolute(targetPath) {
  return relativeOrPortableAbsolute(ROOT, targetPath);
}

// packages/core/src/execution-packet.ts
var TEST_TIMESTAMP = "2000-01-01T00:00:00.000Z";
var EXECUTION_LOCATION_MAP = {
  claude: "Claude Code (interactive)",
  "codex-cli": "Codex CLI (autonomous)",
  "codex-cloud": "Codex Cloud (autonomous)"
};
var TIER_VERIFICATION_MAP = {
  T1: ["type-check", "test", "test:db", "runtime-proof", "evidence-bundle"],
  T2: ["type-check", "test", "issue-specific verification"],
  T3: ["type-check", "test"]
};
function generateExecutionPacket(manifest) {
  const issueId = manifest.issue_id;
  const tier = manifest.tier ?? "unknown";
  const expectedProofPaths = manifest.expected_proof_paths ?? [];
  const config = loadAgentOsConfig(ROOT);
  const packageManager = config.package_manager;
  const dependencyPolicy = normalizeDependencyPolicy({
    fileScope: manifest.file_scope_lock ?? [],
    packageInstall: manifest.execution_location?.package_install,
    setupCommand: manifest.execution_location?.setup_command,
    dependencyPolicy: manifest.execution_location?.dependency_policy
  });
  const setupCommand = dependencyPolicy.setup_command ?? `${packageManager} install --frozen-lockfile`;
  return {
    issue_id: issueId,
    title: issueId,
    project: config.project_name,
    tier,
    lane_type: manifest.lane_type ?? "unknown",
    branch: manifest.branch,
    execution_location: deriveExecutionLocation(manifest.executor),
    cwd: manifest.execution_location?.cwd ?? manifest.worktree_path,
    cwd_guard_command: `cd "${manifest.execution_location?.cwd ?? manifest.worktree_path}"`,
    worktree_entrypoint: `cd "${manifest.execution_location?.cwd ?? manifest.worktree_path}" && ${setupCommand}`,
    dependency_setup: {
      package_install: dependencyPolicy.package_install,
      reason: dependencyPolicy.reason,
      setup_command: dependencyPolicy.setup_command,
      ran_install: dependencyPolicy.ran_install,
      main_checkout_control_only: manifest.execution_location?.main_checkout_control_only ?? true
    },
    allowed_file_scope: [...manifest.file_scope_lock ?? []],
    tier_c_warnings: collectTierCWarnings(manifest.file_scope_lock ?? []),
    blockers: [...manifest.blocked_by ?? []],
    required_verification: buildRequiredVerification(tier, expectedProofPaths),
    expected_proof_paths: [...expectedProofPaths],
    closeout_instructions: [
      ...verificationCommandsForTier(tier, config).map((command) => `Run ${command} and ensure it passes`),
      `Open PR for ${issueId}`,
      `After merge, close the lane with agent-os lane close --issue ${issueId}`
    ],
    repo_brief: loadRepoBrief(),
    source_of_truth: {
      linear_url: config.issue_url_template?.replace("{issue}", issueId) ?? "N/A",
      branch: manifest.branch,
      manifest_path: relativeToRoot(issueToManifestPath(issueId))
    },
    generated_at: packetTimestamp()
  };
}
function assertExecutionPacketCwd(packet, actualCwd = process.cwd()) {
  const errors = validateExecutionCwd(packet.cwd, actualCwd);
  if (errors.length > 0) {
    throw new Error(errors.join("; "));
  }
}
function deriveExecutionLocation(executor) {
  if (!executor) {
    return "Unknown";
  }
  return EXECUTION_LOCATION_MAP[executor] ?? "Unknown";
}
function collectTierCWarnings(fileScopeLock) {
  const warnings = [];
  for (const filePath of fileScopeLock) {
    if (filePath.startsWith("packages/domain/")) {
      warnings.push(`Tier C path requires PM approval before editing: ${filePath} (packages/domain/)`);
      continue;
    }
    if (filePath.startsWith("packages/config/")) {
      warnings.push(`Tier C path requires PM approval before editing: ${filePath} (packages/config/)`);
      continue;
    }
    if (/^supabase\/migrations\/[^/]+\.sql$/u.test(filePath)) {
      warnings.push(`Tier C migration path requires PM approval before editing: ${filePath}`);
    }
  }
  return warnings;
}
function buildRequiredVerification(tier, expectedProofPaths) {
  const config = loadAgentOsConfig(ROOT);
  const configured = tier === "T1" ? config.verification.T1 : tier === "T2" ? config.verification.T2 : tier === "T3" ? config.verification.T3 : void 0;
  const values = [...configured ?? config.verification.default ?? TIER_VERIFICATION_MAP[tier] ?? ["type-check", "test"]];
  for (const proofPath of expectedProofPaths) {
    if (!values.includes(proofPath)) {
      values.push(proofPath);
    }
  }
  return values;
}
function loadRepoBrief() {
  if (process.env.UNIT_TALK_TEST_MODE === "1" || process.env.NODE_ENV === "test") {
    return "[test-brief-stub]";
  }
  const config = loadAgentOsConfig(ROOT);
  if (!config.agent_brief_path) {
    return "[agent brief not configured]";
  }
  try {
    const briefPath = path7.join(ROOT, config.agent_brief_path);
    return fs7.readFileSync(briefPath, "utf8");
  } catch {
    return `[agent brief not found: ${config.agent_brief_path}]`;
  }
}
function verificationCommandsForTier(tier, config) {
  if (tier === "T1") return config.verification.T1 ?? config.verification.default;
  if (tier === "T2") return config.verification.T2 ?? config.verification.default;
  if (tier === "T3") return config.verification.T3 ?? config.verification.default;
  return config.verification.default;
}
function packetTimestamp() {
  if (process.env.UNIT_TALK_TEST_MODE === "1" || process.env.NODE_ENV === "test") {
    return TEST_TIMESTAMP;
  }
  return (/* @__PURE__ */ new Date()).toISOString();
}
function main2() {
  const { positionals, bools } = parseArgs(process.argv.slice(2));
  const issueId = positionals[0];
  if (!issueId) {
    throw new Error("Usage: npx tsx scripts/ops/execution-packet.ts <ISSUE-ID> [--enforce-cwd]");
  }
  const packet = generateExecutionPacket(readManifest(issueId));
  if (bools.has("enforce-cwd")) {
    assertExecutionPacketCwd(packet);
  }
  emitJson(packet);
}
var argv1 = process.argv[1] ?? "";
if (argv1 && __agentOsKitModuleUrl === pathToFileURL(path7.resolve(argv1)).href) {
  try {
    main2();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitJson({
      ok: false,
      code: "execution_packet_error",
      message,
      cwd: ROOT
    });
    process.exit(1);
  }
}

// packages/core/src/registry-lock.ts
import fs8 from "node:fs";
import os from "node:os";
import path8 from "node:path";
var REGISTRY_LOCK_FILE = ".registry.lock";
var heldLocks = /* @__PURE__ */ new Map();
function withRegistryLock(registryDir, run, options = {}) {
  const lockPath = path8.join(registryDir, REGISTRY_LOCK_FILE);
  const depth = heldLocks.get(lockPath) ?? 0;
  if (depth > 0) {
    heldLocks.set(lockPath, depth + 1);
    try {
      return run();
    } finally {
      heldLocks.set(lockPath, depth);
    }
  }
  fs8.mkdirSync(registryDir, { recursive: true });
  const timeoutMs = options.timeoutMs ?? 15e3;
  const pollMs = options.pollMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs8.openSync(lockPath, "wx");
    } catch (error) {
      const code = error.code;
      if (!isContention(code)) throw error;
      if (code === "EEXIST" && breakAbandonedLock(lockPath)) continue;
      if (Date.now() >= deadline) {
        const recovering = fs8.existsSync(`${lockPath}.recover`) ? `; stale-lock recovery file ${lockPath}.recover is present (a process may have died while recovering; remove it only after checking no agent-os process is running)` : "";
        const detail = code === "EEXIST" ? "" : ` (last error ${code})`;
        throw new Error(
          `Lease registry is locked by ${describeOwner(lockPath)} (${lockPath})${detail}; refusing to proceed after ${timeoutMs} ms${recovering}`
        );
      }
      sleepSync(pollMs);
    }
  }
  const owner = { host: os.hostname(), pid: process.pid, acquired_at: (/* @__PURE__ */ new Date()).toISOString() };
  try {
    fs8.writeSync(fd, JSON.stringify(owner));
  } finally {
    fs8.closeSync(fd);
  }
  heldLocks.set(lockPath, 1);
  try {
    return run();
  } finally {
    heldLocks.delete(lockPath);
    fs8.rmSync(lockPath, { force: true });
  }
}
function breakAbandonedLock(lockPath) {
  const owner = readOwner(lockPath);
  if (!owner || owner.host !== os.hostname() || owner.pid === process.pid || processExists(owner.pid)) {
    return false;
  }
  const recoveryPath = `${lockPath}.recover`;
  let recoveryFd;
  try {
    recoveryFd = fs8.openSync(recoveryPath, "wx");
  } catch (error) {
    if (isContention(error.code)) return false;
    throw error;
  }
  try {
    fs8.writeSync(recoveryFd, JSON.stringify({ host: os.hostname(), pid: process.pid }));
    const current = readOwner(lockPath);
    if (!current || current.host !== owner.host || current.pid !== owner.pid || current.acquired_at !== owner.acquired_at || processExists(current.pid)) {
      return false;
    }
    fs8.rmSync(lockPath, { force: true });
    return true;
  } finally {
    fs8.closeSync(recoveryFd);
    fs8.rmSync(recoveryPath, { force: true });
  }
}
function isContention(code, platform = process.platform) {
  if (code === "EEXIST") return true;
  return platform === "win32" && (code === "EPERM" || code === "EACCES");
}
function readOwner(lockPath) {
  try {
    const parsed = JSON.parse(fs8.readFileSync(lockPath, "utf8"));
    return typeof parsed.pid === "number" && typeof parsed.host === "string" ? parsed : null;
  } catch {
    return null;
  }
}
function describeOwner(lockPath) {
  const owner = readOwner(lockPath);
  return owner ? `pid ${owner.pid} on ${owner.host} since ${owner.acquired_at}` : "an unknown process";
}
function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// packages/core/src/lease-registry.ts
import fs9 from "node:fs";
import os2 from "node:os";
import path9 from "node:path";
import { pathToFileURL as pathToFileURL2 } from "node:url";
var DELEGATION_LEASE_PREFIX = "DELEGATION-";
function isDelegationGuard(issueId) {
  return issueId.toUpperCase().startsWith(DELEGATION_LEASE_PREFIX);
}
function delegationGuardRefusal(issueId) {
  return {
    ok: false,
    code: "lease_delegation_guard",
    message: `${issueId} guards a partition lent to shared lane state; end it with agent-os lanes undelegate, which reconciles the shared side first`
  };
}
var LOCAL_ADMISSION_FENCE = ".local-admission-closed";
function readLocalAdmissionFence(registryDir = LEASE_REGISTRY_DIR) {
  const file = path9.join(registryDir, LOCAL_ADMISSION_FENCE);
  if (!fs9.existsSync(file)) return null;
  try {
    return JSON.parse(fs9.readFileSync(file, "utf8"));
  } catch {
    return { schema_version: 1, reason: `unreadable ${LOCAL_ADMISSION_FENCE}`, request_id: "", not_after: "", closed_at: "" };
  }
}
var DEFAULT_TTL_MS = 4 * 60 * 60 * 1e3;
var EXECUTOR_TTL_MS = {
  claude: 48 * 60 * 60 * 1e3,
  "codex-cli": DEFAULT_TTL_MS,
  "codex-cloud": DEFAULT_TTL_MS
};
var ACTIVE_NON_RECLAIMED = /* @__PURE__ */ new Set(["active", "stale_reclaim_required"]);
var VALID_EXECUTORS = /* @__PURE__ */ new Set(["claude", "codex-cli", "codex-cloud"]);
var VALID_STATUSES = /* @__PURE__ */ new Set([
  "active",
  "stale_reclaim_required",
  "reclaimed",
  "released"
]);
var LEASE_REGISTRY_DIR = path9.join(ROOT, ".ops", "leases");
function leaseTtlMsForExecutor(executor) {
  return EXECUTOR_TTL_MS[executor];
}
function defaultLeaseOwner(sessionId = process.env.CODEX_SESSION_ID) {
  return {
    user: os2.userInfo().username || "unknown",
    host: os2.hostname() || "unknown",
    pid: process.pid,
    session_id: sessionId?.trim() || `${os2.hostname()}:${process.pid}`
  };
}
function leasePathForIssue(issueId, registryDir = LEASE_REGISTRY_DIR) {
  return path9.join(registryDir, `${issueId.toUpperCase()}.json`);
}
function readAllLeases(registryDir = LEASE_REGISTRY_DIR) {
  if (!fs9.existsSync(registryDir)) {
    return [];
  }
  return fs9.readdirSync(registryDir).filter((entry) => entry.endsWith(".json")).sort((left, right) => left.localeCompare(right)).map((entry) => {
    const leasePath = path9.join(registryDir, entry);
    const lease = JSON.parse(fs9.readFileSync(leasePath, "utf8"));
    const errors = validateLease(lease);
    if (errors.length > 0) {
      throw new Error(`${relativePathOrAbsolute(leasePath)}: ${errors.join("; ")}`);
    }
    return lease;
  });
}
function writeLeaseAtomic(leasePath, lease, tempSuffix = `${process.pid}.${Date.now()}.tmp`) {
  const errors = validateLease(lease);
  if (errors.length > 0) {
    throw new Error(errors.join("; "));
  }
  ensureDir(path9.dirname(leasePath));
  const tempPath = `${leasePath}.${tempSuffix}`;
  fs9.writeFileSync(tempPath, `${JSON.stringify(lease, null, 2)}
`, "utf8");
  fs9.renameSync(tempPath, leasePath);
}
function reserveLeaseUnlocked(input, options = {}) {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  const now = options.now ?? /* @__PURE__ */ new Date();
  const missingFields = missingReservationFields(input);
  if (missingFields.length > 0) {
    return {
      ok: false,
      code: "lease_missing_required_fields",
      message: `Missing required lease fields: ${missingFields.join(", ")}`,
      missing_fields: missingFields
    };
  }
  if (typeof input.issue_id === "string" && isDelegationGuard(input.issue_id)) return delegationGuardRefusal(input.issue_id);
  const fence = readLocalAdmissionFence(registryDir);
  if (fence) {
    return {
      ok: false,
      code: "lease_admission_closed",
      message: `This registry admits no new lease: ${fence.reason}${fence.request_id ? ` (request ${fence.request_id})` : ""}`
    };
  }
  const issueId = requireIssueId(input.issue_id ?? "");
  const branch = input.branch ?? "";
  const executor = input.executor;
  const cwd = input.cwd ?? "";
  const owner = input.owner ?? defaultLeaseOwner();
  const requestedScope = input.file_scope_lock ?? [];
  if (!executor || !VALID_EXECUTORS.has(executor)) {
    return {
      ok: false,
      code: "lease_missing_required_fields",
      message: `Invalid executor: ${input.executor}`,
      missing_fields: ["executor"]
    };
  }
  const heartbeatAt = input.heartbeat_at ?? now.toISOString();
  const expiresAt = input.expires_at ?? new Date(now.getTime() + (input.ttl_ms ?? leaseTtlMsForExecutor(executor))).toISOString();
  let fileScopeLock;
  try {
    fileScopeLock = normalizeFileScopeForLease(requestedScope);
  } catch (error) {
    return {
      ok: false,
      code: "lease_missing_required_fields",
      message: error instanceof Error ? error.message : String(error)
    };
  }
  const cwdErrors = validateLaneCwd({
    cwd,
    fileScope: fileScopeLock,
    packageInstall: input.execution_location?.package_install,
    dependencyPolicy: input.execution_location?.dependency_policy
  });
  const coherenceErrors = validateLeaseCwdCoherence({
    lease_cwd: cwd,
    worktree_path: input.worktree_path,
    execution_location: input.execution_location
  });
  const executionErrors = [...cwdErrors, ...coherenceErrors];
  if (executionErrors.length > 0) {
    const message = executionErrors.join("; ");
    return {
      ok: false,
      code: "lease_invalid_cwd",
      message,
      operator_error: invalidCwdOperatorError({
        message,
        cwd,
        missing_path: message.match(/isolated install missing: ([^;]+)/)?.[1],
        file_scope: fileScopeLock
      }).operator_error
    };
  }
  const lease = {
    schema_version: 1,
    issue_id: issueId,
    branch,
    executor,
    cwd: normalizeCwd(cwd),
    worktree_path: input.worktree_path ? normalizeCwd(input.worktree_path) : void 0,
    execution_location: input.execution_location ? { cwd: normalizeCwd(input.execution_location.cwd) } : void 0,
    file_scope_lock: fileScopeLock,
    heartbeat_at: heartbeatAt,
    expires_at: expiresAt,
    owner,
    status: "active"
  };
  const leaseErrors = validateLease(lease);
  if (leaseErrors.length > 0) {
    return {
      ok: false,
      code: "lease_missing_required_fields",
      message: `Invalid lease reservation: ${leaseErrors.join("; ")}`
    };
  }
  let existingLeases;
  try {
    existingLeases = readAllLeases(registryDir);
  } catch (error) {
    return {
      ok: false,
      code: "lease_invalid_existing",
      message: error instanceof Error ? error.message : String(error)
    };
  }
  const staleLeases = markExpiredActiveLeases(existingLeases, now, registryDir);
  for (const existing of existingLeases) {
    if (!ACTIVE_NON_RECLAIMED.has(existing.status)) {
      continue;
    }
    const overlappingFiles = overlappingScope(fileScopeLock, existing.file_scope_lock);
    if (overlappingFiles.length === 0) {
      continue;
    }
    const sameLease = existing.issue_id === lease.issue_id && existing.branch === lease.branch && existing.executor === lease.executor && existing.cwd === lease.cwd;
    if (sameLease && existing.status === "active") {
      const leasePath2 = leasePathForIssue(issueId, registryDir);
      writeLeaseAtomic(leasePath2, lease);
      return {
        ok: true,
        code: "lease_renewed",
        lease,
        lease_path: relativePathOrAbsolute(leasePath2),
        stale_leases: staleLeases
      };
    }
    return {
      ok: false,
      code: existing.status === "stale_reclaim_required" ? "lease_stale_reclaim_required" : "lease_conflict",
      message: existing.status === "stale_reclaim_required" ? `Expired lease for ${existing.issue_id} requires explicit reclaim` : `Requested scope overlaps active lease for ${existing.issue_id}`,
      conflicting_lease: existing,
      overlapping_files: overlappingFiles,
      stale_leases: staleLeases,
      operator_error: existing.status === "stale_reclaim_required" ? operatorError({
        code: "lease_stale_reclaim_required",
        reason: "stale_lease_requires_explicit_reclaim",
        message: `Expired lease for ${existing.issue_id} requires explicit reclaim`,
        details: {
          issue_id: issueId,
          conflicting_issue_id: existing.issue_id,
          overlapping_files: overlappingFiles
        },
        next_actions: [
          "Inspect the stale lease before reclaiming it.",
          "Use the lease reclaim flow only after confirming the owning lane is inactive."
        ]
      }).operator_error : leaseConflictOperatorError({
        message: `Requested scope overlaps active lease for ${existing.issue_id}`,
        issue_id: issueId,
        conflicting_issue_id: existing.issue_id,
        overlapping_files: overlappingFiles
      }).operator_error
    };
  }
  const leasePath = leasePathForIssue(issueId, registryDir);
  writeLeaseAtomic(leasePath, lease);
  return {
    ok: true,
    code: "lease_reserved",
    lease,
    lease_path: relativePathOrAbsolute(leasePath),
    stale_leases: staleLeases
  };
}
function heartbeatLeaseUnlocked(input, options = {}) {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  const now = options.now ?? /* @__PURE__ */ new Date();
  const issueId = requireIssueId(input.issue_id ?? "");
  if (isDelegationGuard(issueId)) return delegationGuardRefusal(issueId);
  const leasePath = leasePathForIssue(issueId, registryDir);
  if (!fs9.existsSync(leasePath)) {
    return {
      ok: false,
      code: "lease_invalid_existing",
      message: `Lease not found: ${issueId}`
    };
  }
  let lease;
  try {
    lease = JSON.parse(fs9.readFileSync(leasePath, "utf8"));
    const errors = validateLease(lease);
    if (errors.length > 0) {
      throw new Error(errors.join("; "));
    }
  } catch (error) {
    return {
      ok: false,
      code: "lease_invalid_existing",
      message: error instanceof Error ? error.message : String(error)
    };
  }
  const requestedCwd = input.cwd ? normalizeCwd(input.cwd) : void 0;
  if (input.branch && lease.branch !== input.branch || input.executor && lease.executor !== input.executor || requestedCwd && lease.cwd !== requestedCwd) {
    return {
      ok: false,
      code: "lease_conflict",
      message: `Heartbeat target does not match lease ${issueId}`,
      conflicting_lease: lease
    };
  }
  const staleLeases = markExpiredActiveLeases([lease], now, registryDir);
  if (lease.status === "stale_reclaim_required") {
    return {
      ok: false,
      code: "lease_stale_reclaim_required",
      message: `Expired lease for ${lease.issue_id} requires explicit reclaim`,
      conflicting_lease: lease,
      stale_leases: staleLeases
    };
  }
  if (lease.status !== "active") {
    return {
      ok: false,
      code: "lease_conflict",
      message: `Heartbeat requires active lease for ${issueId}, got ${lease.status}`,
      conflicting_lease: lease
    };
  }
  const heartbeatAt = input.heartbeat_at ?? now.toISOString();
  const ttlMs = input.ttl_ms ?? leaseTtlMsForExecutor(lease.executor);
  const updated = {
    ...lease,
    owner: input.owner ?? lease.owner,
    heartbeat_at: heartbeatAt,
    expires_at: new Date(new Date(heartbeatAt).getTime() + ttlMs).toISOString(),
    status: "active"
  };
  writeLeaseAtomic(leasePath, updated);
  return {
    ok: true,
    code: "lease_renewed",
    lease: updated,
    lease_path: relativePathOrAbsolute(leasePath),
    stale_leases: staleLeases
  };
}
function reclaimLeaseUnlocked(input, options = {}) {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  const now = options.now ?? /* @__PURE__ */ new Date();
  const issueId = requireIssueId(input.issue_id ?? "");
  if (isDelegationGuard(issueId)) return delegationGuardRefusal(issueId);
  if (!input.actor || !input.reason) {
    const missing = [
      ...!input.actor ? ["actor"] : [],
      ...!input.reason ? ["reason"] : []
    ];
    return {
      ok: false,
      code: "lease_missing_required_fields",
      message: `Missing required lease reclaim fields: ${missing.join(", ")}`,
      missing_fields: missing
    };
  }
  const leasePath = leasePathForIssue(issueId, registryDir);
  if (!fs9.existsSync(leasePath)) {
    return {
      ok: false,
      code: "lease_invalid_existing",
      message: `Lease not found: ${issueId}`
    };
  }
  const lease = JSON.parse(fs9.readFileSync(leasePath, "utf8"));
  const errors = validateLease(lease);
  if (errors.length > 0) {
    return {
      ok: false,
      code: "lease_invalid_existing",
      message: errors.join("; ")
    };
  }
  const expired = new Date(lease.expires_at).getTime() <= now.getTime();
  if (lease.status === "active" && !expired) {
    return {
      ok: false,
      code: "lease_conflict",
      message: `Lease ${issueId} is not stale and cannot be reclaimed`,
      conflicting_lease: lease
    };
  }
  const reclaimed = {
    ...lease,
    status: "reclaimed",
    reclaim_history: [
      ...lease.reclaim_history ?? [],
      {
        reclaimed_at: input.reclaimed_at ?? now.toISOString(),
        reclaimed_by: input.actor,
        reason: input.reason,
        previous_owner: lease.owner,
        previous_status: lease.status,
        last_heartbeat_at: lease.heartbeat_at,
        locked_files: lease.file_scope_lock,
        branch: lease.branch,
        branch_status: input.branch_status ?? "unknown",
        pr_status: input.pr_status ?? "unknown"
      }
    ]
  };
  writeLeaseAtomic(leasePath, reclaimed);
  return {
    ok: true,
    code: "lease_reclaimed",
    lease: reclaimed,
    lease_path: relativePathOrAbsolute(leasePath),
    stale_leases: []
  };
}
function releaseLeaseUnlocked(input, options = {}) {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  const now = options.now ?? /* @__PURE__ */ new Date();
  const issueId = requireIssueId(input.issue_id ?? "");
  if (isDelegationGuard(issueId)) return delegationGuardRefusal(issueId);
  if (!input.actor || !input.reason) {
    const missing = [
      ...!input.actor ? ["actor"] : [],
      ...!input.reason ? ["reason"] : []
    ];
    return {
      ok: false,
      code: "lease_missing_required_fields",
      message: `Missing required lease release fields: ${missing.join(", ")}`,
      missing_fields: missing
    };
  }
  const leasePath = leasePathForIssue(issueId, registryDir);
  if (!fs9.existsSync(leasePath)) {
    return {
      ok: false,
      code: "lease_invalid_existing",
      message: `Lease not found: ${issueId}`
    };
  }
  const lease = JSON.parse(fs9.readFileSync(leasePath, "utf8"));
  const errors = validateLease(lease);
  if (errors.length > 0) {
    return {
      ok: false,
      code: "lease_invalid_existing",
      message: errors.join("; ")
    };
  }
  const released = {
    ...lease,
    status: "released",
    reclaim_history: [
      ...lease.reclaim_history ?? [],
      {
        reclaimed_at: input.released_at ?? now.toISOString(),
        reclaimed_by: input.actor,
        reason: `released: ${input.reason}`,
        previous_owner: lease.owner,
        previous_status: lease.status,
        last_heartbeat_at: lease.heartbeat_at,
        locked_files: lease.file_scope_lock,
        branch: lease.branch,
        branch_status: "released_by_owner",
        pr_status: "released_by_owner"
      }
    ]
  };
  writeLeaseAtomic(leasePath, released);
  return {
    ok: true,
    code: "lease_released",
    lease: released,
    lease_path: relativePathOrAbsolute(leasePath),
    stale_leases: []
  };
}
function reserveLease(input, options = {}) {
  return withRegistryLock(options.registryDir ?? LEASE_REGISTRY_DIR, () => reserveLeaseUnlocked(input, options));
}
function heartbeatLease(input, options = {}) {
  return withRegistryLock(options.registryDir ?? LEASE_REGISTRY_DIR, () => heartbeatLeaseUnlocked(input, options));
}
function reclaimLease(input, options = {}) {
  return withRegistryLock(options.registryDir ?? LEASE_REGISTRY_DIR, () => reclaimLeaseUnlocked(input, options));
}
function releaseLease(input, options = {}) {
  return withRegistryLock(options.registryDir ?? LEASE_REGISTRY_DIR, () => releaseLeaseUnlocked(input, options));
}
function buildLeaseStaleReport(registryDir = LEASE_REGISTRY_DIR, now = /* @__PURE__ */ new Date()) {
  const leases = readAllLeases(registryDir);
  const stale = markExpiredActiveLeases(leases, now, registryDir).concat(leases.filter((lease) => lease.status === "stale_reclaim_required"));
  const unique = new Map(stale.map((lease) => [lease.issue_id, lease]));
  return {
    schema_version: 1,
    run_at: now.toISOString(),
    stale_count: unique.size,
    leases: [...unique.values()].map((lease) => ({
      issue_id: lease.issue_id,
      executor: lease.executor,
      branch: lease.branch,
      cwd: lease.cwd,
      heartbeat_at: lease.heartbeat_at,
      expires_at: lease.expires_at,
      threshold_ms: leaseTtlMsForExecutor(lease.executor),
      status: lease.status,
      owner: lease.owner,
      file_scope_lock: lease.file_scope_lock
    }))
  };
}
function validateLease(input) {
  const errors = [];
  if (!isRecord(input)) {
    return ["lease must be an object"];
  }
  if (input.schema_version !== 1) {
    errors.push("schema_version must be 1");
  }
  requireString(input, "issue_id", errors);
  requireString(input, "branch", errors);
  requireString(input, "cwd", errors);
  if (typeof input.worktree_path === "string" && input.worktree_path.trim() === "") {
    errors.push("worktree_path must be non-empty when present");
  }
  if (isRecord(input.execution_location)) {
    requireString(input.execution_location, "cwd", errors, "execution_location.cwd");
  }
  requireString(input, "heartbeat_at", errors);
  requireString(input, "expires_at", errors);
  if (typeof input.executor !== "string" || !VALID_EXECUTORS.has(input.executor)) {
    errors.push("executor is required and must be valid");
  }
  if (typeof input.status !== "string" || !VALID_STATUSES.has(input.status)) {
    errors.push("status is required and must be valid");
  }
  if (input.reclaim_history !== void 0 && !Array.isArray(input.reclaim_history)) {
    errors.push("reclaim_history must be an array when present");
  }
  if (!Array.isArray(input.file_scope_lock) || input.file_scope_lock.length === 0) {
    errors.push("file_scope_lock must contain at least one path");
  } else if (input.file_scope_lock.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
    errors.push("file_scope_lock entries must be non-empty strings");
  }
  if (!isRecord(input.owner)) {
    errors.push("owner is required");
  } else {
    requireString(input.owner, "user", errors, "owner.user");
    requireString(input.owner, "host", errors, "owner.host");
    if (typeof input.owner.pid !== "number" || !Number.isInteger(input.owner.pid)) {
      errors.push("owner.pid is required and must be an integer");
    }
    requireString(input.owner, "session_id", errors, "owner.session_id");
  }
  for (const dateField of ["heartbeat_at", "expires_at"]) {
    const value = input[dateField];
    if (typeof value === "string" && Number.isNaN(Date.parse(value))) {
      errors.push(`${dateField} must be ISO-8601`);
    }
  }
  if (typeof input.cwd === "string") {
    const coherenceErrors = validateLeaseCwdCoherence({
      lease_cwd: input.cwd,
      worktree_path: typeof input.worktree_path === "string" ? input.worktree_path : void 0,
      execution_location: isRecord(input.execution_location) && typeof input.execution_location.cwd === "string" ? { cwd: input.execution_location.cwd } : void 0
    });
    errors.push(...coherenceErrors);
  }
  return errors;
}
function markExpiredActiveLeases(leases, now, registryDir) {
  const staleLeases = [];
  for (const lease of leases) {
    if (lease.status !== "active") {
      continue;
    }
    if (new Date(lease.expires_at).getTime() > now.getTime()) {
      continue;
    }
    lease.status = "stale_reclaim_required";
    staleLeases.push(lease);
    writeLeaseAtomic(leasePathForIssue(lease.issue_id, registryDir), lease);
  }
  return staleLeases;
}
function missingReservationFields(input) {
  const missing = [];
  if (!input.issue_id) missing.push("issue_id");
  if (!input.branch) missing.push("branch");
  if (!input.executor) missing.push("executor");
  if (!input.cwd) missing.push("cwd");
  if (!input.owner) missing.push("owner");
  if (!Array.isArray(input.file_scope_lock) || input.file_scope_lock.length === 0) {
    missing.push("file_scope_lock");
  }
  return missing;
}
function normalizeCwd(input) {
  return normalizeExecutionCwd(path9.isAbsolute(input) ? input : path9.resolve(ROOT, input));
}
function normalizeFileScopeForLease(pathsToNormalize) {
  return normalizeFileScope(pathsToNormalize);
}
function overlapsPath(left, right) {
  const lhs = normalizeLockPattern(left);
  const rhs = normalizeLockPattern(right);
  if (lhs === "" || rhs === "") return true;
  return lhs === rhs || lhs.startsWith(`${rhs}/`) || rhs.startsWith(`${lhs}/`);
}
function overlappingScope(left, right) {
  return left.filter((leftPath) => right.some((rightPath) => overlapsPath(leftPath, rightPath)));
}
function normalizeLockPattern(input) {
  let normalized = path9.posix.normalize(input.trim().replaceAll("\\", "/"));
  normalized = normalized.replace(/(?:\/\*\*)+$/, "").replace(/\/+$/, "");
  if (normalized === "." || normalized === "**") return "";
  return normalized.replace(/^\.\//, "");
}
function requireString(input, key, errors, label = key) {
  if (typeof input[key] !== "string" || input[key].trim() === "") {
    errors.push(`${label} is required`);
  }
}
function isRecord(input) {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}
function relativePathOrAbsolute(targetPath) {
  return relativeOrPortableAbsolute(ROOT, targetPath);
}
function parseTtlMinutes(input) {
  if (!input) {
    return void 0;
  }
  const minutes = Number.parseInt(input, 10);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error(`Invalid --ttl-minutes: ${input}`);
  }
  return minutes * 60 * 1e3;
}
function runCli() {
  const { positionals, flags, bools } = parseArgs(process.argv.slice(2));
  const command = positionals[0] ?? "";
  try {
    if (command === "heartbeat") {
      const result2 = heartbeatLease({
        issue_id: getFlag(flags, "issue"),
        branch: getFlag(flags, "branch"),
        executor: getFlag(flags, "executor"),
        cwd: getFlag(flags, "cwd"),
        owner: defaultLeaseOwner(getFlag(flags, "session-id")),
        ttl_ms: parseTtlMinutes(getFlag(flags, "ttl-minutes"))
      });
      emitJson(result2);
      process.exitCode = result2.ok ? 0 : 1;
      return;
    }
    if (command === "reclaim") {
      const result2 = reclaimLease({
        issue_id: getFlag(flags, "issue"),
        actor: getFlag(flags, "actor") ?? "",
        reason: getFlag(flags, "reason") ?? "",
        branch_status: getFlag(flags, "branch-status"),
        pr_status: getFlag(flags, "pr-status")
      });
      emitJson(result2);
      process.exitCode = result2.ok ? 0 : 1;
      return;
    }
    if (command === "release") {
      const result2 = releaseLease({
        issue_id: getFlag(flags, "issue"),
        actor: getFlag(flags, "actor") ?? "",
        reason: getFlag(flags, "reason") ?? ""
      });
      emitJson(result2);
      process.exitCode = result2.ok ? 0 : 1;
      return;
    }
    if (command === "report") {
      const report = buildLeaseStaleReport();
      if (bools.has("json")) {
        emitJson(report);
      } else {
        console.log(`[ops:lease report] stale_count=${report.stale_count}`);
        for (const lease of report.leases) {
          console.log(
            `  [STALE] ${lease.issue_id} ${lease.executor} ${lease.branch} heartbeat=${lease.heartbeat_at} cwd=${lease.cwd}`
          );
        }
      }
      process.exitCode = 0;
      return;
    }
    if (command !== "reserve") {
      throw new Error("Usage: pnpm ops:lease <reserve|heartbeat|reclaim|release|report> --issue UTV2-### --branch <branch> --executor <executor> --cwd <path> --files <path>");
    }
    const result = reserveLease({
      issue_id: getFlag(flags, "issue"),
      branch: getFlag(flags, "branch"),
      executor: getFlag(flags, "executor"),
      cwd: getFlag(flags, "cwd") ?? ROOT,
      worktree_path: getFlag(flags, "worktree-path"),
      execution_location: getFlag(flags, "execution-cwd") ? { cwd: getFlag(flags, "execution-cwd") } : void 0,
      file_scope_lock: getFlags(flags, "files"),
      owner: defaultLeaseOwner(getFlag(flags, "session-id")),
      ttl_ms: parseTtlMinutes(getFlag(flags, "ttl-minutes"))
    });
    emitJson(result);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    emitJson({
      ok: false,
      code: "lease_cli_failed",
      message: error instanceof Error ? error.message : String(error)
    });
    process.exitCode = 1;
  }
}
var argv12 = process.argv[1] ?? "";
if (argv12 && __agentOsKitModuleUrl === pathToFileURL2(path9.resolve(argv12)).href) {
  runCli();
}

// packages/core/src/merge-mutex.ts
import fs10 from "node:fs";
import os3 from "node:os";
import path10 from "node:path";
import { pathToFileURL as pathToFileURL3 } from "node:url";
var DEFAULT_TTL_MS2 = 60 * 60 * 1e3;
var VALID_STATUSES2 = /* @__PURE__ */ new Set([
  "held",
  "stale_reclaim_required",
  "released"
]);
var MERGE_LOCK_PATH = path10.join(ROOT, ".ops", "merge-lock.json");
function requireSupportedMergeSerialization() {
  const max = loadConcurrencyConfig().merge_serialized_max;
  if (max === 1) {
    return null;
  }
  return {
    ok: false,
    code: "merge_lock_config_unsupported",
    message: `Unsupported merge_serialized_max=${max}. The merge mutex currently enforces exactly one serialized merge at a time.`
  };
}
function defaultMergeLockOwner(sessionId = process.env.CODEX_SESSION_ID) {
  return {
    user: os3.userInfo().username || "unknown",
    host: os3.hostname() || "unknown",
    pid: process.pid,
    session_id: sessionId?.trim() || `${os3.hostname()}:${process.pid}`
  };
}
function acquireMergeLock(input, options = {}) {
  const lockPath = options.lockPath ?? MERGE_LOCK_PATH;
  return withMergeAdmission(lockPath, options.registryDir, () => acquireUnfenced(input, { ...options, lockPath }));
}
function withMergeAdmission(lockPath, registryDir, run) {
  return withRegistryLock(mergeLockGuardDir(lockPath), () => {
    let registries;
    try {
      const bound = readMergeLockRegistries(lockPath);
      const fallback = lockPath === MERGE_LOCK_PATH ? LEASE_REGISTRY_DIR : path10.join(path10.dirname(lockPath), "leases");
      registries = /* @__PURE__ */ new Set([
        ...bound,
        ...registryDir ? [path10.resolve(registryDir)] : bound.length === 0 ? [path10.resolve(fallback)] : []
      ]);
    } catch (error) {
      return {
        ok: false,
        code: "merge_lock_admission_closed",
        message: `Cannot read the registries bound to this merge lock: ${error instanceof Error ? error.message : String(error)}`
      };
    }
    for (const dir of registries) {
      let fence;
      try {
        fence = readLocalAdmissionFence(dir);
      } catch (error) {
        return {
          ok: false,
          code: "merge_lock_admission_closed",
          message: `Cannot read local admission for ${toPortablePath(dir)}: ${error instanceof Error ? error.message : String(error)}`
        };
      }
      if (fence) {
        return {
          ok: false,
          code: "merge_lock_admission_closed",
          message: `Local admission is closed in ${toPortablePath(dir)} (${fence.reason}); the merge lock belongs to the shared lane state`
        };
      }
    }
    return run();
  });
}
function mergeLockGuardDir(lockPath = MERGE_LOCK_PATH) {
  return `${lockPath}.guard`;
}
var MERGE_LOCK_REGISTRIES_FILE = "registries.json";
function readMergeLockRegistries(lockPath = MERGE_LOCK_PATH) {
  const file = path10.join(mergeLockGuardDir(lockPath), MERGE_LOCK_REGISTRIES_FILE);
  if (!fs10.existsSync(file)) return [];
  const parsed = JSON.parse(fs10.readFileSync(file, "utf8"));
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
    throw new Error(`${toPortablePath(file)} is not a list of registry paths`);
  }
  return parsed.map((entry) => path10.resolve(entry));
}
function writeMergeLockRegistries(lockPath, registries) {
  const dir = mergeLockGuardDir(lockPath);
  fs10.mkdirSync(dir, { recursive: true });
  const file = path10.join(dir, MERGE_LOCK_REGISTRIES_FILE);
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs10.writeFileSync(temp, `${JSON.stringify(registries.map(toPortablePath), null, 2)}
`);
  fs10.renameSync(temp, file);
}
function bindMergeLockRegistry(lockPath, registryDir) {
  const current = readMergeLockRegistries(lockPath);
  const resolved = path10.resolve(registryDir);
  if (current.includes(resolved)) return;
  writeMergeLockRegistries(lockPath, [...current, resolved]);
}
function rebindMergeLockToAuthority(lockPath, registryDir) {
  withRegistryLock(mergeLockGuardDir(lockPath), () => writeMergeLockRegistries(lockPath, [path10.resolve(registryDir)]));
}
function acquireUnfenced(input, options) {
  const lockPath = options.lockPath ?? MERGE_LOCK_PATH;
  const now = options.now ?? /* @__PURE__ */ new Date();
  const configViolation = requireSupportedMergeSerialization();
  if (configViolation) {
    return configViolation;
  }
  const missingFields = missingInputFields(input);
  if (missingFields.length > 0) {
    return {
      ok: false,
      code: "merge_lock_missing_required_fields",
      missing_fields: missingFields,
      message: `Missing required merge lock fields: ${missingFields.join(", ")}`
    };
  }
  const lock = buildLock(input, now);
  const existingResult = readMergeLock(lockPath);
  if (!existingResult.ok && existingResult.code !== "merge_lock_missing") {
    return existingResult;
  }
  if (existingResult.ok) {
    const existing = markExpiredLock(existingResult.lock, now, lockPath);
    if (existing.status === "held") {
      return {
        ok: false,
        code: "merge_lock_held",
        lock: existing,
        lock_path: relativePathOrAbsolute2(lockPath),
        message: `Merge lock is already held by ${existing.issue_id}`
      };
    }
    if (existing.status === "stale_reclaim_required") {
      return {
        ok: false,
        code: "merge_lock_stale_reclaim_required",
        lock: existing,
        lock_path: relativePathOrAbsolute2(lockPath),
        message: `Expired merge lock for ${existing.issue_id} requires explicit reclaim`
      };
    }
    writeLockAtomic(lockPath, lock);
    return {
      ok: true,
      code: "merge_lock_acquired",
      lock,
      lock_path: relativePathOrAbsolute2(lockPath),
      message: `Merge lock acquired for ${lock.issue_id}`
    };
  }
  const writeResult = writeNewLockExclusive(lockPath, lock);
  if (!writeResult.ok) {
    return writeResult;
  }
  return {
    ok: true,
    code: "merge_lock_acquired",
    lock,
    lock_path: relativePathOrAbsolute2(lockPath),
    message: `Merge lock acquired for ${lock.issue_id}`
  };
}
function releaseMergeLock(input, options = {}) {
  const lockPath = options.lockPath ?? MERGE_LOCK_PATH;
  const issueId = requireIssueId(input.issue_id);
  const existingResult = readMergeLock(lockPath);
  if (!existingResult.ok) {
    return existingResult;
  }
  const lock = existingResult.lock;
  if (!input.force && (lock.issue_id !== issueId || input.branch && lock.branch !== input.branch)) {
    return {
      ok: false,
      code: "merge_lock_owner_mismatch",
      lock,
      lock_path: relativePathOrAbsolute2(lockPath),
      message: `Merge lock is held by ${lock.issue_id} on ${lock.branch}`
    };
  }
  lock.status = "released";
  lock.expires_at = (options.now ?? /* @__PURE__ */ new Date()).toISOString();
  writeLockAtomic(lockPath, lock);
  return {
    ok: true,
    code: "merge_lock_released",
    lock,
    lock_path: relativePathOrAbsolute2(lockPath),
    message: `Merge lock released for ${issueId}`
  };
}
function reclaimMergeLock(input, options = {}) {
  const lockPath = options.lockPath ?? MERGE_LOCK_PATH;
  return withMergeAdmission(lockPath, options.registryDir, () => reclaimUnfenced(input, { ...options, lockPath }));
}
function reclaimUnfenced(input, options) {
  const lockPath = options.lockPath;
  const now = options.now ?? /* @__PURE__ */ new Date();
  const existingResult = readMergeLock(lockPath);
  if (!existingResult.ok) {
    return existingResult;
  }
  const existing = markExpiredLock(existingResult.lock, now, lockPath);
  if (existing.status !== "stale_reclaim_required") {
    return {
      ok: false,
      code: "merge_lock_not_stale",
      lock: existing,
      lock_path: relativePathOrAbsolute2(lockPath),
      message: `Merge lock for ${existing.issue_id} is not stale`
    };
  }
  const missingFields = missingInputFields(input);
  if (missingFields.length > 0) {
    return {
      ok: false,
      code: "merge_lock_missing_required_fields",
      missing_fields: missingFields,
      message: `Missing required merge lock fields: ${missingFields.join(", ")}`
    };
  }
  const lock = buildLock(input, now);
  writeLockAtomic(lockPath, lock);
  return {
    ok: true,
    code: "merge_lock_reclaimed",
    lock,
    lock_path: relativePathOrAbsolute2(lockPath),
    message: `Stale merge lock reclaimed for ${lock.issue_id}`
  };
}
function requireMergeLockHeld(input, options = {}) {
  const lockPath = options.lockPath ?? MERGE_LOCK_PATH;
  const issueId = requireIssueId(input.issue_id);
  const existingResult = readMergeLock(lockPath);
  if (!existingResult.ok) {
    return existingResult;
  }
  const lock = markExpiredLock(existingResult.lock, options.now ?? /* @__PURE__ */ new Date(), lockPath);
  if (lock.status === "stale_reclaim_required") {
    return {
      ok: false,
      code: "merge_lock_stale_reclaim_required",
      lock,
      lock_path: relativePathOrAbsolute2(lockPath),
      message: `Expired merge lock for ${lock.issue_id} requires explicit reclaim`
    };
  }
  if (lock.status !== "held") {
    return {
      ok: false,
      code: "merge_lock_missing",
      lock,
      lock_path: relativePathOrAbsolute2(lockPath),
      message: "Merge lock is not held"
    };
  }
  if (lock.issue_id !== issueId || input.branch && lock.branch !== input.branch) {
    return {
      ok: false,
      code: "merge_lock_owner_mismatch",
      lock,
      lock_path: relativePathOrAbsolute2(lockPath),
      message: `Merge lock is held by ${lock.issue_id} on ${lock.branch}`
    };
  }
  return {
    ok: true,
    code: "merge_lock_held",
    lock,
    lock_path: relativePathOrAbsolute2(lockPath),
    message: `Merge lock held for ${issueId}${input.reason ? ` (${input.reason})` : ""}`
  };
}
function readMergeLock(lockPath = MERGE_LOCK_PATH) {
  if (!fs10.existsSync(lockPath)) {
    return {
      ok: false,
      code: "merge_lock_missing",
      lock_path: relativePathOrAbsolute2(lockPath),
      message: "Merge lock does not exist"
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs10.readFileSync(lockPath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      code: "merge_lock_invalid",
      lock_path: relativePathOrAbsolute2(lockPath),
      message: error instanceof Error ? error.message : String(error)
    };
  }
  const errors = validateMergeLock(parsed);
  if (errors.length > 0) {
    return {
      ok: false,
      code: "merge_lock_invalid",
      lock_path: relativePathOrAbsolute2(lockPath),
      message: errors.join("; ")
    };
  }
  return {
    ok: true,
    code: "merge_lock_held",
    lock: parsed,
    lock_path: relativePathOrAbsolute2(lockPath),
    message: "Merge lock loaded"
  };
}
function writeLockAtomic(lockPath, lock) {
  const errors = validateMergeLock(lock);
  if (errors.length > 0) {
    throw new Error(errors.join("; "));
  }
  ensureDir(path10.dirname(lockPath));
  const tempPath = `${lockPath}.${process.pid}.${Date.now()}.tmp`;
  fs10.writeFileSync(tempPath, `${JSON.stringify(lock, null, 2)}
`, "utf8");
  fs10.renameSync(tempPath, lockPath);
}
function validateMergeLock(input) {
  const errors = [];
  if (!isRecord2(input)) {
    return ["merge lock must be an object"];
  }
  if (input.schema_version !== 1) errors.push("schema_version must be 1");
  requireString2(input, "issue_id", errors);
  requireString2(input, "branch", errors);
  requireString2(input, "cwd", errors);
  requireString2(input, "reason", errors);
  requireString2(input, "acquired_at", errors);
  requireString2(input, "expires_at", errors);
  if (input.pr !== null && typeof input.pr !== "string") {
    errors.push("pr must be string or null");
  }
  if (typeof input.status !== "string" || !VALID_STATUSES2.has(input.status)) {
    errors.push("status is required and must be valid");
  }
  if (!isRecord2(input.owner)) {
    errors.push("owner is required");
  } else {
    requireString2(input.owner, "user", errors, "owner.user");
    requireString2(input.owner, "host", errors, "owner.host");
    requireString2(input.owner, "session_id", errors, "owner.session_id");
    if (typeof input.owner.pid !== "number" || !Number.isInteger(input.owner.pid)) {
      errors.push("owner.pid is required and must be an integer");
    }
  }
  for (const dateField of ["acquired_at", "expires_at"]) {
    const value = input[dateField];
    if (typeof value === "string" && Number.isNaN(Date.parse(value))) {
      errors.push(`${dateField} must be ISO-8601`);
    }
  }
  return errors;
}
function buildLock(input, now) {
  const issueId = requireIssueId(input.issue_id);
  const acquiredAt = input.acquired_at ?? now.toISOString();
  const expiresAt = input.expires_at ?? new Date(now.getTime() + (input.ttl_ms ?? DEFAULT_TTL_MS2)).toISOString();
  return {
    schema_version: 1,
    issue_id: issueId,
    branch: input.branch,
    pr: input.pr?.trim() || null,
    cwd: path10.resolve(ROOT, input.cwd).replaceAll("\\", "/"),
    reason: input.reason,
    acquired_at: acquiredAt,
    expires_at: expiresAt,
    owner: input.owner,
    status: "held"
  };
}
function writeNewLockExclusive(lockPath, lock) {
  ensureDir(path10.dirname(lockPath));
  const payload = `${JSON.stringify(lock, null, 2)}
`;
  let fd;
  try {
    fd = fs10.openSync(lockPath, "wx");
    fs10.writeFileSync(fd, payload, "utf8");
  } catch (error) {
    if (error.code === "EEXIST") {
      const existing = readMergeLock(lockPath);
      if (existing.ok) {
        return {
          ok: false,
          code: "merge_lock_held",
          lock: existing.lock,
          lock_path: relativePathOrAbsolute2(lockPath),
          message: `Merge lock is already held by ${existing.lock.issue_id}`
        };
      }
    }
    return {
      ok: false,
      code: "merge_lock_invalid",
      lock_path: relativePathOrAbsolute2(lockPath),
      message: error instanceof Error ? error.message : String(error)
    };
  } finally {
    if (fd !== void 0) {
      fs10.closeSync(fd);
    }
  }
  return {
    ok: true,
    code: "merge_lock_acquired",
    lock,
    lock_path: relativePathOrAbsolute2(lockPath),
    message: `Merge lock acquired for ${lock.issue_id}`
  };
}
function markExpiredLock(lock, now, lockPath) {
  if (lock.status !== "held") {
    return lock;
  }
  if (new Date(lock.expires_at).getTime() > now.getTime()) {
    return lock;
  }
  lock.status = "stale_reclaim_required";
  writeLockAtomic(lockPath, lock);
  return lock;
}
function missingInputFields(input) {
  const missing = [];
  if (!input.issue_id) missing.push("issue_id");
  if (!input.branch) missing.push("branch");
  if (!input.cwd) missing.push("cwd");
  if (!input.reason) missing.push("reason");
  if (!input.owner) missing.push("owner");
  return missing;
}
function requireString2(input, key, errors, label = key) {
  if (typeof input[key] !== "string" || input[key].trim() === "") {
    errors.push(`${label} is required`);
  }
}
function isRecord2(input) {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}
function relativePathOrAbsolute2(targetPath) {
  return relativeOrPortableAbsolute(ROOT, targetPath);
}
function parseTtlMinutes2(input) {
  if (!input) {
    return void 0;
  }
  const minutes = Number.parseInt(input, 10);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error(`Invalid --ttl-minutes: ${input}`);
  }
  return minutes * 60 * 1e3;
}
function cliInput(flags) {
  return {
    issue_id: getFlag(flags, "issue") ?? "",
    branch: getFlag(flags, "branch") ?? "",
    pr: getFlag(flags, "pr") ?? null,
    cwd: getFlag(flags, "cwd") ?? ROOT,
    reason: getFlag(flags, "reason") ?? "",
    owner: defaultMergeLockOwner(getFlag(flags, "session-id")),
    ttl_ms: parseTtlMinutes2(getFlag(flags, "ttl-minutes"))
  };
}
function runCli2() {
  const { positionals, flags, bools } = parseArgs(process.argv.slice(2));
  const command = positionals[0] ?? "";
  let result;
  try {
    switch (command) {
      case "acquire":
        result = acquireMergeLock(cliInput(flags));
        break;
      case "release":
        result = releaseMergeLock({
          issue_id: getFlag(flags, "issue") ?? "",
          branch: getFlag(flags, "branch"),
          force: bools.has("force")
        });
        break;
      case "reclaim":
        result = reclaimMergeLock(cliInput(flags));
        break;
      case "guard":
        result = requireMergeLockHeld({
          issue_id: getFlag(flags, "issue") ?? "",
          branch: getFlag(flags, "branch"),
          reason: getFlag(flags, "reason")
        });
        break;
      case "status":
        result = readMergeLock();
        break;
      default:
        throw new Error(
          "Usage: pnpm ops:merge-lock <acquire|release|reclaim|guard|status> --issue UTV2-### --branch <branch> --reason <reason>"
        );
    }
    emitJson(result);
    process.exitCode = result.ok || command === "status" ? 0 : 1;
  } catch (error) {
    emitJson({
      ok: false,
      code: "merge_lock_cli_failed",
      message: error instanceof Error ? error.message : String(error)
    });
    process.exitCode = 1;
  }
}
var argv13 = process.argv[1] ?? "";
if (argv13 && __agentOsKitModuleUrl === pathToFileURL3(path10.resolve(argv13)).href) {
  runCli2();
}

// packages/core/src/proof-generate.ts
import fs11 from "node:fs";
import path11 from "node:path";
import { pathToFileURL as pathToFileURL4 } from "node:url";
var STANDARD_PROOF_FILES = ["diff-summary.md", "runtime-verification.md"];
var DEFAULT_VERIFICATION_COMMANDS = ["pnpm type-check", "pnpm test"];
function standardProofPaths(issueId) {
  const proofRoot = path11.posix.join(loadAgentOsConfig(ROOT).proof_dir.replaceAll("\\", "/"), issueId.toUpperCase());
  return {
    "diff-summary.md": path11.posix.join(proofRoot, "diff-summary.md"),
    "runtime-verification.md": path11.posix.join(proofRoot, "runtime-verification.md")
  };
}
function collectProofGitTruth(manifest, options = {}) {
  const root = options.root ?? ROOT;
  const runGit = options.gitRunner ?? git;
  const worktreePath = path11.resolve(root, manifest.worktree_path);
  const hasWorktree = fs11.existsSync(worktreePath);
  const cwd = hasWorktree ? worktreePath : root;
  const headSha = options.headSha?.trim() || firstGitStdout(
    hasWorktree ? [
      ["rev-parse", "HEAD"],
      ["rev-parse", `refs/heads/${manifest.branch}`],
      ["rev-parse", `refs/remotes/origin/${manifest.branch}`]
    ] : [
      ["rev-parse", `refs/heads/${manifest.branch}`],
      ["rev-parse", `refs/remotes/origin/${manifest.branch}`],
      ["rev-parse", "HEAD"]
    ],
    runGit,
    cwd
  );
  const mergeSha = options.mergeSha?.trim() || manifest.commit_sha?.trim() || null;
  const diffTargetRef = mergeSha ?? headSha;
  const diffBaseRef = mergeSha ? `${mergeSha}^1` : firstGitStdout(
    [
      ["merge-base", manifest.base_branch, headSha ?? "HEAD"],
      ["merge-base", `origin/${manifest.base_branch}`, headSha ?? "HEAD"]
    ],
    runGit,
    cwd
  );
  const diffRange = diffBaseRef && diffTargetRef ? [diffBaseRef, diffTargetRef] : null;
  return {
    head_sha: headSha,
    merge_sha: mergeSha,
    diff_base_ref: diffBaseRef,
    diff_target_ref: diffTargetRef,
    diff_stat: diffRange ? gitStdoutOrEmpty(runGit(["diff", "--stat", ...diffRange], cwd)) : "",
    name_status: diffRange ? gitStdoutOrEmpty(runGit(["diff", "--name-status", ...diffRange], cwd)) : ""
  };
}
function applyProofManifestOverrides(manifest, overrides) {
  return {
    ...manifest,
    branch: overrides.branch?.trim() || manifest.branch,
    pr_url: overrides.prUrl?.trim() || manifest.pr_url
  };
}
function detectCurrentProofContext(options = {}) {
  const root = options.root ?? ROOT;
  const runGit = options.gitRunner ?? git;
  const branch = gitStdoutOrEmpty(runGit(["rev-parse", "--abbrev-ref", "HEAD"], root)) || null;
  return {
    branch,
    prUrl: branch ? gitStdoutOrEmpty(runGit(["config", "--get", `branch.${branch}.pr-url`], root)) || null : null,
    headSha: gitStdoutOrEmpty(runGit(["rev-parse", "HEAD"], root)) || null
  };
}
function buildDiffSummary(input) {
  const { manifest, gitTruth } = input;
  return [
    `# ${manifest.issue_id} Diff Summary`,
    "",
    `Generated at: ${input.generatedAt}`,
    `Issue: ${manifest.issue_id}`,
    `Tier: ${manifest.tier}`,
    `Lane type: ${manifest.lane_type}`,
    `Branch: ${manifest.branch}`,
    `PR URL: ${manifest.pr_url ?? "N/A"}`,
    `Head SHA: ${gitTruth.head_sha ?? "N/A"}`,
    `Merge SHA: ${gitTruth.merge_sha ?? "N/A"}`,
    `Diff base: ${gitTruth.diff_base_ref ?? "N/A"}`,
    `Diff target: ${gitTruth.diff_target_ref ?? "N/A"}`,
    "",
    "## Git Diff Stat",
    fenced(gitTruth.diff_stat || "No git diff stat available."),
    "",
    "## Git Name Status",
    fenced(gitTruth.name_status || "No git name-status diff available."),
    "",
    "## Manifest Files Changed",
    ...manifest.files_changed.length > 0 ? manifest.files_changed.map((entry) => `- ${entry}`) : ["- No files_changed entries recorded."],
    "",
    "## SHA Binding",
    `Head SHA: ${gitTruth.head_sha ?? "N/A"}`,
    `Merge SHA: ${gitTruth.merge_sha ?? "N/A"}`,
    ""
  ].join("\n");
}
function buildRuntimeVerification(input) {
  const { manifest, gitTruth } = input;
  const runtimeResult = input.runtimeResult ?? "not_run";
  const commands = input.verificationCommands ?? DEFAULT_VERIFICATION_COMMANDS;
  const notes = input.runtimeNotes ?? [
    "Generated foundation artifact. Replace or append command output when runtime proof is executed."
  ];
  return [
    `# ${manifest.issue_id} Runtime Verification`,
    "",
    `Generated at: ${input.generatedAt}`,
    `Issue: ${manifest.issue_id}`,
    `Tier: ${manifest.tier}`,
    `Lane type: ${manifest.lane_type}`,
    `Branch: ${manifest.branch}`,
    `PR URL: ${manifest.pr_url ?? "N/A"}`,
    `Head SHA: ${gitTruth.head_sha ?? "N/A"}`,
    `Merge SHA: ${gitTruth.merge_sha ?? "N/A"}`,
    `result: ${runtimeResult}`,
    "",
    "## Verification",
    ...commands.map((command) => `- [ ] \`${command}\`: not run by proof-generate`),
    "",
    "## Runtime Verification",
    ...notes.map((note) => `- ${note}`),
    "",
    "## SHA Binding",
    `Head SHA: ${gitTruth.head_sha ?? "N/A"}`,
    `Merge SHA: ${gitTruth.merge_sha ?? "N/A"}`,
    ""
  ].join("\n");
}
function generateProofArtifacts(input, options = {}) {
  const root = options.root ?? ROOT;
  const shouldWrite = options.write ?? true;
  const contentByFile = {
    "diff-summary.md": buildDiffSummary(input),
    "runtime-verification.md": buildRuntimeVerification(input)
  };
  const paths = standardProofPaths(input.manifest.issue_id);
  const generatedPaths = [];
  const updatedPaths = [];
  const unchangedPaths = [];
  const stalePathsReplaced = [];
  const requiredShas = [input.gitTruth.head_sha, input.gitTruth.merge_sha].filter(isPresent);
  for (const proofFile of STANDARD_PROOF_FILES) {
    const proofPath = paths[proofFile];
    const absolutePath = safeRepoPath(root, proofPath);
    const nextContent = contentByFile[proofFile];
    const exists = fs11.existsSync(absolutePath);
    const previousContent = exists ? fs11.readFileSync(absolutePath, "utf8") : null;
    const stale = previousContent !== null && requiredShas.some((sha) => !previousContent.includes(sha));
    if (previousContent === nextContent) {
      unchangedPaths.push(proofPath);
      continue;
    }
    if (shouldWrite) {
      ensureDir(path11.dirname(absolutePath));
      fs11.writeFileSync(absolutePath, nextContent, "utf8");
    }
    if (!exists) {
      generatedPaths.push(proofPath);
    } else {
      updatedPaths.push(proofPath);
      if (stale) {
        stalePathsReplaced.push(proofPath);
      }
    }
  }
  return {
    ok: true,
    code: "proof_generated",
    issue_id: input.manifest.issue_id,
    head_sha: input.gitTruth.head_sha,
    merge_sha: input.gitTruth.merge_sha,
    generated_paths: generatedPaths,
    updated_paths: updatedPaths,
    unchanged_paths: unchangedPaths,
    stale_paths_replaced: stalePathsReplaced
  };
}
function firstGitStdout(commands, runGit, cwd) {
  for (const command of commands) {
    if (command.some((arg) => arg === null || arg === void 0 || arg === "")) {
      continue;
    }
    const result = runGit(command, cwd);
    if (result.ok && result.stdout.trim()) {
      return result.stdout.trim();
    }
  }
  return null;
}
function gitStdoutOrEmpty(result) {
  return result.ok ? result.stdout.trim() : "";
}
function fenced(content) {
  return ["```", content, "```"].join("\n");
}
function isPresent(value) {
  return value !== null && value.trim() !== "";
}
function safeRepoPath(root, repoRelativePath) {
  const resolvedRoot = path11.resolve(root);
  const absolutePath = path11.resolve(resolvedRoot, repoRelativePath);
  if (!absolutePath.startsWith(resolvedRoot + path11.sep)) {
    throw new Error(`Proof path escapes repo root: ${repoRelativePath}`);
  }
  return absolutePath;
}
function main3(argv = process.argv.slice(2)) {
  const { positionals, flags, bools } = parseArgs(argv);
  const issueId = requireIssueId(getFlag(flags, "issue") ?? positionals[0] ?? "");
  const detected = bools.has("current") ? detectCurrentProofContext() : { headSha: null };
  const manifest = applyProofManifestOverrides(readManifest(issueId), {
    branch: getFlag(flags, "branch") ?? detected.branch ?? null,
    prUrl: getFlag(flags, "pr-url") ?? getFlag(flags, "pr") ?? detected.prUrl ?? null
  });
  const input = {
    manifest,
    generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    gitTruth: collectProofGitTruth(manifest, {
      headSha: getFlag(flags, "head-sha") ?? detected.headSha ?? null,
      mergeSha: getFlag(flags, "merge-sha") ?? null
    }),
    runtimeResult: getFlag(flags, "runtime-result") ?? "not_run"
  };
  const result = generateProofArtifacts(input, { root: ROOT, write: !bools.has("dry-run") });
  if (bools.has("json")) {
    emitJson(result);
  } else {
    process.stdout.write(`Generated proof artifacts for ${result.issue_id}
`);
    for (const generatedPath of result.generated_paths) {
      process.stdout.write(`generated: ${relativeToRoot(path11.resolve(ROOT, generatedPath))}
`);
    }
    for (const updatedPath of result.updated_paths) {
      process.stdout.write(`updated: ${relativeToRoot(path11.resolve(ROOT, updatedPath))}
`);
    }
    for (const unchangedPath of result.unchanged_paths) {
      process.stdout.write(`unchanged: ${relativeToRoot(path11.resolve(ROOT, unchangedPath))}
`);
    }
  }
  return 0;
}
if (process.argv[1] && __agentOsKitModuleUrl === pathToFileURL4(process.argv[1]).href) {
  process.exitCode = main3();
}

// packages/core/src/routing.ts
import path12 from "node:path";
var MODEL_CLASSES_POLICY_PATH = path12.join(
  ROOT,
  ".agent-os",
  "policies",
  "model-classes.json"
);

// packages/core/src/lane-state.ts
import { createHash } from "node:crypto";
import path15 from "node:path";

// packages/core/src/lane-start.ts
import { spawnSync as spawnSync4 } from "node:child_process";
import fs13 from "node:fs";
import path14 from "node:path";
import { fileURLToPath as fileURLToPath3 } from "node:url";

// packages/core/src/substrate-guard.ts
import { fileURLToPath as fileURLToPath2 } from "node:url";
import fs12 from "node:fs";
import path13 from "node:path";
import { spawnSync as spawnSync3 } from "node:child_process";
function sleepMs(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function robustExists(targetPath, options = {}) {
  const retries = options.retries ?? 4;
  const delayMs = options.delayMs ?? 50;
  const existsFn = options.existsFn ?? ((p) => fs12.existsSync(p));
  const sleepFn = options.sleepFn ?? sleepMs;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (existsFn(targetPath)) return true;
    if (attempt < retries) sleepFn(delayMs);
  }
  return false;
}
function evaluateSubstrate(facts) {
  const findings = [];
  if (!facts.leaseDir.exists && !facts.leaseDir.initializable) {
    findings.push({
      code: "lease_dir_uninitializable",
      severity: "hard_fail",
      detail: ".ops/leases is missing and could not be initialized \u2014 lane leases cannot be reserved."
    });
  }
  if (facts.mergeLock.state === "invalid") {
    findings.push({
      code: "merge_lock_invalid",
      severity: "hard_fail",
      detail: `.ops/merge-lock.json is present but invalid/corrupt and cannot be safely trusted: ${facts.mergeLock.detail ?? "unparseable"}`
    });
  }
  for (const lane of facts.activeLanes) {
    if (!lane.worktree_exists) {
      findings.push({
        code: "active_lane_missing_worktree",
        severity: "hard_fail",
        lanes: [lane.issue_id],
        detail: `Active lane ${lane.issue_id} declares worktree ${lane.worktree_path || "(none)"} which is missing on disk.`
      });
    }
  }
  for (const wt of facts.orphanWorktrees) {
    if (!wt.exists) {
      findings.push({
        code: "orphan_worktree_missing_dir",
        severity: "warning",
        detail: `Registered worktree ${wt.path} has no directory on disk (run: git worktree prune).`
      });
    }
  }
  if (facts.mergeRisk.included) {
    if (!facts.mergeRisk.available) {
      findings.push({
        code: "merge_risk_unavailable",
        severity: "warning",
        detail: `Board hard_fail status unknown \u2014 ops:merge-risk could not run: ${facts.mergeRisk.error ?? "unknown error"}`
      });
    } else {
      for (const hf of facts.mergeRisk.hardFails) {
        findings.push({
          code: `board_hard_fail:${hf.code}`,
          severity: "hard_fail",
          lanes: hf.lanes,
          detail: hf.detail
        });
      }
    }
  }
  if (facts.linear.checked) {
    for (const conflict of facts.linear.conflicts) {
      findings.push({
        code: "linear_manifest_conflict",
        severity: "hard_fail",
        lanes: [conflict.issue_id],
        detail: conflict.detail
      });
    }
  } else {
    findings.push({
      code: "linear_check_skipped",
      severity: "warning",
      detail: facts.linear.reason ?? "Linear/manifest conflict check skipped (no LINEAR_API_TOKEN or --check-linear not set); ops:orchestration-reconcile is the authority for Linear drift."
    });
  }
  const hard_fail = findings.filter((f) => f.severity === "hard_fail").length;
  const warning = findings.filter((f) => f.severity === "warning").length;
  const has = (code) => findings.some((f) => f.code === code || f.code.startsWith(`${code}:`));
  const checks = {
    lease_dir: has("lease_dir_uninitializable") ? "fail" : "pass",
    merge_lock: has("merge_lock_invalid") ? "fail" : "pass",
    active_lane_worktrees: has("active_lane_missing_worktree") ? "fail" : "pass",
    board_hard_fail: !facts.mergeRisk.included ? "skipped" : !facts.mergeRisk.available ? "skipped" : has("board_hard_fail") ? "fail" : "pass",
    linear_conflict: !facts.linear.checked ? "skipped" : has("linear_manifest_conflict") ? "fail" : "pass"
  };
  return { ok: hard_fail === 0, checks, findings, summary: { hard_fail, warning } };
}
function absolutize(p) {
  if (!p) return p;
  return path13.isAbsolute(p) ? p : path13.join(ROOT, p);
}
function listGitWorktrees() {
  const result = git(["worktree", "list", "--porcelain"]);
  if (!result.ok || !result.stdout) return [];
  return result.stdout.split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length).trim()).filter(Boolean);
}
function gatherMergeRiskHardFails() {
  const result = spawnSync3("npx", ["--no-install", "tsx", path13.join(ROOT, "scripts/ops/merge-risk.ts")], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 9e4,
    // npx is a .cmd shim on Windows and cannot be spawned without a shell.
    shell: process.platform === "win32"
  });
  if (result.error) {
    return { included: true, available: false, hardFails: [], error: result.error.message };
  }
  const stdout = result.stdout ?? "";
  const jsonStart = stdout.indexOf("{");
  if (jsonStart < 0) {
    return {
      included: true,
      available: false,
      hardFails: [],
      error: (result.stderr ?? "").trim() || "merge-risk produced no JSON"
    };
  }
  try {
    const report = JSON.parse(stdout.slice(jsonStart));
    const hardFails = (report.conditions ?? []).filter((c) => c.severity === "hard_fail").map((c) => ({ code: c.code, lanes: c.lanes ?? [], detail: c.detail }));
    return { included: true, available: true, hardFails };
  } catch (error) {
    return {
      included: true,
      available: false,
      hardFails: [],
      error: error instanceof Error ? error.message : String(error)
    };
  }
}
function gatherSubstrateFacts(options = {}) {
  const includeMergeRisk = options.includeMergeRisk ?? true;
  const leaseExists = robustExists(LEASE_REGISTRY_DIR);
  let initializable = leaseExists;
  if (!leaseExists) {
    try {
      fs12.mkdirSync(LEASE_REGISTRY_DIR, { recursive: true });
      initializable = robustExists(LEASE_REGISTRY_DIR);
    } catch {
      initializable = false;
    }
  }
  const lockResult = readMergeLock();
  let lockState;
  let lockDetail;
  if (lockResult.code === "merge_lock_missing") {
    lockState = "missing";
  } else if (lockResult.code === "merge_lock_invalid") {
    lockState = "invalid";
    lockDetail = lockResult.message;
  } else {
    lockState = lockResult.lock?.status === "released" ? "released" : "held";
  }
  const activeManifests = readAllManifests().filter((m) => ACTIVE_LOCK_STATUSES.has(m.status));
  const activeLeases = readAllLeases().filter(
    (l) => l.status === "active" || l.status === "stale_reclaim_required"
  );
  const activeMap = /* @__PURE__ */ new Map();
  for (const m of activeManifests) activeMap.set(m.issue_id, m.worktree_path);
  for (const l of activeLeases) {
    if (!activeMap.has(l.issue_id)) {
      activeMap.set(l.issue_id, l.worktree_path ?? l.execution_location?.cwd ?? l.cwd ?? "");
    }
  }
  const activeLanes = [...activeMap.entries()].map(([issue_id, worktree_path]) => ({
    issue_id,
    worktree_path,
    worktree_exists: worktree_path ? robustExists(absolutize(worktree_path), { retries: 5, delayMs: 60 }) : false
  }));
  const activePaths = new Set(activeLanes.map((a) => absolutize(a.worktree_path)));
  const orphanWorktrees = listGitWorktrees().filter((p) => p !== ROOT && !activePaths.has(p)).map((p) => ({ path: p, exists: fs12.existsSync(p) }));
  const mergeRisk = includeMergeRisk ? gatherMergeRiskHardFails() : { included: false, available: false, hardFails: [], error: "skipped (--skip-merge-risk)" };
  const linear = options.checkLinear ? gatherLinearConflicts(activeManifests.map((m) => m.issue_id)) : {
    checked: false,
    conflicts: [],
    reason: "--check-linear not set; ops:orchestration-reconcile (run in dispatch Phase 0) is the authority for Linear/manifest drift."
  };
  return {
    leaseDir: { exists: leaseExists, initializable },
    mergeLock: { state: lockState, detail: lockDetail },
    activeLanes,
    orphanWorktrees,
    mergeRisk,
    linear
  };
}
function gatherLinearConflicts(issueIds) {
  if (!process.env.LINEAR_API_TOKEN) {
    return {
      checked: false,
      conflicts: [],
      reason: "--check-linear requested but LINEAR_API_TOKEN is absent; cannot verify Linear state."
    };
  }
  void issueIds;
  return {
    checked: false,
    conflicts: [],
    reason: "Inline Linear check is delegated to ops:orchestration-reconcile (Phase 0). Run that for authoritative Linear/manifest drift."
  };
}
function runCli3() {
  const { bools } = parseArgs(process.argv.slice(2));
  const includeMergeRisk = !bools.has("skip-merge-risk");
  const checkLinear = bools.has("check-linear");
  const facts = gatherSubstrateFacts({ includeMergeRisk, checkLinear });
  const report = evaluateSubstrate(facts);
  report.generated_at = (/* @__PURE__ */ new Date()).toISOString();
  emitJson(report);
  process.exitCode = report.ok ? 0 : 1;
}
var argv14 = process.argv[1] ?? "";
if (argv14 && fileURLToPath2(__agentOsKitModuleUrl) === path13.resolve(argv14)) {
  runCli3();
}

// packages/core/src/lane-start.ts
function checkConcurrencyLimits(activeManifests, incomingLaneType, incomingExecutor, config) {
  const active = activeManifests.filter((m) => ACTIVE_LOCK_STATUSES.has(m.status));
  const violations = [];
  if (active.length >= config.total) {
    violations.push({
      code: "total_cap_exceeded",
      message: `Total active lanes (${active.length}) is at the hard cap of ${config.total}. Close a lane before starting a new one.`
    });
  }
  const claudeActive = active.filter((m) => m.executor === "claude").length;
  const codexActive = active.filter(
    (m) => m.executor === "codex-cli" || m.executor === "codex-cloud"
  ).length;
  if (incomingExecutor === "claude" && claudeActive >= config.executors.claude) {
    violations.push({
      code: "claude_cap_exceeded",
      message: `Claude active lanes (${claudeActive}) is at the cap of ${config.executors.claude}. Close a Claude lane before starting another.`
    });
  }
  if ((incomingExecutor === "codex-cli" || incomingExecutor === "codex-cloud") && codexActive >= config.executors.codex) {
    violations.push({
      code: "codex_cap_exceeded",
      message: `Codex active lanes (${codexActive}) is at the cap of ${config.executors.codex}. Close a Codex lane before starting another.`
    });
  }
  if ("trial_active" in config && config.trial_active && active.length >= config.base_total && !config.trial_safe_types_only.includes(incomingLaneType)) {
    violations.push({
      code: "trial_unsafe_lane_type",
      message: `Trial slots above the base cap of ${config.base_total} are restricted to safe lane types (${config.trial_safe_types_only.join(", ")}). Lane type "${incomingLaneType}" is not eligible for trial expansion.`
    });
  }
  if (config.singleton_types.includes(incomingLaneType)) {
    const existing = active.filter((m) => {
      const lt = String(m.lane_type ?? "");
      return lt === incomingLaneType;
    });
    if (existing.length > 0) {
      violations.push({
        code: "singleton_type_conflict",
        message: `Lane type "${incomingLaneType}" is singleton. Active lane ${existing[0].issue_id} already holds this type. Close it before starting another ${incomingLaneType} lane.`
      });
    }
  }
  for (const [typeA, typeB] of config.forbidden_combinations) {
    const incomingIsA = incomingLaneType === typeA;
    const incomingIsB = incomingLaneType === typeB;
    if (!incomingIsA && !incomingIsB) continue;
    const conflictType = incomingIsA ? typeB : typeA;
    const conflicting = active.filter((m) => String(m.lane_type ?? "") === conflictType);
    if (conflicting.length > 0) {
      violations.push({
        code: "forbidden_combination",
        message: `Forbidden combination: "${incomingLaneType}" cannot run concurrently with "${conflictType}" (active lane: ${conflicting[0].issue_id}). See docs/governance/LANE_CONCURRENCY_POLICY.md \xA73.`
      });
    }
  }
  return violations;
}
var LEGACY_EXECUTOR_MAP = {
  claude: "claude",
  "codex-cli": "codex-cli",
  "codex-cloud": "codex-cloud",
  codex: "codex-cli"
};
var SINGLETON_ONLY_PREFIXES = [
  "supabase/migrations/",
  "packages/contracts/src/",
  "packages/domain/src/",
  "apps/worker/",
  ".github/workflows/"
];
var SINGLETON_ONLY_FILES = /* @__PURE__ */ new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "packages/db/src/lifecycle.ts",
  "packages/db/src/repositories.ts",
  "packages/db/src/runtime-repositories.ts",
  "apps/api/src/distribution-service.ts",
  "apps/api/src/auth.ts",
  "packages/db/src/database.types.ts"
]);
function isSingletonPath(filePath) {
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  return SINGLETON_ONLY_FILES.has(normalized) || SINGLETON_ONLY_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}
function writeSyncFile(issueId, content) {
  const syncDir = path14.join(ROOT, ".ops", "sync");
  fs13.mkdirSync(syncDir, { recursive: true });
  fs13.writeFileSync(path14.join(syncDir, `${issueId}.yml`), content, "utf8");
}
function buildSyncYml(issueId) {
  return [
    "version: 1",
    "approval:",
    "  allow_multiple_issues: false",
    "  skip_sync_required: false",
    "entities:",
    "  issues:",
    `    - ${issueId}`,
    "  findings: []",
    "  controls: []",
    "  proofs: []",
    ""
  ].join("\n");
}
function buildPnpmStateEnv(cwd) {
  const stateRoot = path14.join(cwd, ".out", "pnpm-state");
  const dirs = {
    home: path14.join(stateRoot, "home"),
    store: path14.join(stateRoot, "store"),
    cache: path14.join(stateRoot, "cache"),
    state: path14.join(stateRoot, "state"),
    corepack: path14.join(stateRoot, "corepack")
  };
  for (const dir of Object.values(dirs)) {
    fs13.mkdirSync(dir, { recursive: true });
  }
  return {
    ...process.env,
    PNPM_HOME: dirs.home,
    COREPACK_HOME: dirs.corepack,
    NPM_CONFIG_CACHE: dirs.cache,
    NPM_CONFIG_STORE_DIR: dirs.store,
    NPM_CONFIG_STATE_DIR: dirs.state,
    npm_config_cache: dirs.cache,
    npm_config_store_dir: dirs.store,
    npm_config_state_dir: dirs.state
  };
}
function prepareLaneWithIsolatedPnpm(worktreePath, fileScope) {
  return prepareLaneExecutionDirectory({
    cwd: worktreePath,
    fileScope,
    runner: ((command, args, options = {}) => spawnSync4(command, args, {
      ...options,
      env: buildPnpmStateEnv(worktreePath)
    }))
  });
}
function linkWorktreeEnv(worktreePath) {
  const scriptPath = path14.join(ROOT, "scripts", "link-worktree-env.ts");
  if (!fs13.existsSync(scriptPath)) {
    process.stderr.write(`[lane-start] warn: link-worktree-env.ts not found at ${scriptPath}; skipping env link
`);
    return;
  }
  const result = spawnSync4(
    "npx",
    ["tsx", scriptPath, worktreePath],
    { cwd: ROOT, stdio: "pipe", encoding: "utf8", shell: process.platform === "win32" }
  );
  if (result.error) {
    process.stderr.write(`[lane-start] warn: link-worktree-env failed: ${result.error.message}
`);
    return;
  }
  if (result.status !== 0) {
    process.stderr.write(`[lane-start] warn: link-worktree-env exited ${result.status ?? 1}:
${result.stderr ?? ""}
`);
    return;
  }
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
}
function main4() {
  const { positionals, flags, bools } = parseArgs(process.argv.slice(2));
  const issueId = requireIssueId(positionals[0] ?? "");
  const tierInput = flags.get("tier")?.at(-1);
  const branch = flags.get("branch")?.at(-1);
  const laneType = flags.get("lane-type")?.at(-1);
  const fileArgs = flags.get("files") ?? [];
  try {
    if (!tierInput) {
      throw new Error("Missing required --tier");
    }
    if (!branch) {
      throw new Error("Missing required --branch");
    }
    if (!laneType) {
      throw new Error("Missing required --lane-type");
    }
    if (fileArgs.length === 0) {
      throw new Error("Missing required --files (repeatable, at least one required)");
    }
    const forceUnsafeSubstrate = bools.has("force-unsafe-substrate") || flags.has("force-unsafe-substrate");
    const substrateReport = evaluateSubstrate(gatherSubstrateFacts({ includeMergeRisk: false }));
    if (!substrateReport.ok && !forceUnsafeSubstrate) {
      emitJson({
        ok: false,
        code: "substrate_unsafe",
        message: "Lane substrate is unsafe; refusing to start lane. Run `pnpm ops:substrate-guard` for full detail, resolve the findings, or pass --force-unsafe-substrate to override.",
        findings: substrateReport.findings.filter((finding) => finding.severity === "hard_fail")
      });
      process.exit(1);
    }
    const tier = validateTier(tierInput);
    validateBranchName(branch);
    let canonicalLaneType;
    let executor;
    if (CANONICAL_LANE_TYPES.includes(laneType)) {
      canonicalLaneType = parseCanonicalLaneType(laneType);
      const executorArg = flags.get("executor")?.at(-1);
      executor = executorArg ?? "claude";
    } else if (laneType in LEGACY_EXECUTOR_MAP) {
      canonicalLaneType = "runtime";
      executor = LEGACY_EXECUTOR_MAP[laneType];
    } else {
      throw new Error(
        `Invalid --lane-type: ${laneType}. Use a canonical type (${CANONICAL_LANE_TYPES.join(", ")}) with optional --executor (claude|codex-cli|codex-cloud).`
      );
    }
    const normalizedFiles = normalizeFileScope(fileArgs);
    const singletonPaths = normalizedFiles.filter(isSingletonPath);
    const singletonApproved = flags.has("singleton-approved") || bools.has("singleton-approved");
    if (singletonPaths.length > 0 && !singletonApproved) {
      emitJson({
        ok: false,
        code: "singleton_path_conflict",
        message: `File scope includes singleton-only paths that require serialized execution: ${singletonPaths.join(", ")}. Pass --singleton-approved to confirm PM/orchestrator approval for this singleton lane.`,
        singleton_paths: singletonPaths
      });
      process.exit(1);
    }
    const concurrencyConfig = getEffectiveConfig(loadConcurrencyConfig());
    const concurrencyViolations = checkConcurrencyLimits(
      readAllManifests(),
      canonicalLaneType,
      executor,
      concurrencyConfig
    );
    if (concurrencyViolations.length > 0) {
      emitJson({
        ok: false,
        code: "concurrency_limit_exceeded",
        message: concurrencyViolations[0].message,
        violations: concurrencyViolations,
        config_path: "docs/governance/CONCURRENCY_CONFIG.json"
      });
      process.exit(1);
    }
    const overlap = activeManifestOverlap(issueId, normalizedFiles);
    if (overlap) {
      emitJson({
        ok: false,
        code: "file_scope_conflict",
        message: `Requested file scope overlaps with active lane ${overlap.issue_id}`,
        conflicting_issue_id: overlap.issue_id,
        overlapping_files: overlap.overlapping_files
      });
      process.exit(1);
    }
    const currentHead = currentHeadSha();
    const preflight = validatePreflightToken(issueId, branch, currentHead);
    const worktreePath = worktreePathForBranch(branch);
    const branchAlreadyExists = branchExists(branch);
    const worktreeAlreadyExists = worktreeExists(worktreePath);
    const manifestPath = issueToManifestPath(issueId);
    if (branchAlreadyExists && worktreeAlreadyExists) {
      if (!manifestExists(issueId)) {
        throw new Error("Branch and worktree already exist but no manifest exists for this issue");
      }
      const manifest2 = readManifest(issueId);
      const resumableStatuses = /* @__PURE__ */ new Set(["started", "in_progress", "blocked", "reopened"]);
      if (manifest2.branch !== branch || manifest2.worktree_path !== worktreePath || !resumableStatuses.has(manifest2.status)) {
        throw new Error(
          "Existing branch/worktree may resume only when manifest matches issue, branch, worktree, and resumable status"
        );
      }
      const cwdErrors = validateExecutionCwd(worktreePath, manifest2.execution_location?.cwd ?? worktreePath);
      if (cwdErrors.length > 0) {
        throw new Error(`Existing manifest execution cwd is incoherent: ${cwdErrors.join("; ")}`);
      }
      const setup2 = prepareLaneWithIsolatedPnpm(worktreePath, normalizedFiles);
      const lease2 = reserveLease({
        issue_id: issueId,
        branch,
        executor,
        cwd: worktreePath,
        worktree_path: worktreePath,
        execution_location: { cwd: setup2.execution_location.cwd },
        file_scope_lock: normalizedFiles,
        owner: defaultLeaseOwner()
      });
      if (!lease2.ok) {
        throw new Error(`Lane lease check failed: ${lease2.code} ${lease2.message}`);
      }
      manifest2.heartbeat_at = (/* @__PURE__ */ new Date()).toISOString();
      if (manifest2.status === "blocked") {
        manifest2.status = "in_progress";
        manifest2.blocked_by = [];
      }
      manifest2.execution_location = setup2.execution_location;
      writeManifest(manifest2);
      emitJson({
        ok: true,
        code: "lane_resumed",
        issue_id: issueId,
        branch,
        worktree_path: worktreePath,
        cwd: setup2.execution_location.cwd,
        execution_location: setup2.execution_location,
        lease_code: lease2.code,
        lease_path: lease2.lease_path,
        manifest_path: relativeToRoot(manifestPath),
        status: manifest2.status
      });
      return;
    }
    if (branchAlreadyExists && !worktreeAlreadyExists) {
      throw new Error("Branch exists but worktree does not exist; Phase 1 fails closed");
    }
    if (!branchAlreadyExists && worktreeAlreadyExists) {
      throw new Error("Worktree exists but branch does not exist; Phase 1 fails closed");
    }
    if (!branchAlreadyExists && !worktreeAlreadyExists) {
      createBranchAndWorktree(branch, worktreePath);
      linkWorktreeEnv(worktreePath);
    }
    const setup = prepareLaneWithIsolatedPnpm(worktreePath, normalizedFiles);
    const lease = reserveLease({
      issue_id: issueId,
      branch,
      executor,
      cwd: worktreePath,
      worktree_path: worktreePath,
      execution_location: { cwd: setup.execution_location.cwd },
      file_scope_lock: normalizedFiles,
      owner: defaultLeaseOwner()
    });
    if (!lease.ok) {
      throw new Error(`Lane lease check failed: ${lease.code} ${lease.message}`);
    }
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const existingManifest = manifestExists(issueId) ? readManifest(issueId) : null;
    if (existingManifest && existingManifest.status !== "done") {
      throw new Error(`Manifest already exists for ${issueId} with non-done status ${existingManifest.status}`);
    }
    const manifest = createManifest({
      issue_id: issueId,
      tier,
      branch,
      worktree_path: worktreePath,
      file_scope_lock: normalizedFiles,
      expected_proof_paths: defaultProofPaths(issueId, tier),
      preflight_token: preflight.tokenRelativePath,
      lane_type: canonicalLaneType,
      executor,
      created_by: executor === "claude" ? "claude" : "codex-cli",
      status: "started",
      now,
      requireExistingPreflightToken: true
    });
    manifest.execution_location = setup.execution_location;
    writeManifest(manifest);
    writeSyncFile(issueId, buildSyncYml(issueId));
    const worktreeManifestDir = path14.join(worktreePath, "docs", "06_status", "lanes");
    fs13.mkdirSync(worktreeManifestDir, { recursive: true });
    fs13.copyFileSync(manifestPath, path14.join(worktreeManifestDir, `${issueId}.json`));
    const worktreeSyncDir = path14.join(worktreePath, ".ops", "sync");
    fs13.mkdirSync(worktreeSyncDir, { recursive: true });
    fs13.copyFileSync(
      path14.join(ROOT, ".ops", "sync", `${issueId}.yml`),
      path14.join(worktreeSyncDir, `${issueId}.yml`)
    );
    spawnSync4(
      "git",
      [
        "add",
        `docs/06_status/lanes/${issueId}.json`,
        `.ops/sync/${issueId}.yml`
      ],
      { cwd: worktreePath, stdio: "inherit" }
    );
    spawnSync4(
      "git",
      ["commit", "-m", `chore(lanes): ${issueId} lane manifest and sync metadata`],
      { cwd: worktreePath, stdio: "inherit" }
    );
    emitJson({
      ok: true,
      code: "lane_started",
      issue_id: issueId,
      tier,
      branch,
      worktree_path: worktreePath,
      cwd: setup.execution_location.cwd,
      execution_location: setup.execution_location,
      lease_code: lease.code,
      lease_path: lease.lease_path,
      manifest_path: relativeToRoot(manifestPath),
      file_scope_lock: normalizedFiles,
      expected_proof_paths: manifest.expected_proof_paths,
      preflight_token: preflight.tokenRelativePath,
      status: "started"
    });
  } catch (error) {
    emitJson({
      ok: false,
      code: "lane_start_failed",
      message: error instanceof Error ? error.message : String(error),
      issue_id: issueId || null,
      tier: tierInput ?? null,
      branch: branch ?? null
    });
    process.exit(1);
  }
}
var isDirectRun = process.argv[1] != null && fileURLToPath3(__agentOsKitModuleUrl) === process.argv[1];
if (isDirectRun) {
  main4();
}

// packages/core/src/lane-state.ts
var LANE_STATE_SCHEMA_VERSION = 1;
var LOCKING_STATUSES = /* @__PURE__ */ new Set([
  "running",
  "blocked",
  "stale_reclaim_required"
]);
var LANE_STATUSES = /* @__PURE__ */ new Set([
  "running",
  "blocked",
  "stale_reclaim_required",
  "released",
  "reclaimed"
]);
var LANE_HOST_KINDS = /* @__PURE__ */ new Set([
  "github-actions",
  "workstation",
  "cloud-session",
  "other"
]);
function emptyLaneState(repository) {
  return {
    schema_version: LANE_STATE_SCHEMA_VERSION,
    repository,
    generation: 0,
    next_fence: 1,
    lanes: [],
    merge_locks: [],
    retired_attempts: [],
    authority: {
      mode: "shared",
      epoch: 0,
      authority_actors: [],
      local_authority: null,
      delegation: null,
      export: null,
      import_ack: null
    },
    requests: []
  };
}
function acquireLane(input) {
  return (doc, now) => {
    const inputErrors = acquireInputErrors(input);
    if (inputErrors.length > 0) {
      return refuse("lane_state_invalid_input", inputErrors.join("; "));
    }
    const scope = normalizeScope(input.file_scope_lock);
    const digest = acquireDigest(input, scope);
    const retired = doc.retired_attempts.find((entry) => entry.attempt_id === input.attempt_id);
    if (retired) {
      return refuse(
        "lane_attempt_mismatch",
        `attempt_id ${input.attempt_id} already ran for ${retired.lane_key} and ended ${retired.final_status}; use a new attempt_id`
      );
    }
    const sameAttempt = doc.lanes.find((lane2) => lane2.attempt_id === input.attempt_id);
    if (sameAttempt) {
      if (sameAttempt.lane_key !== input.lane_key || !LOCKING_STATUSES.has(sameAttempt.status)) {
        return refuse(
          "lane_attempt_mismatch",
          `attempt_id ${input.attempt_id} is already used by ${sameAttempt.lane_key} (${sameAttempt.status})`
        );
      }
      if (sameAttempt.request_digest !== digest) {
        return refuse(
          "lane_attempt_mismatch",
          `attempt_id ${input.attempt_id} was admitted with different parameters; use a new attempt_id`
        );
      }
      return { ok: true, next: null, value: sameAttempt };
    }
    const working = markExpired(doc, now);
    const locking = working.lanes.filter((lane2) => LOCKING_STATUSES.has(lane2.status));
    const sameKey = locking.find((lane2) => lane2.lane_key === input.lane_key);
    if (sameKey) {
      return {
        ...refuse(
          sameKey.status === "stale_reclaim_required" ? "lane_stale_reclaim_required" : "lane_already_held",
          `${input.lane_key} is already held by attempt ${sameKey.attempt_id} on ${sameKey.host.kind}:${sameKey.host.id} (${sameKey.status})`
        ),
        conflicting_lane_key: sameKey.lane_key
      };
    }
    for (const lane2 of locking) {
      const overlap = overlappingScope2(scope, lane2.file_scope_lock);
      if (overlap.length === 0) continue;
      const stale = lane2.status === "stale_reclaim_required";
      return {
        ...refuse(
          stale ? "lane_stale_reclaim_required" : "lane_scope_conflict",
          stale ? `Requested scope overlaps expired lane ${lane2.lane_key}, which requires explicit reclaim` : `Requested scope overlaps active lane ${lane2.lane_key}`
        ),
        conflicting_lane_key: lane2.lane_key,
        overlapping_files: overlap
      };
    }
    const violations = checkConcurrencyLimits(
      locking.map(asManifestForLimits),
      input.lane_type,
      input.executor,
      input.policy
    );
    if (violations.length > 0) {
      return { ...refuse("lane_concurrency_limit", violations[0].message), violations };
    }
    const nowIso2 = now.toISOString();
    const lane = {
      lane_key: input.lane_key,
      attempt_id: input.attempt_id,
      fence: working.next_fence,
      branch: input.branch,
      executor: input.executor,
      lane_type: input.lane_type,
      host: input.host,
      file_scope_lock: scope,
      status: "running",
      acquired_at: nowIso2,
      heartbeat_at: nowIso2,
      expires_at: new Date(now.getTime() + input.ttl_ms).toISOString(),
      ...input.work_order ? { work_order: input.work_order } : {},
      request_digest: digest,
      pr: null,
      head_sha: null
    };
    const replaced = working.lanes.filter((l) => l.lane_key === input.lane_key && !LOCKING_STATUSES.has(l.status));
    return {
      ok: true,
      next: {
        ...working,
        next_fence: working.next_fence + 1,
        lanes: [...working.lanes.filter((l) => !replaced.includes(l)), lane],
        retired_attempts: [
          ...working.retired_attempts,
          ...replaced.map((l) => ({ attempt_id: l.attempt_id, lane_key: l.lane_key, final_status: l.status, fence: l.fence }))
        ]
      },
      value: lane
    };
  };
}
function heartbeatLane(input) {
  return (doc, now) => {
    if (!isPositiveTtl(input.ttl_ms)) return refuse("lane_state_invalid_input", "ttl_ms must be positive");
    if (input.status !== void 0 && input.status !== "running" && input.status !== "blocked") {
      return refuse("lane_state_invalid_input", `heartbeat status must be running or blocked: ${String(input.status)}`);
    }
    return withFencedLane(markExpired(doc, now), input, (lane) => {
      if (lane.status !== "running" && lane.status !== "blocked") {
        return refuse("lane_fence_mismatch", `${lane.lane_key} is ${lane.status}; heartbeat refused`);
      }
      return {
        ...lane,
        status: input.status ?? lane.status,
        heartbeat_at: now.toISOString(),
        expires_at: new Date(now.getTime() + input.ttl_ms).toISOString()
      };
    });
  };
}
function recordLanePr(input) {
  return (doc, now) => withFencedLane(markExpired(doc, now), input, (lane) => {
    if (lane.status !== "running" && lane.status !== "blocked") {
      return refuse("lane_fence_mismatch", `${lane.lane_key} is ${lane.status}; PR record refused`);
    }
    return { ...lane, pr: input.pr, head_sha: input.head_sha };
  });
}
function releaseLane(input) {
  return (doc, now) => {
    const result = withFencedLane(markExpired(doc, now), input, (lane) => {
      if (lane.status === "stale_reclaim_required") {
        return refuse(
          "lane_stale_reclaim_required",
          `${lane.lane_key} expired; an expired lane is cleared only by an explicit reclaim`
        );
      }
      if (lane.status !== "running" && lane.status !== "blocked") {
        return refuse("lane_fence_mismatch", `${lane.lane_key} is already ${lane.status}`);
      }
      return { ...lane, status: "released" };
    });
    if (!result.ok || !result.next) return result;
    return {
      ...result,
      next: {
        ...result.next,
        merge_locks: result.next.merge_locks.filter((lock) => lock.attempt_id !== input.attempt_id)
      }
    };
  };
}
function reclaimLane(input) {
  return (doc, now) => {
    if (!input.actor.trim() || !input.reason.trim()) {
      return refuse("lane_state_invalid_input", "reclaim requires an actor and a reason");
    }
    const working = markExpired(doc, now);
    const lane = working.lanes.find(
      (candidate) => candidate.lane_key === input.lane_key && LOCKING_STATUSES.has(candidate.status)
    );
    if (!lane) return refuse("lane_not_found", `No held lane for ${input.lane_key}`);
    if (lane.status !== "stale_reclaim_required") {
      return refuse("lane_not_stale", `${input.lane_key} is ${lane.status}; only expired lanes can be reclaimed`);
    }
    const reclaimed = {
      ...lane,
      status: "reclaimed",
      reclaim_history: [
        ...lane.reclaim_history ?? [],
        {
          reclaimed_at: now.toISOString(),
          actor: input.actor,
          reason: input.reason,
          previous_attempt_id: lane.attempt_id,
          previous_fence: lane.fence,
          previous_host: lane.host,
          previous_status: lane.status
        }
      ]
    };
    return {
      ok: true,
      next: {
        ...working,
        lanes: working.lanes.map((candidate) => candidate === lane ? reclaimed : candidate),
        merge_locks: working.merge_locks.filter((lock) => lock.attempt_id !== lane.attempt_id)
      },
      value: reclaimed
    };
  };
}
function acquireSharedMergeLock(input) {
  return (doc, now) => {
    if (!isPositiveTtl(input.ttl_ms)) return refuse("lane_state_invalid_input", "ttl_ms must be positive");
    const working = markExpired(doc, now);
    const lane = findFenced(working, input);
    if (!lane.ok) return lane;
    if (lane.value.status !== "running") {
      return refuse("lane_fence_mismatch", `${input.lane_key} is ${lane.value.status}; merge lock refused`);
    }
    const existing = working.merge_locks.find((lock2) => lock2.attempt_id === input.attempt_id);
    if (existing) return { ok: true, next: null, value: existing };
    const live = working.merge_locks.filter((lock2) => Date.parse(lock2.expires_at) > now.getTime());
    if (live.length >= Math.max(1, input.merge_serialized_max)) {
      return {
        ...refuse("merge_lock_held", `Merge lock held by ${live.map((lock2) => lock2.lane_key).join(", ")}`),
        conflicting_lane_key: live[0].lane_key
      };
    }
    if (live.length < working.merge_locks.length) {
      const expired = working.merge_locks.find((lock2) => Date.parse(lock2.expires_at) <= now.getTime());
      return {
        ...refuse("merge_lock_held", `Merge lock for ${expired.lane_key} expired and requires explicit release`),
        conflicting_lane_key: expired.lane_key
      };
    }
    const lock = {
      lane_key: input.lane_key,
      attempt_id: input.attempt_id,
      fence: input.fence,
      acquired_at: now.toISOString(),
      expires_at: new Date(now.getTime() + input.ttl_ms).toISOString()
    };
    return { ok: true, next: { ...working, merge_locks: [...working.merge_locks, lock] }, value: lock };
  };
}
function releaseSharedMergeLock(input) {
  return (doc) => {
    const lock = doc.merge_locks.find((candidate) => candidate.attempt_id === input.attempt_id);
    if (!lock) return { ok: true, next: null, value: null };
    if (lock.fence !== input.fence || lock.lane_key !== input.lane_key) {
      return refuse("lane_fence_mismatch", `Merge lock for ${lock.lane_key} is held under fence ${lock.fence}`);
    }
    return {
      ok: true,
      next: { ...doc, merge_locks: doc.merge_locks.filter((candidate) => candidate !== lock) },
      value: null
    };
  };
}
function validateLaneStateDocument(input) {
  const errors = [];
  if (!isRecord3(input)) return ["lane state must be an object"];
  if (input.schema_version !== LANE_STATE_SCHEMA_VERSION) {
    errors.push(`schema_version must be ${LANE_STATE_SCHEMA_VERSION}`);
  }
  if (typeof input.repository !== "string" || !input.repository) errors.push("repository is required");
  if (!isNonNegativeInt(input.generation)) errors.push("generation must be a non-negative integer");
  if (!isNonNegativeInt(input.next_fence) || input.next_fence < 1) {
    errors.push("next_fence must be a positive integer");
  }
  if (!Array.isArray(input.lanes)) errors.push("lanes must be an array");
  if (!Array.isArray(input.merge_locks)) errors.push("merge_locks must be an array");
  if (!Array.isArray(input.retired_attempts)) errors.push("retired_attempts must be an array");
  if (!Array.isArray(input.requests)) errors.push("requests must be an array");
  const authority = input.authority;
  if (!isRecord3(authority) || !["shared", "draining", "frozen", "local", "delegated"].includes(String(authority.mode)) || !isNonNegativeInt(authority.epoch) || !Array.isArray(authority.authority_actors)) {
    errors.push("authority must have a valid mode, epoch and authority_actors");
  } else if (authority.mode === "delegated" && !isValidDelegation(authority.delegation)) {
    errors.push("delegated mode needs a delegation record with partition, max_lanes and a boolean merge_lock_delegated");
  } else if (authority.mode === "frozen" && !authority.export) {
    errors.push("frozen mode needs an export record");
  } else if (authority.mode === "local" && !authority.local_authority) {
    errors.push("local mode needs local_authority");
  }
  if (errors.length > 0) return errors;
  const doc = input;
  const fences = /* @__PURE__ */ new Set();
  const attempts = /* @__PURE__ */ new Set();
  for (const lane of doc.lanes) {
    if (!isRecord3(lane) || typeof lane.lane_key !== "string" || typeof lane.attempt_id !== "string") {
      errors.push("every lane needs lane_key and attempt_id");
      continue;
    }
    if (!isNonNegativeInt(lane.fence) || lane.fence >= doc.next_fence) {
      errors.push(`${lane.lane_key}: fence must be below next_fence`);
    }
    if (fences.has(lane.fence)) errors.push(`${lane.lane_key}: fence ${lane.fence} reused`);
    fences.add(lane.fence);
    if (attempts.has(lane.attempt_id)) errors.push(`${lane.lane_key}: attempt_id ${lane.attempt_id} reused`);
    attempts.add(lane.attempt_id);
    if (!Array.isArray(lane.file_scope_lock) || lane.file_scope_lock.length === 0) {
      errors.push(`${lane.lane_key}: file_scope_lock must be a non-empty array`);
    }
    for (const field of ["acquired_at", "heartbeat_at", "expires_at"]) {
      if (Number.isNaN(Date.parse(String(lane[field])))) errors.push(`${lane.lane_key}: ${field} must be ISO time`);
    }
    if (!LANE_EXECUTORS.has(lane.executor)) errors.push(`${lane.lane_key}: executor ${String(lane.executor)} is not recognised`);
    if (!LANE_STATUSES.has(lane.status)) errors.push(`${lane.lane_key}: status ${String(lane.status)} is not recognised`);
  }
  for (const entry of doc.retired_attempts) {
    if (attempts.has(entry.attempt_id)) errors.push(`attempt_id ${entry.attempt_id} is both live and retired, or retired twice`);
    attempts.add(entry.attempt_id);
  }
  const locking = doc.lanes.filter((lane) => LOCKING_STATUSES.has(lane.status));
  const lockingKeys = /* @__PURE__ */ new Set();
  for (let i = 0; i < locking.length; i += 1) {
    const lane = locking[i];
    if (lockingKeys.has(lane.lane_key)) errors.push(`${lane.lane_key}: held twice`);
    lockingKeys.add(lane.lane_key);
    for (let j = i + 1; j < locking.length; j += 1) {
      const other = locking[j];
      const overlap = overlappingScope2(lane.file_scope_lock ?? [], other.file_scope_lock ?? []);
      if (overlap.length > 0) {
        errors.push(`${lane.lane_key} and ${other.lane_key} hold overlapping scope: ${overlap.join(", ")}`);
      }
    }
  }
  for (const lock of doc.merge_locks) {
    const owner = locking.find((lane) => lane.attempt_id === lock.attempt_id);
    if (!owner || owner.fence !== lock.fence) {
      errors.push(`merge lock for ${lock.lane_key} does not match a held lane and fence`);
    }
  }
  return errors;
}
async function transactLaneState(store, transition, message, options = {}) {
  const maxAttempts = options.maxAttempts ?? 8;
  const now = options.now ?? (() => /* @__PURE__ */ new Date());
  const backoff = options.backoffMs ?? ((attempt) => Math.min(2e3, 50 * 2 ** attempt) * (0.5 + Math.random()));
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let snapshot;
    try {
      snapshot = await store.read();
    } catch (error) {
      return unreachable(error);
    }
    const readErrors = validateLaneStateDocument(snapshot.doc);
    if (readErrors.length > 0) {
      return { ok: false, code: "lane_state_invalid", message: readErrors.join("; ") };
    }
    const result = transition(snapshot.doc, now());
    if (!result.ok) return result;
    if (result.next === null) {
      return { ok: true, value: result.value, version: snapshot.version, written: false, attempts: attempt };
    }
    const next = { ...result.next, generation: snapshot.doc.generation + 1 };
    const nextErrors = validateLaneStateDocument(next);
    if (nextErrors.length > 0) {
      return { ok: false, code: "lane_state_invalid", message: `transition produced: ${nextErrors.join("; ")}` };
    }
    let written;
    try {
      written = await store.compareAndSwap(snapshot.version, next, message);
    } catch (error) {
      return unreachable(error);
    }
    if (written.ok) {
      return { ok: true, value: result.value, version: written.version, written: true, attempts: attempt };
    }
    if (attempt < maxAttempts) await sleep(backoff(attempt));
  }
  return {
    ok: false,
    code: "lane_state_contended",
    message: `Lane state changed under ${maxAttempts} consecutive attempts; nothing was written`
  };
}
function markExpired(doc, now) {
  let changed = false;
  const lanes = doc.lanes.map((lane) => {
    if ((lane.status === "running" || lane.status === "blocked") && Date.parse(lane.expires_at) <= now.getTime()) {
      changed = true;
      return { ...lane, status: "stale_reclaim_required" };
    }
    return lane;
  });
  return changed ? { ...doc, lanes } : doc;
}
function overlappingScope2(left, right) {
  return left.filter((l) => right.some((r) => scopeOverlaps(l, r)));
}
function scopeOverlaps(left, right) {
  const lhs = normalizeLockPattern2(left);
  const rhs = normalizeLockPattern2(right);
  return lhs === rhs || lhs.startsWith(`${rhs}/`) || rhs.startsWith(`${lhs}/`);
}
function normalizeLockPattern2(input) {
  let normalized = path15.posix.normalize(input.trim().replaceAll("\\", "/"));
  normalized = normalized.replace(/(?:\/\*\*)+$/, "").replace(/\/+$/, "");
  if (normalized === "." || normalized === "**") return "";
  return normalized.replace(/^\.\//, "");
}
function normalizeScope(scope) {
  return [...new Set(scope.map((entry) => normalizeLockPattern2(entry.trim())).filter(Boolean))].sort();
}
function acquireDigest(input, scope) {
  const canonical = JSON.stringify([
    input.lane_key,
    input.branch,
    input.executor,
    input.lane_type,
    scope,
    input.work_order?.ref ?? null,
    input.work_order?.blob_sha ?? null
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}
function isValidDelegation(value) {
  if (!isRecord3(value)) return false;
  return typeof value.delegation_id === "string" && Array.isArray(value.partition) && value.partition.length > 0 && value.partition.every((entry) => typeof entry === "string") && Number.isInteger(value.max_lanes) && value.max_lanes > 0 && typeof value.merge_lock_delegated === "boolean";
}
function isPositiveTtl(ttlMs) {
  return Number.isFinite(ttlMs) && ttlMs > 0;
}
function acquireInputErrors(input) {
  const errors = [];
  for (const field of ["lane_key", "attempt_id", "branch"]) {
    if (typeof input[field] !== "string" || !input[field].trim()) errors.push(`${field} is required`);
  }
  if (!Array.isArray(input.file_scope_lock) || normalizeScope(input.file_scope_lock).length === 0) {
    errors.push("file_scope_lock must list at least one path");
  }
  for (const entry of input.file_scope_lock ?? []) {
    const normalized = normalizeLockPattern2(String(entry));
    if (normalized === "") {
      errors.push(`file_scope_lock entry ${JSON.stringify(entry)} names the whole repository; list the paths instead`);
    } else if (/^[a-zA-Z]:/.test(normalized) || normalized.startsWith("/") || normalized.split("/").includes("..")) {
      errors.push(`file_scope_lock entries must be repository-relative: ${entry}`);
    }
  }
  if (!isPositiveTtl(input.ttl_ms)) errors.push("ttl_ms must be positive");
  if (!LANE_EXECUTORS.has(input.executor)) {
    errors.push(`executor must be one of ${[...LANE_EXECUTORS].join(", ")}: ${String(input.executor)}`);
  }
  if (typeof input.lane_type !== "string" || !isCanonicalLaneType(input.lane_type)) {
    errors.push(`lane_type is not a canonical lane type: ${String(input.lane_type)}`);
  }
  if (!LANE_HOST_KINDS.has(input.host?.kind)) errors.push(`host.kind is not recognised: ${String(input.host?.kind)}`);
  if (typeof input.host?.id !== "string" || !input.host.id) errors.push("host.id is required");
  return errors;
}
function asManifestForLimits(lane) {
  return {
    issue_id: lane.lane_key,
    status: "in_progress",
    executor: lane.executor,
    lane_type: lane.lane_type
  };
}
function findFenced(doc, input) {
  const lane = doc.lanes.find((candidate) => candidate.attempt_id === input.attempt_id);
  if (!lane || lane.lane_key !== input.lane_key) {
    return refuse("lane_not_found", `No lane ${input.lane_key} with attempt ${input.attempt_id}`);
  }
  if (lane.fence !== input.fence) {
    return refuse("lane_fence_mismatch", `${input.lane_key} fence is ${lane.fence}, caller presented ${input.fence}`);
  }
  return { ok: true, value: lane };
}
function withFencedLane(doc, input, update) {
  const found = findFenced(doc, input);
  if (!found.ok) return found;
  const updated = update(found.value);
  if ("ok" in updated && updated.ok === false) return updated;
  const lane = updated;
  return {
    ok: true,
    next: { ...doc, lanes: doc.lanes.map((candidate) => candidate === found.value ? lane : candidate) },
    value: lane
  };
}
function refuse(code, message) {
  return { ok: false, code, message };
}
function unreachable(error) {
  return {
    ok: false,
    code: "lane_state_unreachable",
    message: `Lane state store unreachable; failing closed: ${error instanceof Error ? error.message : String(error)}`
  };
}
function isRecord3(input) {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}
function isNonNegativeInt(input) {
  return typeof input === "number" && Number.isInteger(input) && input >= 0;
}
function describeLaneState(doc, now, options = {}) {
  const skew = options.skewMarginMs ?? 2 * 60 * 1e3;
  return doc.lanes.filter((lane) => options.includeInactive || LOCKING_STATUSES.has(lane.status)).map((lane) => {
    let status;
    if (lane.status === "released" || lane.status === "reclaimed") status = lane.status;
    else if (lane.status === "stale_reclaim_required") status = "stale";
    else if (Date.parse(lane.expires_at) + skew <= now.getTime()) status = "stale";
    else status = lane.status;
    return {
      lane_key: lane.lane_key,
      attempt_id: lane.attempt_id,
      fence: lane.fence,
      status,
      host: `${lane.host.kind}:${lane.host.id}`,
      branch: lane.branch,
      executor: lane.executor,
      lane_type: lane.lane_type,
      file_scope_lock: lane.file_scope_lock,
      heartbeat_age_minutes: Math.max(0, Math.round((now.getTime() - Date.parse(lane.heartbeat_at)) / 6e4)),
      expires_at: lane.expires_at,
      pr: lane.pr ?? null
    };
  });
}

// packages/core/src/lane-state-github.ts
var DEFAULT_LANE_STATE_BRANCH = "agent-os/lane-state";
var LANE_STATE_FILE = "lanes.json";
var GitHubLaneStateError = class extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
    this.name = "GitHubLaneStateError";
  }
  status;
};
var GitHubLaneStateStore = class {
  repository;
  branch;
  request;
  constructor(options) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repository)) {
      throw new Error(`repository must be owner/name: ${options.repository}`);
    }
    this.repository = options.repository;
    this.branch = options.branch ?? DEFAULT_LANE_STATE_BRANCH;
    this.request = options.request;
  }
  async read() {
    const ref = await this.request("GET", `${this.repoPath()}/git/ref/heads/${this.branch}`);
    if (ref.status === 404) {
      return { doc: emptyLaneState(this.repository), version: null };
    }
    const refBody = await expectOk(ref, "read lane-state ref");
    const head = refBody.object?.sha;
    if (!head) throw new GitHubLaneStateError("lane-state ref has no target", ref.status);
    const file = await this.request(
      "GET",
      `${this.repoPath()}/contents/${LANE_STATE_FILE}?ref=${encodeURIComponent(head)}`
    );
    const fileBody = await expectOk(file, "read lanes.json");
    if (fileBody.encoding !== "base64" || typeof fileBody.content !== "string") {
      throw new GitHubLaneStateError("lanes.json is not a base64 file", file.status);
    }
    const doc = JSON.parse(Buffer.from(fileBody.content, "base64").toString("utf8"));
    if (doc.repository !== this.repository) {
      throw new GitHubLaneStateError(
        `lanes.json belongs to ${String(doc.repository)}, not ${this.repository}`,
        file.status
      );
    }
    return { doc, version: head };
  }
  async compareAndSwap(expectedVersion, next, message) {
    const tree = await expectOk(
      await this.request("POST", `${this.repoPath()}/git/trees`, {
        tree: [
          {
            path: LANE_STATE_FILE,
            mode: "100644",
            type: "blob",
            content: `${JSON.stringify(next, null, 2)}
`
          }
        ]
      }),
      "create lane-state tree"
    );
    const commit = await expectOk(
      await this.request("POST", `${this.repoPath()}/git/commits`, {
        message: `${message}

lane-state generation ${next.generation}`,
        tree: tree.sha,
        parents: expectedVersion ? [expectedVersion] : []
      }),
      "create lane-state commit"
    );
    const update = expectedVersion === null ? await this.request("POST", `${this.repoPath()}/git/refs`, {
      ref: `refs/heads/${this.branch}`,
      sha: commit.sha
    }) : await this.request("PATCH", `${this.repoPath()}/git/refs/heads/${this.branch}`, {
      sha: commit.sha,
      force: false
    });
    if (update.status === 422 || update.status === 409) return { ok: false, reason: "conflict" };
    await expectOk(update, "move lane-state ref");
    return { ok: true, version: commit.sha };
  }
  repoPath() {
    return `/repos/${this.repository}`;
  }
};
function fetchGitHubRequest(options) {
  const apiUrl = (options.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  return async (method, path18, body) => {
    const response = await fetchImpl(`${apiUrl}${path18}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${options.token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "agent-os-lane-state",
        ...body === void 0 ? {} : { "content-type": "application/json" }
      },
      body: body === void 0 ? void 0 : JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 15e3)
    });
    return {
      status: response.status,
      json: () => response.json(),
      date: response.headers.get("date")
    };
  };
}
async function expectOk(response, action) {
  if (response.status >= 200 && response.status < 300) {
    return await response.json();
  }
  let detail = "";
  try {
    const body = await response.json();
    detail = body.message ? `: ${body.message}` : "";
  } catch {
  }
  throw new GitHubLaneStateError(`${action} failed with HTTP ${response.status}${detail}`, response.status);
}

// packages/core/src/lane-state-requests.ts
import { createHash as createHash2 } from "node:crypto";
var REQUEST_LOG_LIMIT = 500;
var REQUEST_MAX_WINDOW_MS = 15 * 60 * 1e3;
var REQUEST_RETENTION_MS = REQUEST_MAX_WINDOW_MS + 10 * 60 * 1e3;
var LANE_REQUEST_OPS = /* @__PURE__ */ new Set([
  "acquire",
  "heartbeat",
  "record-pr",
  "release",
  "reclaim",
  "merge-lock-acquire",
  "merge-lock-release",
  "begin-drain",
  "abort-drain",
  "freeze-export",
  "ack-import",
  "handover-local",
  "enter-delegated",
  "exit-delegated",
  "resume-shared"
]);
var LANE_OPS = /* @__PURE__ */ new Set([
  "acquire",
  "heartbeat",
  "record-pr",
  "release",
  "reclaim",
  "merge-lock-acquire",
  "merge-lock-release"
]);
var DRAIN_OPS = /* @__PURE__ */ new Set([
  "heartbeat",
  "record-pr",
  "release",
  "reclaim",
  "merge-lock-acquire",
  "merge-lock-release"
]);
var AUTHORITY_OPS_BY_MODE = {
  shared: /* @__PURE__ */ new Set(["begin-drain"]),
  draining: /* @__PURE__ */ new Set(["abort-drain", "freeze-export"]),
  frozen: /* @__PURE__ */ new Set(["abort-drain", "ack-import", "handover-local"]),
  local: /* @__PURE__ */ new Set(["enter-delegated", "resume-shared"]),
  delegated: /* @__PURE__ */ new Set(["exit-delegated"])
};
function requestDigest(request, actor) {
  return createHash2("sha256").update(canonicalJson([request.op, request.params, actor])).digest("hex");
}
function frozenExportDigest(doc) {
  if (doc.authority.mode !== "frozen" || !doc.authority.export) return null;
  return exportDigest({ ...doc, generation: doc.authority.export.generation });
}
function exportDigest(doc) {
  return createHash2("sha256").update(
    canonicalJson({
      generation: doc.generation,
      lanes: doc.lanes,
      merge_locks: doc.merge_locks,
      retired_attempts: doc.retired_attempts
    })
  ).digest("hex");
}
function applyLaneRequest(request, options) {
  return (doc, now) => {
    const actor = options.actor.trim();
    const digest = requestDigest(request, actor);
    const previous = doc.requests.find((record2) => record2.request_id === request.request_id);
    if (previous) {
      if (previous.digest !== digest) {
        return {
          ok: false,
          code: "lane_state_invalid_input",
          message: `request_id ${request.request_id} was already used for a different operation, parameters or actor`
        };
      }
      return {
        ok: true,
        next: null,
        value: { ok: previous.ok, code: previous.code, value: previous.value, replayed: true }
      };
    }
    const outcome = logIsSaturated(doc, now) ? refusal("request_log_saturated", "Too many requests inside the retention period; retry shortly") : decide(request, actor, doc, now, options);
    if (outcome.code === "request_log_saturated") {
      return {
        ok: true,
        next: null,
        value: { ok: false, code: outcome.code, message: outcome.message, replayed: false }
      };
    }
    const base = outcome.next ?? doc;
    const record = {
      request_id: request.request_id,
      op: request.op,
      actor,
      digest,
      ok: outcome.ok,
      code: outcome.code,
      at: now.toISOString(),
      generation: doc.generation + 1,
      ...outcome.value === void 0 ? {} : { value: outcome.value }
    };
    return {
      ok: true,
      next: { ...base, requests: [...base.requests, record].slice(-REQUEST_LOG_LIMIT) },
      value: { ok: outcome.ok, code: outcome.code, message: outcome.message, value: outcome.value, replayed: false }
    };
  };
}
function decide(request, actor, doc, now, options) {
  if (!actor) return refusal("request_actor_missing", "The writer could not authenticate the requesting actor");
  if (!request.request_id?.trim()) return refusal("lane_state_invalid_input", "request_id is required");
  const notAfter = Date.parse(request.not_after);
  if (Number.isNaN(notAfter)) return refusal("lane_state_invalid_input", "not_after must be an ISO time");
  if (notAfter > now.getTime() + REQUEST_MAX_WINDOW_MS) {
    return refusal("lane_state_invalid_input", `not_after may be at most ${REQUEST_MAX_WINDOW_MS / 6e4} minutes ahead`);
  }
  if (notAfter < now.getTime()) {
    return refusal("request_expired", `request ${request.request_id} arrived after its deadline ${request.not_after}`);
  }
  const mode = doc.authority.mode;
  if (LANE_OPS.has(request.op)) {
    const gate = laneOpGate(request, doc);
    if (gate) return gate;
    return runLaneOp(request, actor, doc, now, options);
  }
  const authorityActors = options.authority_actors ?? doc.authority.authority_actors;
  if (!authorityActors.includes(actor)) {
    return refusal("authority_actor_not_allowed", `${actor} may not change the lane-state authority`);
  }
  if (!AUTHORITY_OPS_BY_MODE[mode].has(request.op)) {
    return refusal("authority_transition_invalid", `${request.op} is not allowed in mode ${mode}`);
  }
  return runAuthorityOp(request, doc, now);
}
function laneOpGate(request, doc) {
  const { mode, local_authority, delegation } = doc.authority;
  switch (mode) {
    case "shared":
      return null;
    case "draining":
      return DRAIN_OPS.has(request.op) ? null : refusal("authority_draining", "Shared lane state is draining; new lanes are refused everywhere");
    case "frozen":
      return refusal("authority_frozen", "Shared lane state is frozen for export; nothing may change");
    case "local":
      return refusal("authority_is_local", `Lanes are admitted only by the local authority ${local_authority}`);
    case "delegated": {
      if (request.op === "merge-lock-acquire" && !delegation.merge_lock_delegated) {
        return refusal("merge_lock_not_delegated", "The local authority did not delegate merge serialisation");
      }
      if (request.op !== "acquire") return null;
      const outside = request.params.file_scope_lock.filter(
        (entry) => !delegation.partition.some((root) => insidePartition(entry, root))
      );
      if (outside.length > 0) {
        return refusal("scope_outside_partition", `Scope outside the delegated partition: ${outside.join(", ")}`);
      }
      const locking = doc.lanes.filter((lane) => LOCKING_STATUSES.has(lane.status));
      if (locking.some((lane) => lane.attempt_id === request.params.attempt_id)) return null;
      if (locking.length >= delegation.max_lanes) {
        return refusal("lane_concurrency_limit", `The delegated partition allows ${delegation.max_lanes} lane(s)`);
      }
      return null;
    }
  }
}
function runLaneOp(request, actor, doc, now, options) {
  let result;
  switch (request.op) {
    case "acquire": {
      const acquired = acquireLane({ ...request.params, policy: options.policy })(doc, now);
      if (acquired.ok && acquired.next) {
        const epoch = doc.authority.epoch;
        const stamped = { ...acquired.value, epoch };
        result = {
          ...acquired,
          value: stamped,
          next: {
            ...acquired.next,
            lanes: acquired.next.lanes.map((lane) => lane === acquired.value ? stamped : lane)
          }
        };
      } else {
        result = acquired;
      }
      break;
    }
    case "heartbeat":
      result = heartbeatLane(request.params)(doc, now);
      break;
    case "record-pr":
      result = recordLanePr(request.params)(doc, now);
      break;
    case "release":
      result = releaseLane(request.params)(doc, now);
      break;
    case "reclaim":
      result = reclaimLane({ ...request.params, actor })(doc, now);
      break;
    case "merge-lock-acquire":
      result = acquireSharedMergeLock({ ...request.params, merge_serialized_max: options.merge_serialized_max })(doc, now);
      break;
    case "merge-lock-release":
      result = releaseSharedMergeLock(request.params)(doc, now);
      break;
    default:
      return refusal("lane_state_invalid_input", `unknown lane operation ${request.op}`);
  }
  if (!result.ok) return { ok: false, code: result.code, message: result.message };
  return { ok: true, code: `${request.op}_ok`, value: result.value, next: result.next ?? void 0 };
}
function runAuthorityOp(request, doc, now) {
  const authority = doc.authority;
  const withAuthority = (next, base = doc) => ({
    ok: true,
    code: `${request.op}_ok`,
    value: { mode: next.mode ?? authority.mode, epoch: next.epoch ?? authority.epoch },
    next: { ...base, authority: { ...authority, ...next } }
  });
  const working = markExpired(doc, now);
  const held = working.lanes.filter((lane) => LOCKING_STATUSES.has(lane.status));
  switch (request.op) {
    case "begin-drain":
      return withAuthority({ mode: "draining", epoch: authority.epoch + 1 });
    case "abort-drain":
      if (authority.import_ack) {
        return refusal("authority_transition_invalid", "The export was already imported; hand over instead");
      }
      return withAuthority({ mode: "shared", epoch: authority.epoch + 1, export: null });
    case "freeze-export": {
      if (held.length > 0 || working.merge_locks.length > 0) {
        return refusal(
          "authority_drain_incomplete",
          `Drain is not finished: ${held.map((lane) => `${lane.lane_key} (${lane.status})`).join(", ") || "merge lock held"}`
        );
      }
      const frozenGeneration = doc.generation + 1;
      const snapshot = { ...working, generation: frozenGeneration };
      return withAuthority(
        { mode: "frozen", epoch: authority.epoch + 1, export: { generation: frozenGeneration, digest: exportDigest(snapshot) } },
        working
      );
    }
    case "ack-import":
      if (!authority.export || request.params.export_digest !== authority.export.digest) {
        return refusal("import_ack_mismatch", "The acknowledged digest does not match the frozen export");
      }
      return withAuthority({ import_ack: request.params.export_digest });
    case "handover-local":
      if (!authority.import_ack || authority.import_ack !== authority.export?.digest) {
        return refusal("import_not_acknowledged", "Hand-over needs a verified import acknowledgment first");
      }
      if (request.params.export_digest !== authority.import_ack) {
        return refusal("handover_export_mismatch", "The hand-over names an export other than the acknowledged one");
      }
      if (!request.params.local_authority?.trim()) {
        return refusal("lane_state_invalid_input", "local_authority is required");
      }
      return withAuthority({ mode: "local", epoch: authority.epoch + 1, local_authority: request.params.local_authority });
    case "enter-delegated": {
      if (request.params.local_authority !== authority.local_authority) {
        return refusal("authority_mismatch", `The local authority is ${authority.local_authority ?? "none"}, not ${request.params.local_authority}`);
      }
      const partition = request.params.partition.map(normalizeLockPattern2);
      if (partition.length === 0 || partition.some((entry) => entry === "" || entry.split("/").includes(".."))) {
        return refusal("lane_state_invalid_input", "partition must list repository-relative paths");
      }
      if (!Number.isInteger(request.params.max_lanes) || request.params.max_lanes < 1) {
        return refusal("lane_state_invalid_input", "max_lanes must be a positive integer");
      }
      if (held.length > 0) return refusal("authority_transition_invalid", "Shared lanes are still held");
      return withAuthority({
        mode: "delegated",
        epoch: authority.epoch + 1,
        delegation: {
          delegation_id: request.request_id,
          partition,
          max_lanes: request.params.max_lanes,
          merge_lock_delegated: request.params.merge_lock_delegated
        }
      });
    }
    case "exit-delegated":
      if (request.params.delegation_id !== authority.delegation?.delegation_id) {
        return refusal("delegation_mismatch", `The shared side is not delegated under ${request.params.delegation_id}`);
      }
      if (held.length > 0 || working.merge_locks.length > 0) {
        return refusal(
          "authority_drain_incomplete",
          `Delegated lanes still held: ${held.map((lane) => lane.lane_key).join(", ") || "merge lock held"}`
        );
      }
      return withAuthority({ mode: "local", epoch: authority.epoch + 1, delegation: null }, working);
    case "resume-shared":
      if (request.params.local_authority !== authority.local_authority) {
        return refusal("authority_mismatch", `The local authority is ${authority.local_authority ?? "none"}, not ${request.params.local_authority}`);
      }
      if (request.params.local_held_lanes !== 0 || !request.params.local_registry_digest) {
        return refusal("authority_transition_invalid", "Resume needs an empty local registry, declared with its digest");
      }
      return withAuthority({
        mode: "shared",
        epoch: authority.epoch + 1,
        local_authority: null,
        export: null,
        import_ack: null
      });
    default:
      return refusal("lane_state_invalid_input", `unknown operation ${request.op}`);
  }
}
function insidePartition(entry, root) {
  const path18 = normalizeLockPattern2(entry);
  return path18 === root || path18.startsWith(`${root}/`);
}
function refusal(code, message) {
  return { ok: false, code, message };
}
function logIsSaturated(doc, now) {
  if (doc.requests.length < REQUEST_LOG_LIMIT) return false;
  const oldest = Date.parse(doc.requests[0].at);
  return !(oldest <= now.getTime() - REQUEST_RETENTION_MS);
}
function canonicalJson(value) {
  return JSON.stringify(sortKeys(value));
}
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).filter(([, entry]) => entry !== void 0).sort(([left], [right]) => left.localeCompare(right)).map(([key, entry]) => [key, sortKeys(entry)])
    );
  }
  return value;
}

// packages/core/src/lane-state-writer.ts
var MAX_CLOCK_SKEW_MS = 2 * 6e4;
var MAX_OBSERVATION_AGE_MS = 3e4;
var LANE_STATE_WRITER_WORKFLOW = ".github/workflows/lane-state-writer.yml";
var UntrustedTimeError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "UntrustedTimeError";
  }
};
var TrustedClock = class {
  constructor(local = () => /* @__PURE__ */ new Date(), maxSkewMs = MAX_CLOCK_SKEW_MS, maxAgeMs = MAX_OBSERVATION_AGE_MS) {
    this.local = local;
    this.maxSkewMs = maxSkewMs;
    this.maxAgeMs = maxAgeMs;
  }
  local;
  maxSkewMs;
  maxAgeMs;
  observedAt = null;
  skewMs = 0;
  reset() {
    this.observedAt = null;
  }
  observe(dateHeader) {
    if (!dateHeader) return;
    const server = Date.parse(dateHeader);
    if (Number.isNaN(server)) return;
    const local = this.local().getTime();
    this.observedAt = local;
    this.skewMs = local - server;
  }
  now() {
    const local = this.local();
    if (this.observedAt === null) {
      throw new UntrustedTimeError("GitHub returned no Date header for this attempt; refusing to trust the runner clock");
    }
    if (local.getTime() - this.observedAt > this.maxAgeMs) {
      throw new UntrustedTimeError("The clock check is too old for this attempt");
    }
    if (Math.abs(this.skewMs) > this.maxSkewMs) {
      throw new UntrustedTimeError(
        `Runner clock differs from GitHub by ${Math.round(this.skewMs / 1e3)}s (limit ${this.maxSkewMs / 1e3}s)`
      );
    }
    return local;
  }
};
function observingRequest(request, clock) {
  return async (method, path18, body) => {
    const response = await request(method, path18, body);
    clock.observe(response.date);
    return response;
  };
}
var TrustedTimeStore = class {
  constructor(inner, clock) {
    this.inner = inner;
    this.clock = clock;
  }
  inner;
  clock;
  read() {
    this.clock.reset();
    return this.inner.read();
  }
  compareAndSwap(expected, next, message) {
    return this.inner.compareAndSwap(expected, next, message);
  }
};
function authorizeWriterRun(env) {
  const refuse2 = (message) => ({ ok: false, code: "writer_not_authorized", message });
  const repository = env.GITHUB_REPOSITORY ?? "";
  const defaultBranch = env.AGENT_OS_DEFAULT_BRANCH ?? "";
  const actor = (env.GITHUB_TRIGGERING_ACTOR || env.GITHUB_ACTOR || "").trim();
  if (env.GITHUB_ACTIONS !== "true") return refuse2("The writer runs only in GitHub Actions");
  if (!repository || !defaultBranch) return refuse2("GITHUB_REPOSITORY and AGENT_OS_DEFAULT_BRANCH are required");
  if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") {
    return refuse2(`The writer runs only on workflow_dispatch, not ${env.GITHUB_EVENT_NAME ?? "unknown"}`);
  }
  const ref = `refs/heads/${defaultBranch}`;
  if (env.GITHUB_REF !== ref) return refuse2(`The writer runs only on ${ref}, not ${env.GITHUB_REF ?? "unknown"}`);
  const workflowRef = `${repository}/${LANE_STATE_WRITER_WORKFLOW}@${ref}`;
  if (env.GITHUB_WORKFLOW_REF !== workflowRef) {
    return refuse2(`Unexpected workflow ${env.GITHUB_WORKFLOW_REF ?? "unknown"}; expected ${workflowRef}`);
  }
  if (!actor) return refuse2("GitHub supplied no triggering actor");
  return { ok: true, context: { repository, actor, defaultBranch } };
}
function parseWriterRequest(raw) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(`request is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("request must be a JSON object");
  const request = value;
  for (const key of Object.keys(request)) {
    if (!["request_id", "not_after", "op", "params"].includes(key)) {
      throw new Error(`request may not set ${key}; the writer supplies actor, policy and time`);
    }
  }
  if (typeof request.request_id !== "string" || !request.request_id.trim()) throw new Error("request_id is required");
  if (typeof request.not_after !== "string") throw new Error("not_after is required");
  if (typeof request.op !== "string" || !LANE_REQUEST_OPS.has(request.op)) {
    throw new Error(`unknown op ${String(request.op)}`);
  }
  if (!request.params || typeof request.params !== "object" || Array.isArray(request.params)) {
    throw new Error("params must be an object");
  }
  checkParams(request.op, request.params);
  return request;
}
var isString = (value) => typeof value === "string" && value.trim().length > 0;
var isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);
var isNonNegativeInteger = (value) => Number.isInteger(value) && value >= 0;
var isPositiveInteger = (value) => Number.isInteger(value) && value > 0;
var isStringList = (value) => Array.isArray(value) && value.length > 0 && value.every(isString);
var isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
var FENCED = [
  ["lane_key", true, isString, "a non-empty string"],
  ["attempt_id", true, isString, "a non-empty string"],
  ["fence", true, isNonNegativeInteger, "a non-negative integer"]
];
var PARAM_SCHEMA = {
  acquire: [
    ["lane_key", true, isString, "a non-empty string"],
    ["attempt_id", true, isString, "a non-empty string"],
    ["branch", true, isString, "a non-empty string"],
    ["executor", true, isString, "a string"],
    ["lane_type", true, isString, "a string"],
    ["host", true, (v) => isObject(v) && isString(v.kind) && isString(v.id), "an object with kind and id"],
    ["file_scope_lock", true, isStringList, "a non-empty list of strings"],
    ["ttl_ms", true, isFiniteNumber, "a number"],
    ["work_order", false, (v) => isObject(v) && isString(v.ref) && isString(v.blob_sha), "an object with ref and blob_sha"]
  ],
  heartbeat: [
    ...FENCED,
    ["ttl_ms", true, isFiniteNumber, "a number"],
    ["status", false, (v) => v === "running" || v === "blocked", "running or blocked"]
  ],
  "record-pr": [...FENCED, ["pr", true, isPositiveInteger, "a positive integer"], ["head_sha", true, isString, "a non-empty string"]],
  release: FENCED,
  reclaim: [
    ["lane_key", true, isString, "a non-empty string"],
    ["reason", true, isString, "a non-empty string"]
  ],
  "merge-lock-acquire": [...FENCED, ["ttl_ms", true, isFiniteNumber, "a number"]],
  "merge-lock-release": FENCED,
  "begin-drain": [],
  "abort-drain": [],
  "freeze-export": [],
  "ack-import": [["export_digest", true, isString, "a non-empty string"]],
  "handover-local": [
    ["local_authority", true, isString, "a non-empty string"],
    ["export_digest", true, isString, "a non-empty string"]
  ],
  "enter-delegated": [
    ["partition", true, isStringList, "a non-empty list of strings"],
    ["max_lanes", true, isPositiveInteger, "a positive integer"],
    ["merge_lock_delegated", true, (v) => typeof v === "boolean", "true or false"],
    ["local_authority", true, isString, "a non-empty string"]
  ],
  "exit-delegated": [["delegation_id", true, isString, "a non-empty string"]],
  "resume-shared": [
    ["local_registry_digest", true, isString, "a non-empty string"],
    ["local_held_lanes", true, (v) => v === 0, "0"],
    ["local_authority", true, isString, "a non-empty string"]
  ]
};
function checkParams(op, params) {
  const schema = PARAM_SCHEMA[op];
  const known = new Set(schema.map(([name]) => name));
  for (const key of Object.keys(params)) {
    if (!known.has(key)) throw new Error(`${op} does not take params.${key}`);
  }
  for (const [name, required, check, expected] of schema) {
    if (!(name in params) || params[name] === void 0) {
      if (required) throw new Error(`${op} needs params.${name}`);
      continue;
    }
    if (!check(params[name])) throw new Error(`params.${name} must be ${expected}`);
  }
}
async function runWriterRequest(input) {
  try {
    return await transactLaneState(
      new TrustedTimeStore(input.store, input.clock),
      applyLaneRequest(input.request, {
        actor: input.actor,
        policy: input.policy,
        merge_serialized_max: input.merge_serialized_max,
        authority_actors: input.authority_actors
      }),
      `${input.request.op} ${input.request.request_id} by ${input.actor}`,
      { now: () => input.clock.now(), maxAttempts: input.maxAttempts, sleep: input.sleep }
    );
  } catch (error) {
    if (error instanceof UntrustedTimeError) {
      return { ok: false, code: "lane_state_untrusted_time", message: error.message };
    }
    throw error;
  }
}

// packages/core/src/lane-state-client.ts
var REQUEST_SETTLE_GRACE_MS = MAX_CLOCK_SKEW_MS + 6e4;
var REQUEST_ABSENCE_CONCLUSIVE_UNTIL_MS = REQUEST_RETENTION_MS - REQUEST_MAX_WINDOW_MS - 2 * MAX_CLOCK_SKEW_MS;
var REQUEST_GIVE_UP_AFTER_MS = 10 * 6e4;
var DispatchRejectedError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "DispatchRejectedError";
  }
};
var ServerClock = class {
  constructor(local = () => /* @__PURE__ */ new Date()) {
    this.local = local;
  }
  local;
  offsetMs = null;
  observe(dateHeader) {
    if (!dateHeader) return;
    const server = Date.parse(dateHeader);
    if (!Number.isNaN(server)) this.offsetMs = server - this.local().getTime();
  }
  now() {
    return this.offsetMs === null ? null : new Date(this.local().getTime() + this.offsetMs);
  }
  /** Wraps a request so every response updates the clock. */
  observing(request) {
    return async (method, path18, body) => {
      const response = await request(method, path18, body);
      this.observe(response.date);
      return response;
    };
  }
};
async function submitLaneRequest(options) {
  const now = options.now ?? (() => /* @__PURE__ */ new Date());
  const serverNow = options.serverNow ?? (() => null);
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const pollMs = options.pollMs ?? 1e4;
  const { request } = options;
  const deadline = Date.parse(request.not_after);
  if (Number.isNaN(deadline)) return { status: "dispatch_failed", message: "not_after must be an ISO time" };
  let dispatchError = null;
  try {
    await options.dispatch(request);
  } catch (error) {
    if (error instanceof DispatchRejectedError) return { status: "dispatch_failed", message: error.message };
    dispatchError = error instanceof Error ? error.message : String(error);
  }
  for (; ; ) {
    const server = serverNow();
    const settled = server !== null && server.getTime() > deadline + REQUEST_SETTLE_GRACE_MS;
    const retained = server !== null && server.getTime() < deadline + REQUEST_ABSENCE_CONCLUSIVE_UNTIL_MS;
    const givenUp = now().getTime() > deadline + REQUEST_SETTLE_GRACE_MS + REQUEST_GIVE_UP_AFTER_MS;
    let readError = null;
    try {
      const { doc } = await options.store.read();
      const record = doc.requests.find((entry) => entry.request_id === request.request_id);
      if (record) {
        const matches = record.op === request.op && record.digest === requestDigest(request, record.actor) && (options.actor === void 0 || record.actor === options.actor.trim());
        if (matches) return { status: "applied", record };
        return {
          status: "request_id_collision",
          record,
          message: `${request.request_id} was already used for ${record.op} by ${record.actor} with other parameters or actor; the writer refused this request. Retry with a new request_id`
        };
      }
    } catch (error) {
      readError = error instanceof Error ? error.message : String(error);
    }
    if (settled && retained && readError === null) {
      const note = dispatchError ? ` (dispatch reported: ${dispatchError})` : "";
      return {
        status: "not_applied",
        message: `${request.request_id} was not applied by its deadline ${request.not_after}${note}; retry with a new request_id`
      };
    }
    if (settled || givenUp) {
      const why = readError ?? (server === null ? "GitHub's time is unknown" : "the request log may have evicted its record");
      return {
        status: "unknown",
        message: `Could not confirm ${request.request_id} after its deadline (${why}); it may have applied. Check lane state before retrying`
      };
    }
    await sleep(pollMs);
  }
}
function githubWriterDispatch(options) {
  const workflow = LANE_STATE_WRITER_WORKFLOW.split("/").at(-1);
  return async (laneRequest) => {
    const response = await options.request(
      "POST",
      `/repos/${options.repository}/actions/workflows/${workflow}/dispatches`,
      { ref: options.ref ?? "main", inputs: { request: JSON.stringify(laneRequest) } }
    );
    if (response.status !== 204) {
      let detail = "";
      try {
        const body = await response.json();
        if (body.message) detail = `: ${body.message}`;
      } catch {
      }
      const message = `dispatching the lane-state writer failed with HTTP ${response.status}${detail}`;
      if (response.status >= 400 && response.status < 500) throw new DispatchRejectedError(message);
      throw new Error(message);
    }
  };
}

// packages/core/src/lane-state-handover.ts
import { createHash as createHash3, randomUUID } from "node:crypto";
import fs14 from "node:fs";
import path16 from "node:path";
var SHARED_IMPORT_RECORD = ".shared-authority-import";
var LOCAL_REGISTRY_ID = ".registry-id";
function localRegistryId(registryDir = LEASE_REGISTRY_DIR) {
  const file = path16.join(registryDir, LOCAL_REGISTRY_ID);
  const read = () => {
    const value = fs14.readFileSync(file, "utf8").trim();
    if (!/^[0-9a-f-]{36}$/.test(value)) throw new Error(`${file} does not hold a registry id`);
    return value;
  };
  if (fs14.existsSync(file)) return read();
  fs14.mkdirSync(registryDir, { recursive: true });
  try {
    fs14.writeFileSync(file, `${randomUUID()}
`, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  return read();
}
function registryAuthorityName(label, registryDir = LEASE_REGISTRY_DIR) {
  return `${label.trim()}/${localRegistryId(registryDir)}`;
}
var HELD_LEASE_STATUSES = /* @__PURE__ */ new Set(["active", "stale_reclaim_required"]);
function readSharedImportRecord(registryDir = LEASE_REGISTRY_DIR) {
  const file = path16.join(registryDir, SHARED_IMPORT_RECORD);
  if (!fs14.existsSync(file)) return null;
  return JSON.parse(fs14.readFileSync(file, "utf8"));
}
async function importFrozenExport(options) {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  const now = options.now ?? (() => /* @__PURE__ */ new Date());
  const localAuthority = options.local_authority.trim();
  if (!localAuthority) {
    return { ok: false, code: "lane_state_invalid_input", message: "local_authority must name the registry taking authority" };
  }
  let snapshot;
  try {
    snapshot = await options.store.read();
  } catch (error) {
    return {
      ok: false,
      code: "lane_state_unreachable",
      message: `Cannot read shared lane state: ${error instanceof Error ? error.message : String(error)}`
    };
  }
  const { doc } = snapshot;
  const authority = doc.authority;
  if (authority.mode !== "frozen" || !authority.export) {
    return { ok: false, code: "import_not_frozen", message: `Shared lane state is ${authority.mode}, not frozen; nothing to import` };
  }
  const recomputed = frozenExportDigest(doc);
  if (recomputed !== authority.export.digest) {
    return {
      ok: false,
      code: "import_digest_mismatch",
      message: `The frozen export does not match its recorded digest (recorded ${authority.export.digest}, recomputed ${recomputed})`
    };
  }
  const held = doc.lanes.filter((lane) => LOCKING_STATUSES.has(lane.status));
  if (held.length > 0 || doc.merge_locks.length > 0) {
    return {
      ok: false,
      code: "import_has_held_scope",
      message: `The export still holds ${held.map((lane) => lane.lane_key).join(", ") || "a merge lock"}; a local registry cannot take it over`
    };
  }
  return withRegistryLock(registryDir, () => {
    const localHeld = readAllLeases(registryDir).filter((lease) => HELD_LEASE_STATUSES.has(lease.status));
    if (localHeld.length > 0) {
      return {
        ok: false,
        code: "import_local_registry_busy",
        message: `The local registry already holds ${localHeld.map((lease) => lease.issue_id).join(", ")}; release them before taking authority`
      };
    }
    const fence = readLocalAdmissionFence(registryDir);
    if (fence && fence.kind !== "import") {
      if (fence.applied_generation === void 0 || !(doc.generation > fence.applied_generation)) {
        return {
          ok: false,
          code: "lease_admission_closed",
          message: `Local admission is closed by ${fence.request_id || "an unreadable fence"} (${fence.reason}), not yet known to precede this export; run lanes resume to reconcile it first`
        };
      }
    }
    const existing = readSharedImportRecord(registryDir);
    if (existing && existing.repository !== doc.repository) {
      return {
        ok: false,
        code: "import_repository_mismatch",
        message: `This registry holds an import for ${existing.repository}, not ${doc.repository}; use that repository's registry`
      };
    }
    if (existing && existing.repository === doc.repository && existing.export_digest !== authority.export.digest && existing.export_generation >= authority.export.generation) {
      return {
        ok: false,
        code: "import_stale_export",
        message: `This export (generation ${authority.export.generation}) is not newer than the import already recorded (generation ${existing.export_generation}); re-read the shared state`
      };
    }
    if (existing && existing.export_digest === authority.export.digest && existing.repository === doc.repository) {
      if (existing.local_authority !== localAuthority) {
        return {
          ok: false,
          code: "import_authority_mismatch",
          message: `This registry recorded the export for ${existing.local_authority}, not ${localAuthority}`
        };
      }
      writeFence(registryDir, importFence(existing.export_digest, now()));
      return { ok: true, record: existing, already_imported: true };
    }
    const record = {
      schema_version: 1,
      repository: doc.repository,
      state_version: snapshot.version ?? "",
      export_generation: authority.export.generation,
      export_digest: authority.export.digest,
      local_authority: localAuthority,
      imported_at: now().toISOString(),
      retired_attempts: doc.retired_attempts.length
    };
    fs14.mkdirSync(registryDir, { recursive: true });
    const file = path16.join(registryDir, SHARED_IMPORT_RECORD);
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs14.writeFileSync(temp, `${JSON.stringify(record, null, 2)}
`, "utf8");
    fs14.renameSync(temp, file);
    writeFence(registryDir, importFence(record.export_digest, now()));
    return { ok: true, record, already_imported: false };
  });
}
var IMPORT_FENCE_PREFIX = "import:";
function importFence(exportDigest2, at) {
  return {
    schema_version: 1,
    reason: "import recorded; local admission opens once handover-local has applied",
    request_id: `${IMPORT_FENCE_PREFIX}${exportDigest2}`,
    kind: "import",
    not_after: "",
    closed_at: at.toISOString()
  };
}
function writeFence(registryDir, fence) {
  fs14.mkdirSync(registryDir, { recursive: true });
  const file = path16.join(registryDir, LOCAL_ADMISSION_FENCE);
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs14.writeFileSync(temp, `${JSON.stringify(fence, null, 2)}
`, "utf8");
  fs14.renameSync(temp, file);
}
function mergeLockPathFor(registryDir, mergeLockPath) {
  return mergeLockPath ?? (registryDir ? path16.join(path16.dirname(registryDir), "merge-lock.json") : MERGE_LOCK_PATH);
}
async function completeLocalHandover(options) {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  let doc;
  try {
    doc = (await options.store.read()).doc;
  } catch (error) {
    return { ok: false, code: "lane_state_unreachable", message: `Cannot read shared lane state: ${error instanceof Error ? error.message : String(error)}` };
  }
  const record = readSharedImportRecord(registryDir);
  const handedOver = record !== null && record.repository === doc.repository && (doc.authority.mode === "local" || doc.authority.mode === "delegated") && doc.authority.import_ack === record.export_digest && // Two registries can import one export; only the one shared state designated may open admission.
  typeof record.local_authority === "string" && doc.authority.local_authority === record.local_authority;
  if (!handedOver) {
    return {
      ok: false,
      code: "handover_not_applied",
      message: `Shared lane state is ${doc.authority.mode} (local authority ${doc.authority.local_authority ?? "none"})${record ? `, this registry imported for ${record.local_authority ?? "an unnamed authority"}` : " and this registry recorded no import"}; local admission stays closed`
    };
  }
  return withRegistryLock(registryDir, () => {
    const current = readSharedImportRecord(registryDir);
    if (!current || current.export_digest !== record.export_digest || current.repository !== record.repository || current.local_authority !== record.local_authority) {
      return { ok: false, code: "handover_not_applied", message: "A newer import replaced the one this hand-over acknowledged; local admission stays closed" };
    }
    const fence = readLocalAdmissionFence(registryDir);
    if (fence && (fence.kind !== "import" || fence.request_id !== `${IMPORT_FENCE_PREFIX}${record.export_digest}`)) {
      return { ok: false, code: "lease_admission_closed", message: `Local admission is closed for another reason: ${fence.reason}` };
    }
    fs14.rmSync(path16.join(registryDir, LOCAL_ADMISSION_FENCE), { force: true });
    rebindMergeLockToAuthority(mergeLockPathFor(options.registryDir, options.mergeLockPath), registryDir);
    return { ok: true, code: "local_admission_open", mode: doc.authority.mode };
  });
}
function checkDesignatedRegistry(doc, registryDir = LEASE_REGISTRY_DIR) {
  let record;
  try {
    record = readSharedImportRecord(registryDir);
  } catch {
    record = null;
  }
  const authority = doc.authority;
  const sameImport = record?.origin === "initial" ? authority.import_ack === null : authority.import_ack === record?.export_digest;
  if (record && record.repository === doc.repository && (authority.mode === "local" || authority.mode === "delegated") && sameImport && typeof record.local_authority === "string" && authority.local_authority === record.local_authority) {
    return { ok: true, record };
  }
  return {
    ok: false,
    code: "registry_not_authority",
    message: `Shared lane state is ${authority.mode} (local authority ${authority.local_authority ?? "none"}, import ${authority.import_ack ?? "none"}); ${record ? `this registry imported ${record.export_digest} for ${record.local_authority ?? "an unnamed authority"}` : "this registry recorded no import"}, so it is not the designated local authority`
  };
}
async function adoptInitialLocalAuthority(options) {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  const now = options.now ?? (() => /* @__PURE__ */ new Date());
  const localAuthority = options.local_authority.trim();
  const ownSuffix = `/${localRegistryId(registryDir)}`;
  if (!localAuthority.endsWith(ownSuffix) || localAuthority.length === ownSuffix.length) {
    return {
      ok: false,
      code: "adopt_not_this_registry",
      message: `${localAuthority || "An empty name"} does not name this registry; its authority name is <label>${ownSuffix} (see lanes identity)`
    };
  }
  let snapshot;
  try {
    snapshot = await options.store.read();
  } catch (error) {
    return { ok: false, code: "lane_state_unreachable", message: `Cannot read shared lane state: ${error instanceof Error ? error.message : String(error)}` };
  }
  const { doc } = snapshot;
  const authority = doc.authority;
  if (authority.mode !== "local" || authority.import_ack !== null || authority.local_authority !== localAuthority) {
    return {
      ok: false,
      code: "adopt_not_initial_local",
      message: `Shared lane state is ${authority.mode} (local authority ${authority.local_authority ?? "none"}, import ${authority.import_ack ?? "none"}); only an initial local authority named ${localAuthority} can be adopted`
    };
  }
  return withRegistryLock(registryDir, () => {
    const existing = readSharedImportRecord(registryDir);
    if (existing) {
      if (existing.origin === "initial" && existing.local_authority === localAuthority && existing.repository === doc.repository) {
        return { ok: true, record: existing, already_adopted: true };
      }
      return { ok: false, code: "adopt_registry_has_import", message: `This registry already recorded ${existing.origin ?? "an import"} for ${existing.local_authority}` };
    }
    const record = {
      schema_version: 1,
      repository: doc.repository,
      state_version: snapshot.version ?? "",
      export_generation: doc.generation,
      export_digest: "",
      local_authority: localAuthority,
      origin: "initial",
      imported_at: now().toISOString(),
      retired_attempts: doc.retired_attempts.length
    };
    fs14.mkdirSync(registryDir, { recursive: true });
    const file = path16.join(registryDir, SHARED_IMPORT_RECORD);
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs14.writeFileSync(temp, `${JSON.stringify(record, null, 2)}
`, "utf8");
    fs14.renameSync(temp, file);
    return { ok: true, record, already_adopted: false };
  });
}
function declareUnlocked(registryDir) {
  const leases = readAllLeases(registryDir);
  const held = leases.filter((lease) => HELD_LEASE_STATUSES.has(lease.status)).map((lease) => lease.issue_id);
  const digest = createHash3("sha256").update(canonicalJson(leases.map((lease) => ({ issue_id: lease.issue_id, status: lease.status, branch: lease.branch, file_scope_lock: lease.file_scope_lock })))).digest("hex");
  return { local_registry_digest: `sha256:${digest}`, local_held_lanes: held.length, held };
}
function closeLocalAdmissionForResume(options) {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  return withRegistryLock(registryDir, () => {
    const existing = readLocalAdmissionFence(registryDir);
    if (existing) {
      return { ok: false, code: "lease_admission_closed", message: `Local admission is already closed: ${existing.reason}`, fence: existing };
    }
    const imported = readSharedImportRecord(registryDir);
    if (!imported) {
      return { ok: false, code: "registry_not_authority", message: "This registry has no recorded import, so it holds no authority to hand back" };
    }
    if (options.expected_export_digest !== void 0 && imported.export_digest !== options.expected_export_digest) {
      return {
        ok: false,
        code: "resume_import_changed",
        message: `This registry's import changed to export ${imported.export_digest} after it was checked; run lanes resume again`
      };
    }
    const declaration = declareUnlocked(registryDir);
    if (declaration.local_held_lanes > 0) {
      return {
        ok: false,
        code: "local_registry_not_empty",
        message: `The local registry still holds ${declaration.held.join(", ")}; release them before resuming shared authority`,
        declaration
      };
    }
    const mergeLockPath = mergeLockPathFor(options.registryDir, options.mergeLockPath);
    return withRegistryLock(mergeLockGuardDir(mergeLockPath), () => {
      bindMergeLockRegistry(mergeLockPath, registryDir);
      const merge = readMergeLock(mergeLockPath);
      if (merge.code !== "merge_lock_missing" && !(merge.ok && merge.lock.status === "released")) {
        return {
          ok: false,
          code: "local_merge_lock_held",
          message: `The local merge lock is not free (${merge.ok ? `${merge.lock.status} by ${merge.lock.issue_id}` : merge.code}); release it before resuming shared authority`,
          declaration
        };
      }
      const fence = {
        schema_version: 1,
        reason: "resume-shared hands this registry's authority to shared lane state",
        request_id: options.request_id,
        not_after: options.not_after,
        closed_at: (options.now ?? /* @__PURE__ */ new Date()).toISOString(),
        kind: "resume",
        token: randomUUID()
      };
      writeFence(registryDir, fence);
      return { ok: true, fence, declaration, imported };
    });
  });
}
function sameFence(current, held) {
  return current !== null && current.request_id !== "" && typeof current.token === "string" && current.token !== "" && current.request_id === held.request_id && current.token === held.token;
}
function recordFenceApplied(options) {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  return withRegistryLock(registryDir, () => {
    const current = readLocalAdmissionFence(registryDir);
    if (!sameFence(current, options.fence)) return false;
    if (current.applied_generation !== void 0 && current.applied_generation >= options.generation) return true;
    writeFence(registryDir, { ...current, applied_generation: options.generation });
    return true;
  });
}
function reopenLocalAdmission(options) {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  return withRegistryLock(registryDir, () => {
    if (!sameFence(readLocalAdmissionFence(registryDir), options.fence)) return false;
    fs14.rmSync(path16.join(registryDir, LOCAL_ADMISSION_FENCE), { force: true });
    return true;
  });
}
async function readAfterSettlement(store, serverNow, notAfter) {
  const first = await store.read();
  const observed = serverNow();
  const deadline = Date.parse(notAfter);
  const settled = observed !== null && !Number.isNaN(deadline) && observed.getTime() > deadline + REQUEST_SETTLE_GRACE_MS;
  if (!settled) return { doc: first.doc, settled: false };
  const second = await store.read();
  return { doc: second.doc, settled: true };
}
var DELEGATION_RECORD_PREFIX = ".delegation-";
var DELEGATION_LEASE_TTL_MS = 7 * 24 * 60 * 60 * 1e3;
function delegationLeaseId(delegationId) {
  return `${DELEGATION_LEASE_PREFIX}${delegationId}`.toUpperCase();
}
function delegationRecordPath(registryDir, delegationId) {
  return path16.join(registryDir, `${DELEGATION_RECORD_PREFIX}${delegationId}`);
}
function beginLocalDelegation(options) {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  const now = options.now ?? /* @__PURE__ */ new Date();
  const partition = options.partition.map(normalizeLockPattern2);
  if (partition.length === 0 || partition.some((entry) => entry === "" || entry.split("/").includes(".."))) {
    return { ok: false, code: "lane_state_invalid_input", message: "partition must list repository-relative paths" };
  }
  if (!/^[A-Za-z0-9-]+$/.test(options.delegation_id)) {
    return { ok: false, code: "lane_state_invalid_input", message: "delegation_id may contain only letters, digits and dashes" };
  }
  return withRegistryLock(registryDir, () => {
    const fence = readLocalAdmissionFence(registryDir);
    if (fence) {
      return { ok: false, code: "lease_admission_closed", message: `This registry admits nothing, so it cannot lend a partition: ${fence.reason}` };
    }
    const issueId = delegationLeaseId(options.delegation_id);
    const leasePath = leasePathForIssue(issueId, registryDir);
    const recordPath = delegationRecordPath(registryDir, options.delegation_id);
    if (fs14.existsSync(leasePath) || fs14.existsSync(recordPath)) {
      const existingLease = fs14.existsSync(leasePath) ? JSON.parse(fs14.readFileSync(leasePath, "utf8")) : null;
      const existing = fs14.existsSync(recordPath) ? JSON.parse(fs14.readFileSync(recordPath, "utf8")) : null;
      const same = existing !== null && existingLease !== null && HELD_LEASE_STATUSES.has(existingLease.status) && existing.repository === options.repository && canonicalJson(existing.partition) === canonicalJson(partition) && canonicalJson(existingLease.file_scope_lock) === canonicalJson(partition);
      if (same) return { ok: true, delegation: existing, lease_issue_id: issueId, reused: true };
      return {
        ok: false,
        code: "delegation_id_in_use",
        message: `Delegation ${options.delegation_id} already exists in this registry with ${existing ? `partition ${existing.partition.join(", ")}` : "no record"} (lease ${existingLease?.status ?? "missing"}); use a new id`
      };
    }
    const overlapping = readAllLeases(registryDir).filter(
      (lease2) => HELD_LEASE_STATUSES.has(lease2.status) && overlappingScope2(partition, lease2.file_scope_lock).length > 0
    );
    if (overlapping.length > 0) {
      return {
        ok: false,
        code: "delegation_partition_held",
        message: `Local leases still hold scope in the partition: ${overlapping.map((lease2) => lease2.issue_id).join(", ")}`
      };
    }
    const lease = {
      schema_version: 1,
      issue_id: issueId,
      branch: "agent-os/lane-state",
      executor: options.executor,
      cwd: (options.cwd ?? process.cwd()).replaceAll("\\", "/"),
      file_scope_lock: partition,
      heartbeat_at: now.toISOString(),
      expires_at: new Date(now.getTime() + DELEGATION_LEASE_TTL_MS).toISOString(),
      owner: defaultLeaseOwner(),
      status: "active"
    };
    const delegation = {
      delegation_id: options.delegation_id,
      repository: options.repository,
      partition,
      not_after: options.not_after,
      started_at: now.toISOString()
    };
    fs14.mkdirSync(registryDir, { recursive: true });
    fs14.writeFileSync(recordPath, `${JSON.stringify(delegation, null, 2)}
`, "utf8");
    writeLeaseAtomic(leasePath, lease);
    return { ok: true, delegation, lease_issue_id: issueId, reused: false };
  });
}
function activeLocalDelegations(registryDir = LEASE_REGISTRY_DIR) {
  if (!fs14.existsSync(registryDir)) return [];
  const held = new Set(
    readAllLeases(registryDir).filter((lease) => HELD_LEASE_STATUSES.has(lease.status) && lease.issue_id.startsWith(DELEGATION_LEASE_PREFIX)).map((lease) => lease.issue_id)
  );
  return fs14.readdirSync(registryDir).filter((entry) => entry.startsWith(DELEGATION_RECORD_PREFIX)).map((entry) => JSON.parse(fs14.readFileSync(path16.join(registryDir, entry), "utf8"))).filter((delegation) => held.has(delegationLeaseId(delegation.delegation_id))).sort((a, b) => a.started_at.localeCompare(b.started_at));
}
function endLocalDelegation(options) {
  const registryDir = options.registryDir ?? LEASE_REGISTRY_DIR;
  const now = options.now ?? /* @__PURE__ */ new Date();
  return withRegistryLock(registryDir, () => {
    const leasePath = leasePathForIssue(delegationLeaseId(options.delegation_id), registryDir);
    if (!fs14.existsSync(leasePath)) return false;
    const lease = JSON.parse(fs14.readFileSync(leasePath, "utf8"));
    if (!HELD_LEASE_STATUSES.has(lease.status)) return false;
    writeLeaseAtomic(leasePath, {
      ...lease,
      status: "released",
      reclaim_history: [
        ...lease.reclaim_history ?? [],
        {
          reclaimed_at: now.toISOString(),
          reclaimed_by: "agent-os lanes",
          reason: `released: ${options.reason}`,
          previous_owner: lease.owner,
          previous_status: lease.status,
          last_heartbeat_at: lease.heartbeat_at,
          locked_files: lease.file_scope_lock,
          branch: lease.branch,
          branch_status: "delegation_ended",
          pr_status: "not_applicable"
        }
      ]
    });
    return true;
  });
}
function reconcileDelegation(doc, delegation, settledBeforeRead) {
  if (typeof delegation.repository !== "string" || delegation.repository !== doc.repository) return "unknown";
  if (doc.authority.mode === "delegated" && doc.authority.delegation?.delegation_id === delegation.delegation_id) {
    return "delegated";
  }
  return settledBeforeRead ? "ended" : "unknown";
}

// packages/core/src/lane-state-writer-run.ts
import fs15 from "node:fs";
import path17 from "node:path";
var DEFAULT_POLICY_PATH = ".agent-os/concurrency-config.json";
function readWriterConfig(cwd) {
  let raw;
  try {
    raw = JSON.parse(fs15.readFileSync(path17.join(cwd, ".agent-os", "config.json"), "utf8"));
  } catch (error) {
    return { ok: false, code: "writer_config_invalid", message: `.agent-os/config.json: ${error instanceof Error ? error.message : String(error)}` };
  }
  const laneState = raw?.lane_state;
  const actors = laneState?.authority_actors;
  const authority_actors = Array.isArray(actors) ? actors.filter((value) => typeof value === "string" && value.length > 0) : [];
  const policyPath = laneState?.policy_path ?? DEFAULT_POLICY_PATH;
  if (typeof policyPath !== "string" || policyPath.length === 0 || path17.isAbsolute(policyPath) || path17.win32.isAbsolute(policyPath) || policyPath.split(/[\\/]/).includes("..")) {
    return { ok: false, code: "writer_config_invalid", message: "lane_state.policy_path must be a relative path inside the repository" };
  }
  const initial = laneState?.initial_authority ?? { mode: "shared" };
  let initial_authority;
  const candidate = initial;
  if (candidate?.mode === "shared" && Object.keys(candidate).length === 1) {
    initial_authority = { mode: "shared" };
  } else if (candidate?.mode === "local" && typeof candidate.local_authority === "string" && candidate.local_authority.trim().length > 0 && Object.keys(candidate).length === 2) {
    initial_authority = { mode: "local", local_authority: candidate.local_authority.trim() };
  } else {
    return {
      ok: false,
      code: "writer_config_invalid",
      message: 'lane_state.initial_authority must be {"mode":"shared"} or {"mode":"local","local_authority":"<name>"}'
    };
  }
  return { ok: true, config: { authority_actors, policy_path: policyPath, initial_authority } };
}
function withInitialAuthority(store, initial) {
  if (initial.mode === "shared") return store;
  return {
    async read() {
      const snapshot = await store.read();
      if (snapshot.version !== null) return snapshot;
      const doc = structuredClone(snapshot.doc);
      doc.authority.mode = "local";
      doc.authority.local_authority = initial.local_authority;
      return { ...snapshot, doc };
    },
    compareAndSwap: (expectedVersion, next, message) => store.compareAndSwap(expectedVersion, next, message)
  };
}
async function runLaneStateWriter(env, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const auth = authorizeWriterRun(env);
  if (!auth.ok) return { ok: false, result: auth };
  const { repository, actor } = auth.context;
  const token = env.GITHUB_TOKEN;
  if (!token) return { ok: false, result: { ok: false, code: "writer_not_authorized", message: "GITHUB_TOKEN is required" } };
  let request;
  try {
    request = parseWriterRequest(env.LANE_REQUEST ?? "");
  } catch (error) {
    return { ok: false, result: { ok: false, code: "lane_state_invalid_input", message: error instanceof Error ? error.message : String(error) } };
  }
  const writerConfig = readWriterConfig(cwd);
  if (!writerConfig.ok) return { ok: false, result: writerConfig };
  let policyDocument;
  try {
    const root = fs15.realpathSync(cwd);
    const resolved = fs15.realpathSync(path17.join(root, writerConfig.config.policy_path));
    const relative = path17.relative(root, resolved);
    if (relative === "" || relative.startsWith("..") || path17.isAbsolute(relative)) {
      throw new Error("resolves outside the repository checkout");
    }
    policyDocument = JSON.parse(fs15.readFileSync(resolved, "utf8"));
  } catch (error) {
    return {
      ok: false,
      result: { ok: false, code: "writer_config_invalid", message: `${writerConfig.config.policy_path}: ${error instanceof Error ? error.message : String(error)}` }
    };
  }
  if (!isPolicyShape(policyDocument)) {
    return {
      ok: false,
      result: { ok: false, code: "writer_config_invalid", message: `${writerConfig.config.policy_path}: total, executors and merge_serialized_max are required` }
    };
  }
  const policy = getEffectiveConfig(policyDocument);
  const clock = new TrustedClock();
  const store = withInitialAuthority(
    new GitHubLaneStateStore({
      repository,
      branch: env.LANE_STATE_BRANCH || void 0,
      request: observingRequest(fetchGitHubRequest({ token, apiUrl: env.GITHUB_API_URL }), clock)
    }),
    writerConfig.config.initial_authority
  );
  const result = await runWriterRequest({
    store,
    clock,
    request,
    actor,
    policy,
    merge_serialized_max: policy.merge_serialized_max,
    authority_actors: writerConfig.config.authority_actors
  });
  return { ok: result.ok && result.value.ok, result: { actor, request_id: request.request_id, op: request.op, result } };
}
function isPolicyShape(value) {
  const doc = value;
  return typeof doc === "object" && doc !== null && Number.isInteger(doc.total) && Number.isInteger(doc.merge_serialized_max) && typeof doc.executors === "object" && doc.executors !== null && Object.values(doc.executors).every((n) => Number.isInteger(n));
}
function reportWriterRun(output, env, write) {
  const text = JSON.stringify(output.result, null, 2);
  write(`${text}
`);
  if (env.GITHUB_STEP_SUMMARY) {
    fs15.appendFileSync(env.GITHUB_STEP_SUMMARY, `### Lane state writer

\`\`\`json
${text}
\`\`\`
`);
  }
  return output.ok ? 0 : 1;
}

// packages/core/src/mailbox.ts
var DEFAULT_MAX_AGE_MS = 72 * 36e5;
var DEFAULT_LEASE_MS = 90 * 6e4;
var DEFAULT_SKEW_MS = 5 * 6e4;

// packages/cli/src/lanes.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import os4 from "node:os";
var HOST_KINDS = /* @__PURE__ */ new Set(["github-actions", "workstation", "cloud-session", "other"]);
var LANES_HELP = `agent-os lanes <status|submit|import|identity|adopt|resume|delegate|undelegate|acquire|heartbeat|release|reclaim> --repo owner/name [options]

Shared lane state on the repository's agent-os/lane-state branch (issue #38).
Needs GITHUB_TOKEN or GH_TOKEN with contents access; every command fails closed without it.

  status    [--all]
  submit    --op <op> --params '<json>' [--request-id <id>] [--window-minutes <n<=15>] [--ref main] [--actor <login>]
            Sends one request to the lane-state writer workflow and waits for its answer.
            --actor: the identity the writer will record (yours); a record by anyone else counts as a collision.
  import    [--registry-dir <dir>] [--local-authority <label>] [--no-ack] [--merge-lock-path <file>]
            Rollback, shared to local: verifies the frozen export (recomputes its digest, nothing held),
            records it in the local lease registry with local admission closed, acknowledges it (ack-import),
            hands over (handover-local), and opens local admission only once the hand-over applied.
            Re-run it after an unknown outcome.
  identity  [--registry-dir <dir>] [--local-authority <label>]
            Prints this registry's authority name, <label>/<registry id> (label defaults to the host name),
            the value lane_state.initial_authority.local_authority must hold for this registry.
  adopt     [--registry-dir <dir>] [--local-authority <label>]
            For a state branch that starts local (lane_state.initial_authority): records in this registry
            that it is that authority, so resume and delegate accept it. Refused unless shared state is
            local under this registry's own authority name and no import was ever acknowledged.
  delegate  --partition <path> [--partition <path> ...] --max-lanes <n> --executor <claude|codex-cli|codex-cloud>
            [--registry-dir <dir>]
            On the local authority: takes a delegation lease over the partition in the local registry
            (refused while a local lease holds scope there), then sends enter-delegated. The merge lock
            stays local: --merge-lock-delegated is refused, because nothing fences the local merge mutex.
  undelegate [--registry-dir <dir>]
            Sends exit-delegated, and releases the local delegation lease only after it applies.
            Also reconciles a delegation whose outcome was unknown.
  resume    [--registry-dir <dir>] [--merge-lock-path <file>]
            Local to shared: closes local admission, declares the local registry's digest and submits
            resume-shared; refused locally while the registry still holds a lease.
            This is the shared path; the direct commands below write the branch themselves.
  acquire   --lane <ID> --branch <b> --executor <claude|codex-cli|codex-cloud> --lane-type <type>
            --files <path> [--files <path> ...] [--attempt <id>] [--ttl-minutes <n>] [--host-kind <kind>] [--host-id <id>]
  heartbeat --lane <ID> --attempt <id> --fence <n> [--ttl-minutes <n>] [--blocked]
  release   --lane <ID> --attempt <id> --fence <n>
  reclaim   --lane <ID> --actor <name> --reason <text>
`;
async function runLanesCli(argv, io) {
  const action = argv[0] ?? "help";
  if (action === "help" || action === "--help") {
    io.stdout(LANES_HELP);
    return 0;
  }
  const { flags, bools, positionals } = parseArgs(argv.slice(1));
  if (positionals.length > 0) {
    throw new Error(
      `Unexpected arguments: ${positionals.join(" ")}. Repeat the flag for each value, for example --files a.ts --files b.ts`
    );
  }
  const flag = (name) => flags.get(name)?.at(-1);
  const required = (name) => {
    const value = flag(name);
    if (!value) throw new Error(`--${name} is required`);
    return value;
  };
  const now = io.now ?? (() => /* @__PURE__ */ new Date());
  const serverClock = new ServerClock(now);
  const serverNow = io.serverNow ?? (() => serverClock.now());
  const store = io.store ?? withConfiguredInitialAuthority(githubStore(required("repo"), flag("branch-state"), io.env ?? process.env, serverClock));
  const options = { now };
  const requestDeadline = async () => {
    const windowMinutes = Number(flag("window-minutes") ?? 10);
    if (!Number.isFinite(windowMinutes) || windowMinutes <= 0 || windowMinutes > 15) {
      throw new Error("--window-minutes must be between 0 and 15");
    }
    await store.read().catch(() => void 0);
    return new Date((serverNow() ?? now()).getTime() + windowMinutes * 6e4).toISOString();
  };
  const designatedRegistry = async (registryDir) => {
    try {
      return checkDesignatedRegistry((await store.read()).doc, registryDir);
    } catch (error) {
      return { ok: false, code: "lane_state_unreachable", message: `Lane state unreachable: ${error instanceof Error ? error.message : String(error)}` };
    }
  };
  const provablyNotApplied = (outcome) => outcome.status === "applied" && outcome.record?.ok === false && typeof outcome.dispatched_after_generation === "number" && outcome.record.generation > outcome.dispatched_after_generation || outcome.status === "not_applied";
  const submit = async (op, params, fixed = {}) => {
    if (flag("branch-state")) throw new Error("--branch-state cannot be used with submit, import or resume; the writer writes the default state branch");
    const notAfter = fixed.not_after ?? await requestDeadline();
    const request = parseWriterRequest(
      JSON.stringify({
        request_id: fixed.request_id ?? flag("request-id") ?? randomUUID2(),
        not_after: notAfter,
        op,
        params
      })
    );
    const dispatch = io.dispatch ?? githubWriterDispatch({
      request: serverClock.observing(githubRequest(io.env ?? process.env)),
      repository: required("repo"),
      ref: flag("ref")
    });
    let dispatchedAfterGeneration = null;
    try {
      dispatchedAfterGeneration = (await store.read()).doc.generation;
    } catch {
      dispatchedAfterGeneration = null;
    }
    const submitted = await submitLaneRequest({
      store,
      dispatch,
      request,
      now,
      serverNow,
      sleep: io.sleep,
      actor: flag("actor")
    });
    return {
      ok: submitted.status === "applied" && submitted.record.ok,
      request_id: request.request_id,
      op: request.op,
      dispatched_after_generation: dispatchedAfterGeneration,
      ...submitted
    };
  };
  const ttlMs = Number(flag("ttl-minutes") ?? 240) * 6e4;
  if (["submit", "import", "adopt", "resume", "delegate", "undelegate"].includes(action) && flag("branch-state")) {
    throw new Error("--branch-state cannot be used with submit, import or resume; the writer writes the default state branch");
  }
  let result;
  switch (action) {
    case "status": {
      let snapshot;
      try {
        snapshot = await store.read();
      } catch (error) {
        result = {
          ok: false,
          code: "lane_state_unreachable",
          status: "offline",
          message: `Lane state unreachable; treat every scope as held: ${error instanceof Error ? error.message : String(error)}`
        };
        break;
      }
      result = {
        ok: true,
        repository: snapshot.doc.repository,
        version: snapshot.version,
        generation: snapshot.doc.generation,
        lanes: describeLaneState(snapshot.doc, now(), { includeInactive: bools.has("all") }),
        merge_locks: snapshot.doc.merge_locks
      };
      break;
    }
    case "submit": {
      let params;
      try {
        params = JSON.parse(required("params"));
      } catch (error) {
        throw new Error(`--params is not JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
      result = await submit(required("op"), params);
      break;
    }
    case "adopt": {
      const adoptDir = flag("registry-dir");
      result = await adoptInitialLocalAuthority({
        store,
        registryDir: adoptDir,
        local_authority: registryAuthorityName(flag("local-authority") ?? defaultHostId(), adoptDir),
        now
      });
      break;
    }
    case "identity": {
      const identityDir = flag("registry-dir");
      result = {
        ok: true,
        registry_id: localRegistryId(identityDir),
        local_authority: registryAuthorityName(flag("local-authority") ?? defaultHostId(), identityDir)
      };
      break;
    }
    case "import": {
      const registryDir = flag("registry-dir");
      const localAuthority = registryAuthorityName(flag("local-authority") ?? defaultHostId(), registryDir);
      const imported = await importFrozenExport({ store, registryDir, local_authority: localAuthority, now });
      if (!imported.ok) {
        const completed = imported.code === "import_not_frozen" ? await completeLocalHandover({ store, registryDir, mergeLockPath: flag("merge-lock-path") }) : null;
        result = completed?.ok ? { ...completed, already_handed_over: true } : imported;
        break;
      }
      if (bools.has("no-ack")) {
        result = { ...imported, acknowledged: false, local_admission: "closed" };
        break;
      }
      const baseId = flag("request-id");
      const ack = await submit("ack-import", { export_digest: imported.record.export_digest }, { request_id: baseId ? `${baseId}-ack` : randomUUID2() });
      if (!ack.ok) {
        result = { ...ack, import: imported.record, already_imported: imported.already_imported, local_admission: "closed" };
        break;
      }
      const handover = await submit(
        "handover-local",
        { local_authority: imported.record.local_authority, export_digest: imported.record.export_digest },
        { request_id: baseId ? `${baseId}-handover` : randomUUID2() }
      );
      const opened = handover.ok ? await completeLocalHandover({ store, registryDir, mergeLockPath: flag("merge-lock-path") }) : null;
      result = {
        ...handover,
        ok: handover.ok && opened?.ok === true,
        import: imported.record,
        already_imported: imported.already_imported,
        local_admission: opened?.ok ? "open" : "closed"
      };
      break;
    }
    case "delegate": {
      const partition = flags.get("partition") ?? [];
      if (partition.length === 0) throw new Error("--partition is required (repeat it for each path)");
      const maxLanes = Number(required("max-lanes"));
      if (!Number.isInteger(maxLanes) || maxLanes < 1) throw new Error("--max-lanes must be a positive integer");
      const delegationExecutor = required("executor");
      if (!LANE_EXECUTORS.has(delegationExecutor)) throw new Error(`invalid --executor ${delegationExecutor}`);
      if (bools.has("merge-lock-delegated")) {
        throw new Error("--merge-lock-delegated is not supported: the local merge mutex is not fenced by a delegation, so merges stay with the local authority");
      }
      const delegationId = flag("request-id") ?? randomUUID2();
      const registryDir = flag("registry-dir");
      const designated = await designatedRegistry(registryDir);
      if (!designated.ok) {
        result = designated;
        break;
      }
      const begun = beginLocalDelegation({ registryDir, delegation_id: delegationId, partition, not_after: await requestDeadline(), executor: delegationExecutor, repository: designated.record.repository, now: now() });
      if (!begun.ok) {
        result = begun;
        break;
      }
      const entered = await submit(
        "enter-delegated",
        {
          partition: begun.delegation.partition,
          max_lanes: maxLanes,
          merge_lock_delegated: false,
          // The writer checks this against its own state, not this checkout's view of it.
          local_authority: designated.record.local_authority
        },
        { request_id: delegationId, not_after: begun.delegation.not_after }
      );
      if (!begun.reused && provablyNotApplied(entered)) {
        endLocalDelegation({ registryDir, delegation_id: delegationId, reason: `enter-delegated ${entered.status === "applied" ? `refused: ${entered.record.code}` : entered.status}`, now: now() });
      }
      result = { ...entered, delegation: begun.delegation, reused: begun.reused };
      break;
    }
    case "undelegate": {
      const registryDir = flag("registry-dir");
      const delegations = activeLocalDelegations(registryDir);
      if (delegations.length === 0) {
        result = { ok: true, code: "no_local_delegation", message: "This registry holds no delegation lease" };
        break;
      }
      const outcomes = [];
      let allOk = true;
      for (const delegation of delegations) {
        let read;
        try {
          read = await readAfterSettlement(store, serverNow, delegation.not_after);
        } catch (error) {
          allOk = false;
          outcomes.push({ delegation_id: delegation.delegation_id, state: "unknown", message: `Lane state unreachable: ${error instanceof Error ? error.message : String(error)}` });
          continue;
        }
        const state = reconcileDelegation(read.doc, delegation, read.settled);
        if (state === "delegated") {
          const base = flag("request-id");
          const exited = await submit("exit-delegated", { delegation_id: delegation.delegation_id }, { request_id: base ? `${base}-${delegation.delegation_id}` : randomUUID2() });
          const exitedNow = exited.status === "applied" && exited.record.ok && exited.record.generation > read.doc.generation;
          if (exited.status === "applied" && exited.record.ok && !exitedNow) {
            allOk = false;
            outcomes.push({
              delegation_id: delegation.delegation_id,
              state: "delegated",
              code: "exit_request_id_replayed",
              message: `${exited.record.request_id} already exited an earlier delegation (generation ${exited.record.generation}); run lanes undelegate again with a new --request-id`,
              exit: exited
            });
          } else if (exitedNow) {
            endLocalDelegation({ registryDir, delegation_id: delegation.delegation_id, reason: "exit-delegated applied", now: now() });
            outcomes.push({ delegation_id: delegation.delegation_id, state: "ended", exit: exited });
          } else {
            allOk = false;
            outcomes.push({ delegation_id: delegation.delegation_id, state: "delegated", exit: exited });
          }
        } else if (state === "ended") {
          endLocalDelegation({ registryDir, delegation_id: delegation.delegation_id, reason: "reconciled: shared side not delegated under this id", now: now() });
          outcomes.push({ delegation_id: delegation.delegation_id, state: "ended", reconciled: true });
        } else {
          allOk = false;
          outcomes.push({
            delegation_id: delegation.delegation_id,
            state: "unknown",
            message: delegation.repository !== read.doc.repository ? `This delegation was lent to ${delegation.repository ?? "an unrecorded repository"}, not ${read.doc.repository}; the local lease stays` : "The enter request may still apply; the local lease stays until it cannot"
          });
        }
      }
      result = { ok: allOk, delegations: outcomes };
      break;
    }
    case "resume": {
      const registryDir = flag("registry-dir");
      const pending = readLocalAdmissionFence(registryDir);
      if (pending?.kind === "import") {
        result = {
          ok: false,
          code: "registry_not_authority",
          message: "This registry recorded an import that was not handed over to it; run lanes import to finish or check it",
          fence: pending
        };
        break;
      }
      if (pending) {
        let read;
        try {
          read = await readAfterSettlement(store, serverNow, pending.not_after);
        } catch (error) {
          result = { ok: false, code: "lane_state_unreachable", message: `Lane state unreachable: ${error instanceof Error ? error.message : String(error)}`, fence: pending };
          break;
        }
        const imported = readSharedImportRecord(registryDir);
        if (!imported || imported.repository !== read.doc.repository) {
          result = {
            ok: false,
            code: "registry_repository_mismatch",
            message: `This registry's import is for ${imported?.repository ?? "no repository"}, not ${read.doc.repository}; local admission stays closed`,
            fence: pending
          };
          break;
        }
        const record = read.doc.requests.find((entry) => entry.request_id === pending.request_id);
        const resumedHere = record?.op === "resume-shared" && record.ok && record.generation > imported.export_generation;
        const movedOn = !checkDesignatedRegistry(read.doc, registryDir).ok;
        if (resumedHere || pending.applied_generation !== void 0 || movedOn) {
          const frozenExport = read.doc.authority.mode === "frozen" ? read.doc.authority.export : null;
          const bound = frozenExport ? Math.min(read.doc.generation, frozenExport.generation - 1) : read.doc.generation;
          recordFenceApplied({ registryDir, fence: pending, generation: resumedHere ? record.generation : bound });
          result = { ok: true, code: "already_resumed", mode: read.doc.authority.mode, fence: readLocalAdmissionFence(registryDir) };
          break;
        }
        if (!read.settled || !reopenLocalAdmission({ registryDir, fence: pending })) {
          result = {
            ok: false,
            code: "resume_unknown",
            message: "An earlier resume-shared may still apply; local admission stays closed until it cannot",
            fence: pending
          };
          break;
        }
      }
      const designated = await designatedRegistry(registryDir);
      if (!designated.ok) {
        result = designated;
        break;
      }
      const requestId = flag("request-id") ?? randomUUID2();
      const notAfter = await requestDeadline();
      const closed = closeLocalAdmissionForResume({
        registryDir,
        mergeLockPath: flag("merge-lock-path"),
        expected_export_digest: designated.record.export_digest,
        request_id: requestId,
        not_after: notAfter,
        now: now()
      });
      if (!closed.ok) {
        result = { ...closed, ...closed.declaration ?? {} };
        break;
      }
      const resumed = await submit(
        "resume-shared",
        { local_registry_digest: closed.declaration.local_registry_digest, local_held_lanes: 0, local_authority: designated.record.local_authority },
        { request_id: requestId, not_after: notAfter }
      );
      if (resumed.status === "applied" && resumed.record.ok && resumed.record.generation <= closed.imported.export_generation) {
        result = {
          ...resumed,
          ok: false,
          code: "resume_request_id_replayed",
          message: `${requestId} already resumed an earlier cycle (generation ${resumed.record.generation}); nothing applied. Run lanes resume again with a new --request-id`,
          declaration: closed.declaration,
          local_admission: "closed"
        };
        break;
      }
      if (resumed.status === "applied" && resumed.record.ok) {
        recordFenceApplied({ registryDir, fence: closed.fence, generation: resumed.record.generation });
      }
      const reopened = provablyNotApplied(resumed) && reopenLocalAdmission({ registryDir, fence: closed.fence });
      result = { ...resumed, declaration: closed.declaration, local_admission: reopened ? "open" : "closed" };
      break;
    }
    case "acquire": {
      const executor = required("executor");
      if (!LANE_EXECUTORS.has(executor)) throw new Error(`invalid --executor ${executor}`);
      const hostKind = flag("host-kind") ?? (process.env.GITHUB_ACTIONS ? "github-actions" : "workstation");
      if (!HOST_KINDS.has(hostKind)) throw new Error(`invalid --host-kind ${hostKind}`);
      const lane = required("lane");
      const attempt = flag("attempt") ?? randomUUID2();
      result = await transactLaneState(
        store,
        acquireLane({
          lane_key: lane,
          attempt_id: attempt,
          branch: required("branch"),
          executor,
          lane_type: parseCanonicalLaneType(required("lane-type")),
          host: { kind: hostKind, id: flag("host-id") ?? defaultHostId() },
          file_scope_lock: flags.get("files") ?? [],
          ttl_ms: ttlMs,
          policy: getEffectiveConfig(loadConcurrencyConfig())
        }),
        `acquire ${lane} (${attempt})`,
        options
      );
      break;
    }
    case "heartbeat":
    case "release": {
      const fenced2 = {
        lane_key: required("lane"),
        attempt_id: required("attempt"),
        fence: Number(required("fence"))
      };
      if (!Number.isInteger(fenced2.fence)) throw new Error("--fence must be an integer");
      result = await transactLaneState(
        store,
        action === "heartbeat" ? heartbeatLane({ ...fenced2, ttl_ms: ttlMs, status: bools.has("blocked") ? "blocked" : "running" }) : releaseLane(fenced2),
        `${action} ${fenced2.lane_key} (${fenced2.attempt_id})`,
        options
      );
      break;
    }
    case "reclaim": {
      const lane = required("lane");
      result = await transactLaneState(
        store,
        reclaimLane({ lane_key: lane, actor: required("actor"), reason: required("reason") }),
        `reclaim ${lane}`,
        options
      );
      break;
    }
    default:
      io.stderr(`agent-os lanes: unknown action "${action}"
${LANES_HELP}`);
      return 2;
  }
  io.stdout(`${JSON.stringify(result, null, 2)}
`);
  return result.ok ? 0 : 1;
}
function githubRequest(env) {
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  if (!token) {
    throw new Error(
      "GITHUB_TOKEN or GH_TOKEN is required for shared lane state. On a workstation: GH_TOKEN=$(gh auth token). Refusing to guess lane state without it."
    );
  }
  return fetchGitHubRequest({ token, apiUrl: env.GITHUB_API_URL });
}
function withConfiguredInitialAuthority(store) {
  const config = readWriterConfig(ROOT);
  return config.ok ? withInitialAuthority(store, config.config.initial_authority) : store;
}
function githubStore(repository, branch, env, clock) {
  return new GitHubLaneStateStore({ repository, branch, request: clock.observing(githubRequest(env)) });
}
function defaultHostId() {
  if (process.env.GITHUB_RUN_ID) return `${process.env.GITHUB_REPOSITORY ?? "actions"}#${process.env.GITHUB_RUN_ID}`;
  return os4.hostname() || "unknown-host";
}

// packages/cli/src/lane-state-kit.ts
var LANE_STATE_KIT_HELP = `Agent-OS lane-state kit

Usage:
  node lane-state.mjs write            Apply LANE_REQUEST (only inside the writer workflow)
  node lane-state.mjs lanes <action>   Lane-state client; see "lanes help"
`;
async function runLaneStateKit(argv, env, io) {
  const [command, ...rest] = argv;
  if (command === "write") {
    if (rest.length > 0) {
      io.stderr(`write takes no arguments; the request comes from LANE_REQUEST
`);
      return 2;
    }
    return reportWriterRun(await runLaneStateWriter(env), env, io.stdout);
  }
  if (command === "lanes") {
    try {
      return await runLanesCli(rest, io);
    } catch (error) {
      io.stderr(`lanes: ${error instanceof Error ? error.message : String(error)}
`);
      return 1;
    }
  }
  if (command === void 0 || command === "help" || command === "--help") {
    io.stdout(LANE_STATE_KIT_HELP);
    return command === void 0 ? 2 : 0;
  }
  io.stderr(`Unknown command: ${command}
${LANE_STATE_KIT_HELP}`);
  return 2;
}

// packages/cli/src/lane-state-kit-main.ts
process.exitCode = await runLaneStateKit(process.argv.slice(2), process.env, {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text)
});
