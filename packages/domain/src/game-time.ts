/** How a game's start is written. Every picture uses US Eastern time, because a picture can't adapt. */

const EASTERN = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

/** A start with its own time zone. Without one, the time could be hours off. */
function readStart(iso: unknown): number | null {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:?\d{2})$/u.test(iso.trim())) return null;
  const at = Date.parse(iso.trim());
  return Number.isNaN(at) ? null : at;
}

/** `Fri, Jan 2 · 7:30 PM ET`, or null when the start is missing or unclear. */
export function gameTimeLabel(iso: unknown): string | null {
  const at = readStart(iso);
  if (at === null) return null;
  const part = Object.fromEntries(EASTERN.formatToParts(at).map(({ type, value }) => [type, value]));
  return `${part['weekday']}, ${part['month']} ${part['day']} · ${part['hour']}:${part['minute']} ${part['dayPeriod']} ET`;
}

/** Discord's own time tag, which each member sees in their own time zone. `F` names the weekday too. */
export function discordGameTime(iso: unknown, style: 'f' | 'F' = 'f'): string | null {
  const at = readStart(iso);
  return at === null ? null : `<t:${Math.floor(at / 1000)}:${style}>`;
}
