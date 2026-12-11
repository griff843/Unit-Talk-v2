// .claude/hooks/hook-input.mjs
// Shared hook-payload reader for the guard hooks (WORK-2026121101).
//
//   node hook-input.mjs <field> [--path]  < payload.json
//
// Prints tool_input[<field>] to stdout. It exits 0 when the payload parsed:
// the value is printed, or nothing is printed if the field is absent. It exits
// 3 when the payload is not a JSON object with a tool_input object, or the
// field is not a string. Callers must treat any non-zero exit (including node
// itself missing) as "deny": an unreadable payload never means "allow".
//
// --path normalises a file path for the repo-relative Tier C match:
// backslashes become forward slashes and a drive letter is upper-cased
// (c:\x -> C:/x). On win32 an MSYS path (/c/x) also becomes C:/x, so it
// compares equal to what `git rev-parse --show-toplevel` prints there.
// Then `.`, `..` and repeated slashes are collapsed (path.posix.normalize,
// applied after the drive prefix so C:/../x stays absolute), so R/./supabase,
// R/docs/../supabase and R//supabase all reach the Tier C match as
// R/supabase. A path whose normalised form still climbs out with `..` cannot
// be placed, so it exits 3 (deny). A leading // (UNC) is left as is: the
// guard cannot place it either and denies it.
//
// This replaces `python3 -c 'json.load(...)' || echo ""`. On Windows `python3`
// can be the Microsoft Store alias stub (exit 49), which made every guard read
// an empty payload and allow the call.
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

const fail = (message) => {
  process.stderr.write(`hook-input: ${message}\n`);
  process.exit(3);
};

const [field, flag] = process.argv.slice(2);
if (!field) fail('usage: hook-input.mjs <field> [--path]');

let payload;
try {
  payload = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  fail('hook payload is not valid JSON');
}
const toolInput = payload && typeof payload === 'object' ? payload.tool_input : undefined;
if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) {
  fail('hook payload has no tool_input object');
}

const value = toolInput[field];
if (value === undefined || value === null) process.exit(0);
if (typeof value !== 'string') fail(`tool_input.${field} is not a string`);

let out = value;
if (flag === '--path') {
  out = out.replace(/\\/g, '/');
  if (process.platform === 'win32') out = out.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:');
  out = out.replace(/^([a-z]):/, (_, drive) => `${drive.toUpperCase()}:`);
  if (!out.startsWith('//')) {
    const drive = /^[A-Z]:(?=\/|$)/.exec(out)?.[0] ?? '';
    const rest = out.slice(drive.length);
    let normalised = rest === '' ? '' : posix.normalize(rest);
    if (normalised.split('/').includes('..')) fail(`tool_input.${field} climbs out with "..": ${value}`);
    if (normalised === '.' || normalised === './') normalised = '';
    out = drive + normalised;
  }
}
process.stdout.write(out);
