#!/usr/bin/env node
// PreToolUse guard for database-writing MCP tools, whatever server name the
// connector is exposed under.
//
// Why: settings.json permission rules have to name the server segment
// (`mcp__<server>__<tool>`), and the Supabase connector reaches sessions under
// several names, one of them a connector id that can change. This hook reads
// the tool name Claude Code reports, takes its final `__` segment, and asks
// for confirmation when that segment is a guarded tool. It never allows and
// never relaxes a settings deny or ask rule; those still apply on their own.
//
// Registered in .claude/settings.json under PreToolUse with matcher `mcp__.*`.
// Fail-closed: input it cannot parse gets "ask", not a pass.
//
// An "ask" prompt is an interactive confirmation only. It is not the owner's
// authorization for production DDL or data deletion.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Final tool-name segments, compared after normalization (lowercase, `-` and
// `_` removed), so `execute_sql`, `executeSql` and `execute-sql` all match.
export const GUARDED_TOOLS = [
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

const normalize = (value) => value.toLowerCase().replace(/[-_]/gu, '');
const GUARDED = new Set(GUARDED_TOOLS.map(normalize));

export function finalSegment(toolName) {
  const parts = toolName.split('__').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

export function evaluateToolName(toolName) {
  if (typeof toolName !== 'string' || !toolName.startsWith('mcp__')) {
    return { guarded: false };
  }
  const tool = finalSegment(toolName);
  if (!GUARDED.has(normalize(tool))) return { guarded: false };
  return {
    guarded: true,
    reason:
      `mcp-db-write-guard: ${toolName} can change a database or its deployment. ` +
      'Approve only if you intend this call against this target; production DDL and data deletion stay owner-reserved.',
  };
}

export function decide(evaluation) {
  if (!evaluation.guarded) return { exitCode: 0, stdout: '' };
  const output = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: evaluation.reason,
    },
  };
  return { exitCode: 0, stdout: `${JSON.stringify(output)}\n` };
}

export function run(rawInput) {
  let payload;
  try {
    payload = JSON.parse(rawInput || '{}');
  } catch (error) {
    return decide({
      guarded: true,
      reason: `mcp-db-write-guard: could not parse hook input (${error.message}); asking instead of allowing.`,
    });
  }
  return decide(evaluateToolName(payload?.tool_name));
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase()) {
  let input = '';
  try {
    input = readFileSync(0, 'utf8');
  } catch {
    input = '';
  }
  const result = run(input === '' ? '{' : input);
  if (result.stdout) process.stdout.write(result.stdout);
  process.exit(result.exitCode);
}
