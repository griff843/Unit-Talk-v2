import { appendFileSync } from 'node:fs';

/**
 * What a QA run covered, kept apart from whether it passed. A flow whose
 * prerequisites were missing tested nothing, so it must never read as a pass.
 */
export type FlowOutcome = 'pass' | 'review' | 'not_run' | 'fail';

export interface FlowReport {
  surface: string;
  flow: string;
  outcome: FlowOutcome;
  reason: string;
}

export const EXIT_PASS = 0;
export const EXIT_REVIEW_OR_NOT_RUN = 1;
export const EXIT_FAIL = 2;
export const EXIT_REQUIRED_NOT_RUN = 3;

const LABEL: Record<FlowOutcome, string> = {
  pass: 'Passed',
  review: 'Ran, needs review',
  not_run: 'NOT TESTED',
  fail: 'Failed',
};

export function parseRequiredSurfaces(value: string | boolean | undefined): string[] {
  if (value === undefined) return [];
  const surfaces = typeof value === 'string'
    ? value.split(',').map((item) => item.trim()).filter(Boolean)
    : [];
  if (surfaces.length === 0 || surfaces.some((item) => item.startsWith('--'))) {
    throw new Error('--require-run needs a comma-separated list of surfaces, for example --require-run smart_form.');
  }
  return surfaces;
}

/** A real failure wins over a flow that could not run. */
export function resolveExitCode(reports: readonly FlowReport[], requiredSurfaces: readonly string[]): number {
  if (reports.some((report) => report.outcome === 'fail')) return EXIT_FAIL;
  if (reports.some((report) => report.outcome === 'not_run' && requiredSurfaces.includes(report.surface))) {
    return EXIT_REQUIRED_NOT_RUN;
  }
  if (reports.some((report) => report.outcome !== 'pass')) return EXIT_REVIEW_OR_NOT_RUN;
  return EXIT_PASS;
}

export function renderSummary(reports: readonly FlowReport[]): string {
  const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
  return [
    '## Browser QA coverage',
    '',
    '| Surface | Flow | Result | Why |',
    '| --- | --- | --- | --- |',
    ...reports.map((report) => (
      `| ${report.surface} | ${report.flow} | ${LABEL[report.outcome]} | ${cell(report.reason)} |`
    )),
    '',
  ].join('\n');
}

export function renderAnnotations(reports: readonly FlowReport[], requiredSurfaces: readonly string[]): string[] {
  const escape = (text: string) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  return reports
    .filter((report) => report.outcome !== 'pass')
    .map((report) => {
      const blocking = report.outcome === 'fail' ||
        (report.outcome === 'not_run' && requiredSurfaces.includes(report.surface));
      return `::${blocking ? 'error' : 'warning'} title=${report.surface} ${report.flow}: ${LABEL[report.outcome]}::${escape(report.reason)}`;
    });
}

export function publishCoverage(
  reports: readonly FlowReport[],
  requiredSurfaces: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): void {
  console.log('Coverage:');
  for (const report of reports) {
    console.log(`  ${LABEL[report.outcome]}: ${report.surface}/${report.flow} - ${report.reason}`);
  }
  if (env['GITHUB_ACTIONS'] === 'true') {
    for (const line of renderAnnotations(reports, requiredSurfaces)) console.log(line);
  }
  if (env['GITHUB_STEP_SUMMARY']) {
    appendFileSync(env['GITHUB_STEP_SUMMARY'], `${renderSummary(reports)}\n`, 'utf-8');
  }
}
