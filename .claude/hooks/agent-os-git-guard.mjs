#!/usr/bin/env node
// PreToolUse guard for Bash/PowerShell tool calls. Pure Node, so it runs the
// same on Windows, Linux and macOS (no bash, jq or Git Bash dependency).
//
// Blocks (exit 2, reason on stderr, which Claude Code feeds back), or asks
// for approval in "ask" mode (see below):
//   - pushes that target the protected branch (default: main, master)
//   - force pushes (--force, -f, --force-with-lease, +refspec)
//   - bulk pushes (--all, --branches, --mirror, wildcard refspecs)
//   - a bare `git push` / `git push origin HEAD` while on a protected branch
// Everything else exits 0 silently so the normal permission flow applies.
//
// Per-project policy lives in <repo>/.agent-os/git-guard.json:
//   { "on_violation": "block" | "ask", "protected_branches": ["main", "release"] }
// "block" (the default) refuses the call. "ask" turns the same matches into a
// permission prompt, for projects whose own governance lets the owner approve
// such pushes. AGENT_OS_PROTECTED_BRANCHES=main,release overrides the branches.
// A guard that cannot parse its input fails open with a stderr note: it is a
// guard rail, not the only control (branch protection is). An unreadable
// policy file falls back to "block".

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// protectedBranches is an array, or a function of the target repository (see
// below). currentBranch is a function so git is only asked when a push names
// no branch (`git push`, `git push origin`, `git push origin HEAD`). Both
// receive the `git -C` path parts of the push (empty when the push runs in the
// session's own directory), so `git -C ../main-checkout push origin HEAD` is
// judged against that checkout, not the session's.
export function evaluateCommand(command, protectedBranches = defaultProtectedBranches(), currentBranch = () => null) {
  if (typeof command !== 'string' || !/\bgit\b/u.test(command) || !/\bpush\b/u.test(command)) {
    return { block: false };
  }
  // The command is read three ways and blocked if any reading blocks it:
  // split on separators outside quotes and backslash escapes, which is what
  // the shell does; split on every separator character as 0.3.0 did, which
  // keeps every block the older guard made; and that same split plus a single
  // `&`. The last two stay conservative where quoting hides a command from
  // the first, for example inside some `"$(...)"` command substitutions.
  // None of them inspects `sh -c` strings.
  const readings = [
    splitCommands(command),
    command.split(/&&|\|\||;|\||\r?\n/u),
    command.split(/&&|\|\||;|\||\r?\n|(?<![<>&])&(?![>&])/u),
  ];
  for (const segments of readings) {
    const result = evaluateSegments(segments, protectedBranches, currentBranch);
    if (result.block) return result;
  }
  return { block: false };
}

