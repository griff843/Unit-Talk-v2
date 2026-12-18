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
// --path prints the canonical absolute path the tool call would write, with
// forward slashes and an upper-case drive letter, so every spelling of a file
// reaches the repo-relative Tier C match the same way:
//   - relative, root-relative (\x) and dot-segment forms resolve against the
//     working directory (C:/R/./supabase, R//supabase and ../R/supabase all
//     become C:/R/supabase); an MSYS path (/c/x) becomes C:/x;
//   - links are followed through the nearest existing ancestor, so a pnpm
//     workspace link is matched as the package it points at;
//   - on win32, device and UNC paths (\\.\, \\?\, \\host\), drive-relative
//     paths (C:x) and NTFS stream suffixes (x::$DATA) cannot be placed and
//     exit 3 (deny); on POSIX a Windows drive path exits 3.
//
// This replaces `python3 -c 'json.load(...)' || echo ""`. On Windows `python3`
// can be the Microsoft Store alias stub (exit 49), which made every guard read
// an empty payload and allow the call.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { posix, win32 } from 'node:path';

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

const canonicalPath = (raw) => {
  if (raw === '') return '';
  let resolved;
  if (process.platform === 'win32') {
    // Device namespace (\\.\, \\?\) and UNC paths name files the repo-relative
    // match cannot place reliably: deny them.
    if (/^[\\/]{2}/.test(raw)) fail(`tool_input.${field} is a device or UNC path: ${raw}`);
    let p = raw.replace(/\\/g, '/');
    p = p.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:'); // MSYS /c/x -> C:/x
    // A drive letter must be followed by a separator: C:x is relative to that
    // drive's own working directory. Any other ':' is an NTFS stream
    // (x::$DATA), which still writes x. Neither can be placed: deny.
    const afterDrive = p.replace(/^[A-Za-z]:(?=\/|$)/, '');
    if (afterDrive.includes(':')) fail(`tool_input.${field} has a drive-relative path or a stream suffix: ${raw}`);
    // Root-relative (\x), relative and dot-segment forms all resolve against
    // the working directory the tool call runs in.
    resolved = win32.resolve(process.cwd(), p).replace(/\\/g, '/');
  } else {
    // A Windows drive path cannot be placed on a POSIX host.
    if (/^[A-Za-z]:[\\/]/.test(raw)) fail(`tool_input.${field} is a Windows drive path on a POSIX host: ${raw}`);
    resolved = posix.resolve(process.cwd(), raw);
  }
  // Follow links (pnpm workspace links, junctions) through the nearest existing
  // ancestor, so node_modules/@unit-talk/domain/src/x.ts is matched as the
  // packages/domain/src/x.ts it really writes.
  // win32.dirname stops at the drive root (C:/), so a path on a drive that
  // does not exist never climbs to '.' and resolves under the cwd.
  const pathApi = process.platform === 'win32' ? win32 : posix;
  let ancestor = resolved;
  const tail = [];
  while (!existsSync(ancestor)) {
    const parent = pathApi.dirname(ancestor).replace(/\\/g, '/');
    if (parent === ancestor) break;
    tail.unshift(pathApi.basename(ancestor));
    ancestor = parent;
  }
  if (existsSync(ancestor)) {
    let real;
    try {
      real = realpathSync.native(ancestor).replace(/\\/g, '/');
    } catch {
      fail(`cannot resolve links in ${ancestor}`);
    }
    resolved = tail.length ? `${real.replace(/\/$/, '')}/${tail.join('/')}` : real;
  }
  return resolved.replace(/^([a-z]):/, (_, drive) => `${drive.toUpperCase()}:`);
};

process.stdout.write(flag === '--path' ? canonicalPath(value) : value);
