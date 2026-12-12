import fs from 'node:fs';
import path from 'node:path';
import { withRegistryLock } from '../../.agent-os/vendor/registry-lock.js';
import type { MergeLockResult } from './merge-mutex.js';

const REGISTRIES_FILE = 'registries.json';
const ADMISSION_FENCE = '.local-admission-closed';

function exists(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function registriesFor(lockPath: string, guardDir: string): string[] {
  const binding = path.join(guardDir, REGISTRIES_FILE);
  if (!exists(binding)) return [path.join(path.dirname(lockPath), 'leases')];

  const paths: unknown = JSON.parse(fs.readFileSync(binding, 'utf8'));
  if (!Array.isArray(paths) || paths.length === 0 || !paths.every(
    (entry): entry is string => typeof entry === 'string' && path.isAbsolute(entry),
  )) {
    throw new Error(`Invalid merge mutex registry binding at ${binding}`);
  }
  for (const registry of paths) {
    if (!fs.statSync(registry).isDirectory()) {
      throw new Error(`Bound merge mutex registry is not a directory: ${registry}`);
    }
  }
  return paths;
}

/** Pair with the vendored writer's handover guard around the check and mutation. */
export function withMergeHandoverGuard(
  lockPath: string,
  operation: 'hold' | 'release',
  mutate: () => MergeLockResult,
): MergeLockResult {
  const resolved = path.resolve(lockPath);
  const guardDir = `${resolved}.guard`;
  let mutating = false;
  try {
    return withRegistryLock(guardDir, () => {
      if (operation === 'hold') {
        for (const registry of registriesFor(resolved, guardDir)) {
          if (exists(path.join(registry, ADMISSION_FENCE))) {
            return {
              ok: false,
              code: 'merge_lock_admission_closed',
              message: `Local merge admission is fenced at ${registry}`,
            };
          }
        }
      }
      mutating = true;
      return mutate();
    });
  } catch (error) {
    if (mutating) throw error;
    return {
      ok: false,
      code: 'merge_lock_admission_closed',
      message: `Cannot verify merge handover state: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