function evaluateSegments(segments, protectedBranches, currentBranch) {
  // Directory changes are tracked conservatively. The guard cannot know
  // whether a `cd` succeeded, whether it ran inside a subshell, or what
  // `popd`/`cd -` returned to, so instead of one "current" directory it keeps
  // every directory the command could be in: the session's own directory plus
  // each `cd`/`pushd`/`Set-Location` target. A push that depends on the
  // current branch is judged in all of them and blocked if any is protected.
  // `popd` and `cd -` only return to a directory already in the set. A change
  // the guard cannot resolve (`cd ~`, `cd $VAR`) makes the directory unknown,
  // and a branch-dependent push is then refused.
  let candidates = [[]];
  let cdUnknown = false;
  for (const rawSegment of segments) {
    // Subshell parentheses do not change what the guard tracks.
    const segment = rawSegment.replace(/^\s*\(+/u, '').replace(/\)+(\s|$)/gu, '$1');
    const tokens = tokenize(segment);
    const cd = parseDirectoryChange(tokens);
    if (cd) {
      if (cd.unknown) {
        cdUnknown = true;
      } else if (cd.dir !== null) {
        const next = path.isAbsolute(cd.dir) ? [[cd.dir]] : candidates.map((parts) => [...parts, cd.dir]);
        candidates = [...candidates, ...next].slice(0, MAX_CANDIDATES);
        if (candidates.length >= MAX_CANDIDATES) cdUnknown = true;
      }
      continue;
    }
    const gitIndex = tokens.findIndex((token) => /(^|[\\/])git(\.exe)?$/iu.test(token));
    if (gitIndex < 0) continue;
    const global = parseGitGlobals(tokens, gitIndex + 1);
    if (tokens[global.subcommandIndex] !== 'push') continue;
    const absoluteC = global.dirParts.some((part) => path.isAbsolute(part));
    const dirs = absoluteC ? [global.dirParts] : candidates.map((parts) => [...parts, ...global.dirParts]);
    const dirUnknown = cdUnknown && !absoluteC;
    const branchesFor = (dirParts) => (typeof protectedBranches === 'function' ? protectedBranches(dirParts) : protectedBranches);
    const block = (reason, dirParts = dirs[0]) => ({ block: true, reason, dirParts });
    // The protected branch on the remote side, for pushes in this directory.
    const protectedIn = (branch) => dirs.find((dirParts) => branchesFor(dirParts).includes(branch));
    // The first directory whose checked-out branch is protected there.
    const onProtected = () => {
      for (const dirParts of dirs) {
        const branch = currentBranch(dirParts);
        if (branch && branchesFor(dirParts).includes(branch)) return { branch, dirParts };
      }
      return null;
    };
    const { options, positional, repoFromOption } = parsePushArgs(tokens.slice(global.subcommandIndex + 1));

    if (options.some((arg) => /^(--force(-with-lease)?(=.*)?|-f|--force-if-includes)$/u.test(arg) || /^-[a-z]*f[a-z]*$/u.test(arg))) {
      return block('force push is blocked by agent-os-core git-guard. Push a new commit instead, or ask the owner.');
    }
    const bulk = options.find((arg) => arg === '--all' || arg === '--mirror' || arg === '--branches');
    if (bulk) {
      return block(`"git push ${bulk}" can update protected branches and is blocked by agent-os-core git-guard. Push named feature branches instead.`);
    }
    const refspecs = repoFromOption ? positional : positional.slice(1);
    if (refspecs.length === 0) {
      if (dirUnknown) {
        return block('"git push" without a refspec after a directory change the guard cannot resolve is blocked by agent-os-core git-guard. Name the branch to push, for example "git push origin <feature-branch>".');
      }
      const hit = onProtected();
      if (hit) {
        return block(`"git push" from protected branch "${hit.branch}" is blocked by agent-os-core git-guard. Switch to a feature branch and open a pull request.`, hit.dirParts);
      }
    }
    for (const refspec of refspecs) {
      if (refspec.startsWith('+')) {
        return block(`force refspec "${refspec}" is blocked by agent-os-core git-guard.`);
      }
      const destination = refspec.includes(':') ? refspec.split(':').pop() : refspec;
      if (destination.includes('*')) {
        return block(`wildcard refspec "${refspec}" can update protected branches and is blocked by agent-os-core git-guard. Push named feature branches instead.`);
      }
      if (destination === 'HEAD' || destination === '@') {
        if (dirUnknown) {
          return block(`"${refspec}" after a directory change the guard cannot resolve is blocked by agent-os-core git-guard. Name the branch to push instead of HEAD.`);
        }
        const hit = onProtected();
        if (hit) {
          return block(`direct push to protected branch "${hit.branch}" is blocked by agent-os-core git-guard. Push a feature branch and open a pull request.`, hit.dirParts);
        }
        continue;
      }
      const branch = destination.replace(/^refs\/heads\//u, '');
      const dirParts = protectedIn(branch);
      if (dirParts) {
        return block(`direct push to protected branch "${branch}" is blocked by agent-os-core git-guard. Push a feature branch and open a pull request.`, dirParts);
      }
    }
  }
  return { block: false };
}

// git's own options before the subcommand. Only -C changes which repository
// the push acts on; the others are skipped with their values.
function parseGitGlobals(tokens, index) {
  const dirParts = [];
  let i = index;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === '-C') {
      if (tokens[i + 1] !== undefined) dirParts.push(tokens[i + 1]);
      i += 2;
    } else if (token === '-c' || token === '--git-dir' || token === '--work-tree' || token === '--namespace' || token === '--exec-path' || token === '--config-env') {
      if (token === '--work-tree' && tokens[i + 1] !== undefined) dirParts.push(tokens[i + 1]);
      i += 2;
    } else if (token.startsWith('--work-tree=')) {
      dirParts.push(token.slice('--work-tree='.length));
      i += 1;
    } else if (token.startsWith('-')) {
      i += 1;
    } else {
      break;
    }
  }
  return { subcommandIndex: i, dirParts };
}

