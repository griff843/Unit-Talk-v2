#!/usr/bin/env tsx
/**
 * Experience QA Agent CLI
 *
 * Usage:
 *   pnpm qa:experience --product unit-talk --surface command_center --persona operator --flow daily_ops
 *   pnpm qa:experience --surface smart_form --persona operator --flow submit_pick --mode observe
 *   pnpm qa:experience --surface discord --persona free_user --flow access_check
 *   pnpm qa:experience --regression
 */

import { resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

import type { CLIOptions, Environment, RunMode } from './core/types.js';
import { getPersona } from './personas/index.js';
import { getAdapter } from './adapters/registry.js';
import { runSkill } from './runner.js';
import { writeArtifact } from './core/artifact-writer.js';
import { writeIssueReport } from './core/issue-reporter.js';
import { QALedger } from './core/ledger.js';
import { getChangedSurfaces, runChangedSurfaces } from './regression/run-changed-surfaces.js';
import { seedAuthState } from './core/auth-state.js';
import {
  parseRequiredSurfaces,
  publishCoverage,
  resolveExitCode,
  type FlowOutcome,
  type FlowReport,
} from './core/coverage.js';
import { startSmartFormFixture } from './fixtures/smart-form.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const AGENT_ROOT = resolve(__dirname, '..');

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { args['help'] = true; }
    else if (arg === '--dry-run') { args['dryRun'] = true; }
    else if (arg === '--regression') { args['regression'] = true; }
    else if (arg === '--changed-only') { args['changedOnly'] = true; }
    else if (arg === '--skip-preflight') { args['skipPreflight'] = true; }
    else if (arg === '--force') { args['force'] = true; }
    else if (arg === '--fixture') { args['fixture'] = true; }
    else if (arg?.startsWith('--')) {
      const key = arg.slice(2).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      args[key] = argv[i + 1] ?? true;
      i++;
    }
  }
  return args;
}

