import type { Result, ResultRow } from './results';

export const RESULT_LABELS: Record<Result, string> = {
  win: 'Win',
  loss: 'Loss',
  push: 'Push',
  void: 'Void',
};

export function formatUnits(value: number | null): string {
  if (value === null) return '—';
  const rounded = Math.round(value * 100) / 100;
  if (rounded === 0) return '0u';
  return `${rounded > 0 ? '+' : '−'}${Math.abs(rounded)}u`;
}
export function formatPercent(value: number | null): string {
  if (value === null) return '—';
  const text = Math.abs(value).toFixed(1);
  if (text === '0.0') return '0%';
  return `${value > 0 ? '+' : '−'}${text}%`;
}
export function formatOdds(odds: number | null): string {
  if (odds === null) return '—';
  return odds > 0 ? `+${odds}` : `−${Math.abs(odds)}`;
}
export function formatRecord(record: {
  wins: number;
  losses: number;
  pushes: number;
}): string {
  return `${record.wins}-${record.losses}-${record.pushes}`;
}

/** Said wherever units or ROI are shown, so a part total never passes for the whole. */
export function withoutUnitsNote(count: number): string {
  return `Units and ROI leave out ${count} pick${count === 1 ? '' : 's'} without a clear posted price.`;
}

const zone = { timeZone: 'America/New_York' } as const;
export function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', {
    ...zone,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}
export function formatTime(iso: string): string {
  const time = new Date(iso).toLocaleString('en-US', {
    ...zone,
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  return `${time} ET`;
}

const MARKETS: Record<string, string> = {
  moneyline: 'Moneyline',
  spread: 'Spread',
  total: 'Game total',
  'game total': 'Game total',
  'team total': 'Team total',
};

/** `player_points_ou` becomes "Player points". An unknown market is shown in its own words. */
export function formatMarket(market: string): string {
  const words = market
    .toLowerCase()
    .replace(/-all-game(?=-|$)/, '')
    .replace(/[_-]ou$/, '')
    .replace(/[._-]+/g, ' ')
    .trim();
  const isProp = /-all-game-ou$/i.test(market);
  const name = MARKETS[words] ?? (isProp ? `player ${words}` : words);
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** Adds the posted line when the selection leaves it out, and spells out over and under. */
export function formatSelection(row: {
  market: string;
  selection: string;
  line: number | null;
}): string {
  const { market, selection, line } = row;
  const numbers = selection.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  const isSpread = /spread/i.test(market);
  const full =
    line === null ||
    /moneyline/i.test(market) ||
    numbers.includes(Math.abs(line))
      ? selection
      : `${selection} ${isSpread && line > 0 ? '+' : ''}${line}`;
  return full.replace(/(^|\s)([OU])(?=\s\d)/g, (_, before, side) =>
    `${before}${side === 'O' ? 'Over' : 'Under'}`,
  );
}

export function rowNote(row: ResultRow): string | null {
  const notes = [
    row.corrected
      ? row.previousResult
        ? `Corrected, was ${RESULT_LABELS[row.previousResult].toLowerCase()}`
        : 'Corrected'
      : null,
    row.changedAfterPosting
      ? 'Changed after posting, so no units are counted'
      : row.profitLossUnits === null
        ? 'Posted without a full price, so no units are counted'
        : null,
  ].filter(Boolean);
  return notes.length > 0 ? notes.join('. ') : null;
}