// `git push` options that take their value as the next word. Without this,
// `git push --receive-pack x origin` would read `origin` as a refspec.
const MAX_CANDIDATES = 16;

const PUSH_VALUE_OPTIONS = new Set(['--receive-pack', '--exec', '--repo', '-o', '--push-option']);

function parsePushArgs(args) {
  const options = [];
  const positional = [];
  let repoFromOption = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('-')) {
      options.push(arg);
      if (arg === '--repo' || arg.startsWith('--repo=')) repoFromOption = true;
      if (PUSH_VALUE_OPTIONS.has(arg)) i += 1;
      continue;
    }
    positional.push(arg);
  }
  return { options, positional, repoFromOption };
}

function defaultProtectedBranches() {
  const configured = process.env.AGENT_OS_PROTECTED_BRANCHES;
  return configured ? configured.split(',').map((value) => value.trim()).filter(Boolean) : ['main', 'master'];
}

export const POLICY_RELATIVE = '.agent-os/git-guard.json';

// Returns { onViolation, protectedBranches, note }. Never throws.
export function loadPolicy(repoRoot, env = process.env) {
  const policy = { onViolation: 'block', protectedBranches: ['main', 'master'], note: null };
  if (repoRoot) {
    const file = path.join(repoRoot, POLICY_RELATIVE);
    if (existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
        if (raw.on_violation === 'ask' || raw.on_violation === 'block') {
          policy.onViolation = raw.on_violation;
        } else if (raw.on_violation !== undefined) {
          policy.note = `ignoring on_violation "${raw.on_violation}" in ${POLICY_RELATIVE}; using "block"`;
        }
        if (Array.isArray(raw.protected_branches) && raw.protected_branches.every((b) => typeof b === 'string' && b)) {
          policy.protectedBranches = raw.protected_branches;
        }
      } catch (error) {
        policy.note = `could not read ${POLICY_RELATIVE} (${error.message}); using "block"`;
      }
    }
  }
  if (env.AGENT_OS_PROTECTED_BRANCHES) {
    policy.protectedBranches = env.AGENT_OS_PROTECTED_BRANCHES.split(',').map((value) => value.trim()).filter(Boolean);
  }
  return policy;
}

// What the hook process does with an evaluation, as data so it can be tested.
export function decide(result, onViolation) {
  if (!result.block) return { exitCode: 0, stdout: '', stderr: '' };
  if (onViolation === 'ask') {
    const output = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: `agent-os-core git-guard: ${result.reason.replace(/ is blocked by agent-os-core git-guard/u, ' needs owner approval')} Approve only if the owner intends this push.`,
      },
    };
    return { exitCode: 0, stdout: `${JSON.stringify(output)}\n`, stderr: '' };
  }
  return { exitCode: 2, stdout: '', stderr: `${result.reason}\n` };
}

function readRepoRoot(cwd) {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: 'pipe' });
  return result.status === 0 ? result.stdout.trim() : null;
}

function readCurrentBranch(cwd) {
  const result = spawnSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd, encoding: 'utf8', stdio: 'pipe' });
  return result.status === 0 ? result.stdout.trim() : null;
}

// Splits on the shell's command separators: `&&`, `||`, `;`, `|`, a newline
// and a single `&` (background), so `cd . & git push origin main` is two
// commands. Separators inside quotes or after a backslash are part of a word
// (`git -c 'user.name=A&B' push origin main` is one command), and redirections
// that contain `&` (`2>&1`, `>&2`, `&>log`, `&>>log`) are not separators.
function splitCommands(command) {
  const segments = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      current += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += ch + command[i + 1];
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const next = command[i + 1];
    let width = 0;
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) width = 2;
    else if (ch === ';' || ch === '|' || ch === '\n') width = 1;
    else if (ch === '\r' && next === '\n') width = 2;
    else if (ch === '&' && !'<>&'.includes(command[i - 1] ?? '') && next !== '>') width = 1;
    if (width === 0) {
      current += ch;
      continue;
    }
    segments.push(current);
    current = '';
    i += width - 1;
  }
  segments.push(current);
  return segments;
}