function printHelp(): void {
  console.log(`
Experience QA Agent

USAGE
  pnpm qa:experience [options]

OPTIONS
  --product <id>     Product to test (default: unit-talk)
  --surface <id>     Surface: command_center | smart_form | discord
  --persona <id>     Persona: free_user | trial_user | vip_user | vip_plus_user | operator | admin
  --flow <id>        Flow/skill: daily_ops | submit_pick | access_check | pick_delivery
  --mode <mode>      observe (default) | fast
  --env <env>        local (default) | staging | production
  --output <dir>     Artifacts output dir (default: ./artifacts)
  --regression       Run all skills affected by changed files since main
  --changed-only     Run only mapped surfaces changed since main
  --skip-preflight   Skip API/service preflight checks
  --force            Continue browser automation after failed required preflights
  --fixture          Start Smart Form with a synthetic operator and an in-memory API, then stop them
  --require-run <s>  Exit 3 if any of these comma-separated surfaces could not be tested
  --dry-run          Parse and validate options without running browser
  --help             Show this help

EXAMPLES
  pnpm qa:experience --surface command_center --persona operator --flow daily_ops
  pnpm qa:experience --surface smart_form --persona operator --flow submit_pick --mode observe
  pnpm qa:experience --surface discord --persona free_user --flow access_check
  pnpm qa:experience --regression
  pnpm qa:experience --mode fast --changed-only
  pnpm qa:experience --surface smart_form --persona operator --flow submit_pick --mode fast --fixture
  pnpm qa:experience auth --product unit-talk --persona capper
  pnpm qa:auth --product unit-talk --persona operator
`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0] === 'auth' ? 'auth' : 'run';
  const raw = parseArgs(command === 'auth' ? argv.slice(1) : argv);

  if (raw['help']) { printHelp(); process.exit(0); }

  if (command === 'auth') {
    const product = (raw['product'] as string | undefined) ?? 'unit-talk';
    const persona = (raw['persona'] as string | undefined) ?? 'operator';
    const env = (raw['env'] as Environment | undefined) ?? 'local';
    const adapter = getAdapter(product);
    const surfaceId = persona === 'operator' || persona === 'admin' ? 'command_center' : 'smart_form';
    const surface = adapter.config.surfaces[surfaceId];
    if (!surface) throw new Error(`Surface "${surfaceId}" not found for product "${product}"`);
    const baseUrl = surface.baseUrls[env];
    const loginUrl = surfaceId === 'smart_form' ? `${baseUrl}/login` : baseUrl;
    const path = await seedAuthState({ product, persona, loginUrl, successUrl: baseUrl });
    console.log(`Saved storage state: ${path}`);
    process.exit(0);
  }

  const artifactsDir = resolve(AGENT_ROOT, (raw['outputDir'] as string | undefined) ?? 'artifacts');
  const ledgerDir = resolve(AGENT_ROOT, 'ledger');

  await mkdir(artifactsDir, { recursive: true });
  await mkdir(ledgerDir, { recursive: true });

  const ledger = new QALedger(ledgerDir);
  const requiredSurfaces = parseRequiredSurfaces(raw['requireRun']);

  if (raw['changedOnly']) {
    const targets = runChangedSurfaces();
    if (targets.length === 0) {
      console.log('no mapped surfaces changed, skipping QA');
      process.exit(0);
    }
    console.log(`\n[changed-only] Running ${targets.length} affected surface(s)...\n`);
    const exitCode = await runTargets(targets, raw, artifactsDir, ledger, requiredSurfaces);
    process.exit(exitCode);
  }

  if (raw['regression']) {
    const targets = getChangedSurfaces();
    if (targets.length === 0) { console.log('No changed surfaces detected.'); process.exit(0); }
    console.log(`\n[regression] Running ${targets.length} affected surface(s)...\n`);
    const exitCode = await runTargets(targets, raw, artifactsDir, ledger, requiredSurfaces);
    process.exit(exitCode);
    return;
  }

  const opts: CLIOptions = {
    product: (raw['product'] as string | undefined) ?? 'unit-talk',
    surface: raw['surface'] as string,
    persona: raw['persona'] as string,
    flow: raw['flow'] as string,
    mode: (raw['mode'] as RunMode | undefined) ?? 'observe',
    env: (raw['env'] as Environment | undefined) ?? 'local',
    outputDir: artifactsDir,
    dryRun: (raw['dryRun'] as boolean | undefined) ?? false,
    skipPreflight: (raw['skipPreflight'] as boolean | undefined) ?? false,
    force: (raw['force'] as boolean | undefined) ?? false,
  };

  if (!opts.surface || !opts.persona || !opts.flow) {
    console.error('\nError: --surface, --persona, and --flow are required.\n');
    printHelp();
    process.exit(1);
  }

  const report = await withFixture(raw, [opts], () => runOne({ ...opts, ledger }));
  if (!opts.dryRun) publishCoverage([report], requiredSurfaces);
  process.exit(resolveExitCode([report], requiredSurfaces));
}

async function runTargets(
  targets: Array<{ product: string; surface: string; persona: string; flow: string }>,
  raw: Record<string, string | boolean>,
  artifactsDir: string,
  ledger: QALedger,
  requiredSurfaces: readonly string[],
): Promise<number> {
  const reports: FlowReport[] = [];
  await withFixture(raw, targets, async () => {
    for (const t of targets) {
      reports.push(await runOne({
        product: t.product, surface: t.surface, persona: t.persona, flow: t.flow,
        mode: (raw['mode'] as RunMode | undefined) ?? 'fast',
        env: (raw['env'] as Environment | undefined) ?? 'local',
        outputDir: artifactsDir,
        dryRun: (raw['dryRun'] as boolean) ?? false,
        skipPreflight: (raw['skipPreflight'] as boolean) ?? false,
        force: (raw['force'] as boolean) ?? false,
        ledger,
      }));
    }
  });
  if (!raw['dryRun']) publishCoverage(reports, requiredSurfaces);
  return resolveExitCode(reports, requiredSurfaces);
}

