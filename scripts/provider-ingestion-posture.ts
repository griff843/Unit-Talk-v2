/**
 * WORK-2026120603 — the declared provider-ingestion posture, as monitors read it.
 *
 * Provider ingestion is intentionally PARKED (Griff standing hold). While it is,
 * every freshness monitor that measures provider data (ingestor cycle, offers,
 * results, grading input) reads "stale" for a reason that is not a fault. Before
 * this module those monitors could only say CRITICAL, so a parked system and a
 * broken one rendered the same red run and real faults hid in the noise.
 *
 * The posture is a DECLARATION, supplied by the `PROVIDER_INGESTION_POSTURE`
 * repository variable. It never changes what runs: it only changes how a
 * monitor labels staleness it observes. The rules every caller must hold:
 *
 *   - Unset or empty means `active`, which is today's behaviour: staleness is a
 *     fault. Nothing is relabelled unless the posture is explicitly declared.
 *   - Any other value is refused. A typo must not silently relabel alarms.
 *   - `parked` turns provider staleness into a distinct PARKED verdict, never OK.
 *     Fresh provider data while parked is a contradiction and stays CRITICAL,
 *     because it means ingestion is running against the declared containment.
 *   - Checks that do not depend on provider ingestion are never relabelled.
 *
 * Pure: no I/O, so tests and both monitors share one definition.
 */
export const PROVIDER_INGESTION_POSTURE_ENV = 'PROVIDER_INGESTION_POSTURE';

export type ProviderIngestionPosture = 'active' | 'parked';

export function resolveProviderIngestionPosture(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ProviderIngestionPosture {
  const raw = (env[PROVIDER_INGESTION_POSTURE_ENV] ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'active') return 'active';
  if (raw === 'parked') return 'parked';
  throw new Error(
    `${PROVIDER_INGESTION_POSTURE_ENV} must be 'parked', 'active' or unset, got ` +
      `${JSON.stringify(env[PROVIDER_INGESTION_POSTURE_ENV])}`,
  );
}

/** A GitHub Actions annotation that keeps a PARKED verdict visible on a passing run. */
export function parkedAnnotation(monitor: string, detail: string): string {
  return (
    `::warning title=${monitor}: provider ingestion PARKED::${detail} ` +
    `This is the declared ${PROVIDER_INGESTION_POSTURE_ENV}=parked posture, not a health signal; ` +
    'checks independent of ingestion are still enforced.'
  );
}
