#!/usr/bin/env node
// SessionStart hook: tell a new, resumed or compacted session where the work
// stands, so continuity does not depend on which machine or session picks it up.
//
// It reads only local git state and, when `gh` is installed and signed in, the
// open pull request for the current branch. It never writes, never blocks a
// session (always exit 0) and gives up on any probe after a few seconds.
// AGENT_OS_SESSION_CONTEXT=off turns it off.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROBE_TIMEOUT_MS = 4000;

function run(cmd, args, cwd) {
  try {
    return execFileSync(cmd, args, { cwd, encoding: 'utf8', timeout: PROBE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
  } catch {
    return null;
  }
}

export function parseRemote(url) {
  const match = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/u.exec(url ?? '');
  return match ? { owner: match[1], repo: match[2] } : null;
}

export function parseCheckRunLines(text) {
  return String(text ?? '').split(/\r?\n/u).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

export function summarizeChecks(checkRuns) {
  const counts = { failing: 0, pending: 0, passing: 0 };
  for (const run of checkRuns ?? []) {
    if (run.status !== 'completed') counts.pending += 1;
    else if (['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes(run.conclusion)) counts.failing += 1;
    else if (run.conclusion === 'success') counts.passing += 1;
    else if (!['skipped', 'neutral'].includes(run.conclusion)) counts.pending += 1;
  }
  return counts;
}

// Advisory only. One matching run on this revision. Ambiguous retries need live reconciliation.
export function unitTalkGate(pr, checks) {
  const head = pr.head?.sha;
  if (pr.draft || pr.base?.ref !== 'main' || !/^[a-f0-9]{40}$/u.test(head ?? '') ||
      [pr.base, pr.head].some(ref => ref.repo?.full_name?.toLowerCase() !== 'griff843/unit-talk-v2')) return null;
  const tiers = (pr.labels ?? []).filter(l => /^tier:/iu.test(l.name));
  if (tiers.length !== 1 || tiers[0].name !== 'tier:T2' ||
      pr.labels.some(l => l.name === 'governance:pause')) return null;
  const gates = checks.filter(c => c.name === 'Merge Gate' && c.head_sha === head);
  return gates.length === 1 && gates[0].status === 'completed' && gates[0].conclusion === 'success' ? head : null;
}

export function formatContext(state) {
  const lines = ['Agent-OS session context (read-only snapshot, taken at session start):'];
  if (!state.branch) {
    lines.push('- Not inside a git work tree.');
    return lines.join('\n');
  }
  let branchLine = `- Branch \`${state.branch}\``;
  if (state.upstream) {
    // A failed rev-list probe leaves ahead/behind unset: say unknown, never 0.
    const known = Number.isFinite(state.ahead) && Number.isFinite(state.behind);
    branchLine += known
      ? `, ${state.ahead} ahead and ${state.behind} behind \`${state.upstream}\``
      : `, divergence from \`${state.upstream}\` unknown (git rev-list did not answer)`;
  }
  else branchLine += ', no upstream';
  lines.push(`${branchLine}.`);
  const tree = state.dirty === null || state.dirty === undefined ? 'unknown (git status did not answer)' : state.dirty === 0 ? 'clean' : `${state.dirty} changed file(s)`;
  lines.push(`- Working tree: ${tree}.`);
  if (state.protectedBranch) lines.push('- This is a protected branch: work on a feature branch and open a PR.');
  if (state.pr) {
    const c = state.pr.checks;
    const checks = c ? `checks ${c.failing} failing, ${c.pending} pending, ${c.passing} passing` : 'checks unknown';
    lines.push(`- Open PR #${state.pr.number} "${state.pr.title}" (${state.pr.draft ? 'draft' : 'ready'}, ${checks}): ${state.pr.url}`);
  } else if (state.prLookup === 'none') {
    lines.push('- No open PR for this branch.');
  }
  if (state.pr) {
    const c = state.pr.checks;
    if (c?.failing > 0) lines.push('- Diagnose failing checks against the base. Repair in scope and continue independent work.');
    else if (c?.pending > 0) lines.push('- Checks pending. Continue independent work.');
    else if (c?.passing > 0) lines.push('- Use the live head, required gates and independent review for closeout.');
    else lines.push('- Check evidence unavailable. Confirm live status.');
    lines.push('- This snapshot grants no authority. Preserve repository gates and owner decisions within scope.');
  }
  if (state.unitTalk) {
    if (state.pr?.t2Gate) lines.push(`- T2 Merge Gate passed on ${state.pr.t2Gate}. Recheck the live manifest and pre-merge authorization in the control checkout. Use only ops:merge-wrapper.`);
    lines.push('- Match prior decisions by WORK ID, action and scope before asking. A desktop permission denial is an execution blocker. Keep the original request, never relay PM text as the owner, and do not request another decision for unchanged approved work. Respect holds and all permission checks.');
  }
  if (state.lock) lines.push(`- Agent-OS capabilities installed: ${state.lock}.`);
  return lines.join('\n');
}

export function collect(cwd) {
  const state = {};
  const top = run('git', ['rev-parse', '--show-toplevel'], cwd);
  if (!top) return state;
  // symbolic-ref also answers on a branch with no commits yet; a detached
  // HEAD falls back to rev-parse, which reports "HEAD".
  state.branch = run('git', ['symbolic-ref', '--short', 'HEAD'], top) ?? run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], top);
  const protectedBranches = (process.env.AGENT_OS_PROTECTED_BRANCHES ?? 'main,master').split(',').map((b) => b.trim());
  state.protectedBranch = protectedBranches.includes(state.branch);
  state.upstream = run('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], top);
  if (state.upstream) {
    const counts = run('git', ['rev-list', '--left-right', '--count', `${state.upstream}...HEAD`], top);
    if (counts) {
      const [behind, ahead] = counts.split(/\s+/u).map(Number);
      Object.assign(state, { ahead, behind });
    }
  }
  const porcelain = run('git', ['status', '--porcelain'], top);
  // null means the probe failed; never report that as a clean tree.
  state.dirty = porcelain === null ? null : porcelain.split('\n').filter(Boolean).length;

  const lockPath = path.join(top, '.agent-os', 'capabilities.lock.json');
  try {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8').replace(/^\uFEFF/u, ''));
    const plugins = lock.plugins ?? {};
    const names = Array.isArray(plugins) ? plugins : Object.entries(plugins).map(([n, v]) => `${n} ${typeof v === 'string' ? v : v?.version ?? ''}`.trim());
    if (names.length) state.lock = names.join(', ');
  } catch { /* no lock: nothing to report */ }

  const remote = parseRemote(run('git', ['remote', 'get-url', 'origin'], top));
  state.unitTalk = remote?.owner.toLowerCase() === 'griff843' && remote.repo.toLowerCase() === 'unit-talk-v2';
  if (remote && state.branch && state.branch !== 'HEAD' && !state.protectedBranch) {
    const prs = run('gh', ['api', `repos/${remote.owner}/${remote.repo}/pulls?state=open&head=${remote.owner}:${state.branch}`], top);
    if (prs !== null) {
      try {
        const pr = JSON.parse(prs)[0];
        if (!pr) state.prLookup = 'none';
        else {
          state.pr = { number: pr.number, title: pr.title, url: pr.html_url, draft: pr.draft };
          // Busy heads carry 100+ check runs: read every page, one run per line.
          const runs = run('gh', ['api', '--paginate', '--jq', '.check_runs[] | {name, head_sha, status, conclusion}', `repos/${remote.owner}/${remote.repo}/commits/${pr.head.sha}/check-runs?per_page=100`], top);
          if (runs !== null) {
            const checks = parseCheckRunLines(runs);
            state.pr.checks = summarizeChecks(checks);
            if (state.unitTalk) state.pr.t2Gate = unitTalkGate(pr, checks);
          }
        }
      } catch { /* unreadable answer: say nothing about PRs */ }
    }
  }
  return state;
}

function readStdin() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    return {};
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  if ((process.env.AGENT_OS_SESSION_CONTEXT ?? '').toLowerCase() === 'off') process.exit(0);
  const input = readStdin();
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try {
    const additionalContext = formatContext(collect(cwd));
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } })}\n`);
  } catch {
    // Context is a convenience; never stop a session over it.
  }
  process.exit(0);
}