async function withFixture<T>(
  raw: Record<string, string | boolean>,
  targets: ReadonlyArray<{ surface: string }>,
  run: () => Promise<T>,
): Promise<T> {
  if (!raw['fixture'] || raw['dryRun'] || !targets.some((target) => target.surface === 'smart_form')) return run();
  const env = raw['env'] ?? 'local';
  if (env !== 'local') throw new Error(`--fixture only works with --env local, not ${String(env)}.`);
  console.log('[fixture] Starting Smart Form and an in-memory API with a synthetic operator...');
  let fixture;
  try {
    fixture = await startSmartFormFixture();
  } catch (error) {
    throw new Error(`Smart Form was NOT TESTED because its fixture did not start. ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return await run();
  } finally {
    await fixture.stop();
  }
}

async function runOne(opts: CLIOptions & { ledger: QALedger }): Promise<FlowReport> {
  const { product, surface, persona: personaId, flow, mode, env, dryRun, ledger, outputDir } = opts;
  const report = (outcome: FlowOutcome, reason: string): FlowReport => ({ surface, flow, outcome, reason });

  console.log(`\n${'─'.repeat(60)}`);
  console.log(`  Product:  ${product}`);
  console.log(`  Surface:  ${surface}`);
  console.log(`  Persona:  ${personaId}`);
  console.log(`  Flow:     ${flow}`);
  console.log(`  Mode:     ${mode}`);
  console.log(`  Env:      ${env}`);
  console.log(`${'─'.repeat(60)}\n`);

  const adapter = getAdapter(product);
  const persona = getPersona(personaId);
  const skill = adapter.getSkill(surface, flow);

  if (!skill) {
    console.error(`No skill found for surface="${surface}" flow="${flow}" in product="${product}"`);
    return report('fail', 'No such flow.');
  }

  if (!skill.supportedPersonas.includes(personaId)) {
    console.warn(`Warning: persona "${personaId}" not in supportedPersonas for "${skill.id}". Supported: ${skill.supportedPersonas.join(', ')}`);
  }

  if (dryRun) {
    console.log('[dry-run] Validation passed. Would run:', skill.id);
    return report('pass', 'Dry run only. Nothing was tested.');
  }

  const runDir = resolve(outputDir, `${product}-${surface}-${flow}-${personaId}`);
  console.log(`Running: ${skill.description}\n`);

  const result = await runSkill({
    skill,
    persona,
    adapter,
    env,
    mode,
    artifactsBaseDir: runDir,
    skipPreflight: opts.skipPreflight,
    force: opts.force,
  });

  const finalRunDir = resolve(runDir, result.runId);
  const { json: jsonPath, md: mdPath } = await writeArtifact(result, finalRunDir);
  const issuePath = await writeIssueReport(result, finalRunDir);
  const { isRegression } = await ledger.record(result);

  const statusLine =
    result.status === 'PASS' ? `\x1b[32m✓ PASS\x1b[0m`
    : result.status === 'FAIL' || result.status === 'ERROR'
      ? `\x1b[31m✗ ${result.status}\x1b[0m${result.severity ? ` (${result.severity})` : ''}`
      : `\x1b[33m⚠ ${result.status}\x1b[0m`;

  console.log(`\nResult: ${statusLine}`);
  console.log(`Duration: ${result.durationMs}ms`);
  console.log(`Artifact: ${jsonPath}`);
  console.log(`Report:   ${mdPath}`);
  if (issuePath) console.log(`Issue:    ${issuePath}`);
  if (isRegression) console.log(`\x1b[31m⚠ REGRESSION DETECTED: this flow was previously passing\x1b[0m`);

  if (result.uxFriction.length > 0) {
    console.log('\nUX Friction:');
    result.uxFriction.forEach((f) => console.log(`  • ${f}`));
  }

  if (result.consoleErrors.length > 0) {
    console.log('\nConsole Errors:');
    result.consoleErrors.slice(0, 5).forEach((e) => console.log(`  ! ${e.split('\n')[0]}`));
    if (result.consoleErrors.length > 5) console.log(`  ... and ${result.consoleErrors.length - 5} more (see artifact)`);
  }

  console.log('');
  if (result.status === 'PASS') return report('pass', result.verdictReason);
  if (result.status === 'SKIP') return report('not_run', result.verdictReason);
  if (result.status === 'NEEDS_REVIEW') return report('review', result.verdictReason);
  return report('fail', result.verdictReason);
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error('\nFatal error:', message);
  if (process.env['GITHUB_ACTIONS'] === 'true') {
    console.log(`::error title=Browser QA did not finish::${message.replace(/%/g, '%25').replace(/\r?\n/g, '%0A')}`);
  }
  process.exit(2);
});
