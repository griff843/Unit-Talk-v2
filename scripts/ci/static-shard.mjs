#!/usr/bin/env node
/**
 * WORK-2026122307: run one part of `pnpm verify:static`, so pull requests can run the parts
 * on separate runners. Pushes to main and local runs still use `pnpm verify:static` whole.
 *
 * The parts are read from package.json on every run. A command added to `verify:static` or
 * `test` lands in `checks` unless SHARDS names it, so none can be left out.
 *
 * Usage: node scripts/ci/static-shard.mjs <checks|apps|ops> [--list]
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The long test groups that get their own runner. `checks` runs everything else. */
export const SHARDS = { apps: 'pnpm test:apps', ops: 'pnpm test:ops' };
/** Tests import compiled packages, so each test runner builds first, as `verify:static` does. */
export const BUILD = 'pnpm build';

/** Split an `a && b` script. Any other shell operator is refused, because splitting could change its meaning. */
export function commandsOf(scripts, name) {
  const script = scripts?.[name];
  if (!script) throw new Error(`package.json has no "${name}" script`);
  const commands = script.split('&&').map((command) => command.trim());
  for (const command of commands) {
    if (!command || /[;|&`$()<>\\\n]/u.test(command)) {
      throw new Error(`"${name}" is not a plain list of commands joined by &&: ${command || '(empty)'}`);
    }
  }
  return commands;
}

/** Every command of `verify:static` in order, with `pnpm test` replaced by its own commands. */
export function staticCommands(scripts) {
  return commandsOf(scripts, 'verify:static').flatMap((command) =>
    command === 'pnpm test' ? commandsOf(scripts, 'test') : [command]);
}

export function shardCommands(scripts, shard) {
  const all = staticCommands(scripts);
  const named = Object.values(SHARDS);
  for (const command of [BUILD, ...named]) {
    const count = all.filter((candidate) => candidate === command).length;
    if (count !== 1) throw new Error(`expected "${command}" once in verify:static, found ${count}`);
  }
  if (shard === 'checks') return all.filter((command) => !named.includes(command));
  if (!Object.hasOwn(SHARDS, shard)) throw new Error(`unknown shard "${shard}"`);
  return [BUILD, SHARDS[shard]];
}

function main([shard, option]) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const { scripts } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  for (const command of shardCommands(scripts, shard)) {
    if (option === '--list') {
      console.log(command);
      continue;
    }
    console.log(`[static-shard ${shard}] ${command}`);
    const started = Date.now();
    // `pnpm exec` puts node_modules/.bin on the path, as `pnpm run` does for the whole script.
    const line = command.startsWith('pnpm ') ? command : `pnpm exec ${command}`;
    const { status, error } = spawnSync(line, { cwd: root, shell: true, stdio: 'inherit' });
    if (error) throw error;
    console.log(`[static-shard ${shard}] exit ${status} after ${Math.round((Date.now() - started) / 1000)}s: ${command}`);
    if (status !== 0) process.exit(status ?? 1);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
