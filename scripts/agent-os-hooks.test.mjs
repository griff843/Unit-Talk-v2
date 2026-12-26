// Focused regression tests for the vendored Agent-OS Core hooks
// (.claude/hooks/agent-os-git-guard.mjs, .claude/hooks/agent-os-session-context.mjs).
// The hooks are installed byte-for-byte from Agent-OS and hash-locked in
// .agent-os/capabilities.lock.json; these tests pin the behavior this repo
// relies on. Run directly: tsx --test scripts/agent-os-hooks.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { decide, evaluateCommand } from '../.claude/hooks/agent-os-git-guard.mjs';
import { collect, formatContext, summarizeChecks, unitTalkGate } from '../.claude/hooks/agent-os-session-context.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sessionContextHook = path.join(repoRoot, '.claude', 'hooks', 'agent-os-session-context.mjs');
const onMain = () => 'main';
const onFeature = () => 'claude/feature';

test('git-guard blocks pushes to main, including the 0.3.1 separator bypasses', () => {
  const blocked = [
    'git push origin main',
    'git push origin HEAD:main',
    'git push --force origin claude/x',
    'cd . && git push origin main',
    'cd . & git push origin main',
    "git -c 'user.name=A&B' push origin main",
    'echo "$(cd ../lane; git push origin main )"',
    'echo "$(cd . & git push origin main )"',
  ];
  for (const command of blocked) {
    assert.equal(evaluateCommand(command, ['main'], onFeature).block, true, command);
  }
  assert.equal(evaluateCommand('git push', ['main'], onMain).block, true, 'bare push on main');
});

test('git-guard allows feature-branch pushes and non-push commands', () => {
  const allowed = [
    'git push origin claude/x',
    'git push -u origin claude/work-2026122601-agent-os-core-session-hook',
    'git status && git log --oneline -1',
    'echo main > out.txt 2>&1 & wait',
  ];
  for (const command of allowed) {
    assert.equal(evaluateCommand(command, ['main'], onFeature).block, false, command);
  }
  assert.equal(evaluateCommand('git push', ['main'], onFeature).block, false, 'bare push on a feature branch');
});

test('git-guard block mode exits 2 and ask mode asks instead', () => {
  const result = evaluateCommand('cd . & git push origin main', ['main'], onFeature);
  assert.equal(decide(result, 'block').exitCode, 2);
  const ask = decide(result, 'ask');
  assert.equal(ask.exitCode, 0);
  assert.match(ask.stdout, /"permissionDecision":"ask"/u);
});

test('session-context reports failed probes as unknown, never clean', () => {
  const text = formatContext({ branch: 'claude/x', upstream: 'origin/claude/x', dirty: null });
  assert.match(text, /divergence from `origin\/claude\/x` unknown/u);
  assert.match(text, /Working tree: unknown/u);
  assert.doesNotMatch(text, /0 ahead/u);
  assert.doesNotMatch(text, /clean/u);
  assert.match(formatContext({}), /Not inside a git work tree/u);
  assert.match(formatContext({ branch: 'main', protectedBranch: true, dirty: 0 }), /protected branch/u);
});

test('session-context summarizes PR checks by outcome', () => {
  assert.deepEqual(
    summarizeChecks([
      { status: 'completed', conclusion: 'success' },
      { status: 'completed', conclusion: 'skipped' },
      { status: 'completed', conclusion: 'failure' },
      { status: 'completed', conclusion: 'timed_out' },
      { status: 'in_progress', conclusion: null },
    ]),
    { failing: 2, pending: 1, passing: 1 }, // skipped counts as neither
  );
  assert.deepEqual(summarizeChecks(undefined), { failing: 0, pending: 0, passing: 0 });
});

test('session-context collects state from a real repository and reads a BOM lock file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-os-hooks-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    git('init', '-q', '-b', 'claude/x');
    fs.mkdirSync(path.join(dir, '.agent-os'));
    fs.writeFileSync(path.join(dir, '.agent-os', 'capabilities.lock.json'), '\uFEFF{"plugins":{"agent-os-core":"0.4.2"}}');
    const state = collect(dir);
    assert.equal(state.branch, 'claude/x');
    assert.equal(state.upstream, null);
    assert.equal(state.dirty, 1);
    assert.equal(state.lock, 'agent-os-core 0.4.2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session-context hook prints SessionStart JSON and exits 0 outside git', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-os-hooks-nogit-'));
  try {
    const run = spawnSync(process.execPath, [sessionContextHook], {
      cwd: dir,
      input: JSON.stringify({ cwd: dir }),
      encoding: 'utf8',
      env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) },
    });
    assert.equal(run.status, 0);
    const output = JSON.parse(run.stdout);
    assert.equal(output.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.match(output.hookSpecificOutput.additionalContext, /Not inside a git work tree/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The guidance from Agent-OS #209. A session that resumes after a desktop
// permission denial must not ask for a decision that was already given.
const GUIDANCE = /A desktop permission denial is an execution blocker/u;
const settings = JSON.parse(fs.readFileSync(path.join(repoRoot, '.claude', 'settings.json'), 'utf8'));

function resumeIn(origin) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-os-hooks-resume-'));
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: dir, stdio: 'pipe' });
    const [group] = settings.hooks.SessionStart;
    const run = spawnSync(process.platform === 'win32' ? 'bash' : 'sh', ['-c', group.hooks[0].command], {
      cwd: dir,
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'resume', cwd: dir }),
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: repoRoot },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(fs.readdirSync(dir), ['.git'], 'the hook writes nothing');
    return JSON.parse(run.stdout).hookSpecificOutput.additionalContext;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the session hook is registered once and runs on resume', () => {
  assert.equal(settings.hooks.SessionStart.length, 1);
  assert.ok(settings.hooks.SessionStart[0].matcher.split('|').includes('resume'));
});

test('the registered command gives Unit Talk sessions the resume guidance, and other repositories none', () => {
  assert.match(resumeIn('https://github.com/griff843/Unit-Talk-v2.git'), GUIDANCE);
  assert.doesNotMatch(resumeIn('https://github.com/griff843/Agent-OS.git'), GUIDANCE);
});

test('a T2 gate is named only for one completed pass on the exact ready revision', () => {
  const head = 'a'.repeat(40);
  const repo = { full_name: 'griff843/Unit-Talk-v2' };
  const pr = { draft: false, base: { ref: 'main', repo }, head: { sha: head, repo }, labels: [{ name: 'tier:T2' }] };
  const gate = { name: 'Merge Gate', head_sha: head, status: 'completed', conclusion: 'success' };
  assert.equal(unitTalkGate(pr, [gate]), head);
  assert.equal(unitTalkGate({ ...pr, draft: true }, [gate]), null);
  assert.equal(unitTalkGate({ ...pr, labels: [{ name: 'tier:T1' }] }, [gate]), null);
  assert.equal(unitTalkGate(pr, [{ ...gate, head_sha: 'b'.repeat(40) }]), null);
  assert.equal(unitTalkGate(pr, [{ ...gate, conclusion: 'failure' }]), null);
  assert.equal(unitTalkGate(pr, [gate, gate]), null);
});
