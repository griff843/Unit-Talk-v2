#!/usr/bin/env node
// PreToolUse guard for Bash/PowerShell tool calls. Pure Node, so it runs the
// same on Windows, Linux and macOS (no bash, jq or Git Bash dependency).
//
// Blocks (exit 2, reason on stderr, which Claude Code feeds back), or asks
// for approval in "ask" mode (see below):
//   - pushes that target the protected branch (default: main, master)
//   - force pushes (--force, -f, --force-with-lease, +refspec)
//   - bulk pushes (--all, --branches, --mirror)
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
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// currentBranch is a function so git is only asked when a push names no
// branch (`git push`, `git push origin`, `git push origin HEAD`).
export function evaluateCommand(command, protectedBranches = defaultProtectedBranches(), currentBranch = () => null) {
  if (typeof command !== 'string' || !/\bgit\b/u.test(command) || !/\bpush\b/u.test(command)) {
    return { block: false };
  }
  for (const segment of splitCommands(command)) {
    const tokens = tokenize(segment);
    const gitIndex = tokens.findIndex((token) => /(^|[\\/])git(\.exe)?$/iu.test(token));
    if (gitIndex < 0) continue;
    const pushIndex = tokens.indexOf('push', gitIndex + 1);
    if (pushIndex < 0) continue;
    const args = tokens.slice(pushIndex + 1);

    if (args.some((arg) => /^(--force(-with-lease)?(=.*)?|-f|--force-if-includes)$/u.test(arg) || /^-[a-z]*f[a-z]*$/u.test(arg))) {
      return { block: true, reason: 'force push is blocked by agent-os-core git-guard. Push a new commit instead, or ask the owner.' };
    }
    const bulk = args.find((arg) => arg === '--all' || arg === '--mirror' || arg === '--branches');
    if (bulk) {
      return {
        block: true,
        reason: `"git push ${bulk}" can update protected branches and is blocked by agent-os-core git-guard. Push named feature branches instead.`,
      };
    }
    const positional = args.filter((arg) => !arg.startsWith('-'));
    const refspecs = positional.slice(1);
    if (refspecs.length === 0) {
      const branch = currentBranch();
      if (branch && protectedBranches.includes(branch)) {
        return {
          block: true,
          reason: `"git push" from protected branch "${branch}" is blocked by agent-os-core git-guard. Switch to a feature branch and open a pull request.`,
        };
      }
    }
    for (const refspec of refspecs) {
      if (refspec.startsWith('+')) {
        return { block: true, reason: `force refspec "${refspec}" is blocked by agent-os-core git-guard.` };
      }
      let destination = refspec.includes(':') ? refspec.split(':').pop() : refspec;
      if (destination === 'HEAD' || destination === '@') {
        destination = currentBranch() ?? destination;
      }
      const branch = destination.replace(/^refs\/heads\//u, '');
      if (protectedBranches.includes(branch)) {
        return {
          block: true,
          reason: `direct push to protected branch "${branch}" is blocked by agent-os-core git-guard. Push a feature branch and open a pull request.`,
        };
      }
    }
  }
  return { block: false };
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

function splitCommands(command) {
  return command.split(/&&|\|\||;|\||\r?\n/u);
}

function tokenize(segment) {
  const tokens = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/gu;
  for (const match of segment.matchAll(pattern)) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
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
  // Only touch git and the policy file when the command could be a push.
  const policy = typeof command === 'string' && /\bpush\b/u.test(command)
    ? loadPolicy(readRepoRoot(cwd))
    : { onViolation: 'block', protectedBranches: defaultProtectedBranches(), note: null };
  if (policy.note) process.stderr.write(`agent-os-core git-guard: ${policy.note}\n`);
  const result = evaluateCommand(command, policy.protectedBranches, () => readCurrentBranch(cwd));
  const decision = decide(result, policy.onViolation);
  if (decision.stdout) process.stdout.write(decision.stdout);
  if (decision.stderr) process.stderr.write(decision.stderr);
  process.exit(decision.exitCode);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
