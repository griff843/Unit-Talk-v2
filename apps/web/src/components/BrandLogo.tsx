/**
 * The approved Unit Talk identity (Griff, 2026-12-12): the two-path UT emblem from
 * apps/smart-form/app/submit/components/BrandLogo.tsx, with "UNIT TALK" set in type beside it.
 * The emblem paths must stay identical to the Smart Form source (site-config.test.ts checks it).
 * The logo is inline SVG, so `priority` (kept for callers) has nothing to preload.
 */
const EMBLEM_PATHS = [
  'M18 20h42c57 0 92 39 92 95v176c0 45 23 70 63 70h84V210h86v272H202C85 482 18 412 18 299V20Z',
  'M241 20h481v126H585v210c0 79-54 126-139 126V146H241V20Z',
] as const;

function Emblem() {
  return (
    <svg viewBox="0 0 740 500" fill="none" aria-hidden="true" focusable="false">
      {EMBLEM_PATHS.map((d) => (
        <path key={d} fill="currentColor" d={d} />
      ))}
    </svg>
  );
}

export function BrandLogo({
  className = '',
  compact = false,
}: {
  className?: string;
  compact?: boolean;
  priority?: boolean;
}) {
  if (compact) {
    return (
      <span
        role="img"
        aria-label="Unit Talk"
        className={`ut-brand-emblem ${className}`.trim()}
      >
        <Emblem />
      </span>
    );
  }
  return (
    <span
      role="img"
      aria-label="Unit Talk"
      className={`ut-brand-lockup ${className}`.trim()}
    >
      <Emblem />
      <span className="ut-brand-wordmark" aria-hidden="true">
        UNIT TALK
      </span>
    </span>
  );
}