// Splits a segment into words the way the shell would pass them to a
// program: an unquoted `#` word starts a comment, and redirections (`2>&1`,
// `> out.log`, `>>log`, `<in`, `&>/dev/null`) are not arguments, so neither
// can be mistaken for a refspec.
const REDIRECTION = /^(\d*|&)(>>?|<)(&\d+|&-)?$/u;
const REDIRECTION_WITH_TARGET = /^(\d*|&)(>>?|<)(&?\S+)$/u;

function tokenize(segment) {
  const tokens = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/gu;
  let skipNext = false;
  for (const match of segment.matchAll(pattern)) {
    const quoted = match[1] ?? match[2];
    if (quoted !== undefined) {
      if (skipNext) { skipNext = false; continue; }
      tokens.push(quoted);
      continue;
    }
    const word = match[3];
    if (skipNext) { skipNext = false; continue; }
    if (word.startsWith('#')) break;
    if (REDIRECTION.test(word)) {
      // A bare operator (`>`, `2>`) takes the next word as its target;
      // a descriptor duplication (`2>&1`) is complete on its own.
      if (!/&(\d+|-)$/u.test(word)) skipNext = true;
      continue;
    }
    if (REDIRECTION_WITH_TARGET.test(word)) continue;
    tokens.push(word);
  }
  return tokens;
}

// `cd`, `pushd`, `chdir`, `Set-Location`/`sl` (PowerShell) and `cd /d` (cmd)
// return { dir }; `popd`, `Pop-Location` and `cd -` return { dir: null }
// (back to a directory already tracked); `cd ~` or `cd $VAR` return
// { unknown: true }. Anything else returns null.
function parseDirectoryChange(tokens) {
  if (tokens.length === 0) return null;
  if (/^(popd|pop-location|popl)$/iu.test(tokens[0])) return { dir: null };
  if (!/^(cd|pushd|chdir|set-location|sl)$/iu.test(tokens[0])) return null;
  const args = tokens.slice(1).filter((arg) => !/^(\/d|-path|-literalpath|--)$/iu.test(arg));
  const dir = args[0];
  if (dir === '-') return { dir: null };
  if (!dir || dir.startsWith('~') || /[$%`*?]/u.test(dir)) return { unknown: true };
  return { dir };
}

function main() {
  let payload;
  try {
    payload = JSON.parse(readFileSync(0, 'utf8') || '{}');
  } catch (error) {
    process.stderr.write(`agent-os-core git-guard: could not parse hook input (${error.message}); allowing.\n`);
    process.exit(0);
  }
  const cwd = typeof payload?.cwd === 'string' ? payload.cwd : process.cwd();
  const command = payload?.tool_input?.command;
  const policies = new Map();
  // Policy and branch come from the repository the push targets (`git -C`).
  const policyFor = (dirParts = []) => {
    const dir = path.resolve(cwd, ...dirParts);
    if (!policies.has(dir)) {
      const policy = loadPolicy(readRepoRoot(dir));
      if (policy.note) process.stderr.write(`agent-os-core git-guard: ${policy.note}\n`);
      policies.set(dir, policy);
    }
    return policies.get(dir);
  };
  const result = typeof command === 'string' && /\bpush\b/u.test(command)
    ? evaluateCommand(command, (dirParts) => policyFor(dirParts).protectedBranches, (dirParts) => readCurrentBranch(path.resolve(cwd, ...dirParts)))
    : { block: false };
  const decision = decide(result, result.block ? policyFor(result.dirParts).onViolation : 'block');
  if (decision.stdout) process.stdout.write(decision.stdout);
  if (decision.stderr) process.stderr.write(decision.stderr);
  process.exit(decision.exitCode);
}

// Compare real paths: Node resolves symlinks in import.meta.url but not in
// argv[1] (macOS /var -> /private/var, symlinked checkouts). A raw comparison
// skipped main() there, so the hook exited 0 and allowed every push.
function invokedDirectly() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  if (self === process.argv[1]) return true;
  try {
    return realpathSync(self) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main();
}
