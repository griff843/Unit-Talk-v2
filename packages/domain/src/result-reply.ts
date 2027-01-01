import { betMarketLabel, type PresentationLeg } from './discord-presentation.js';
import type { SettledPickResult } from './pick-notice.js';

/** The mark shows win or loss by shape as well as colour. */
export const RESULT_MARKS: Readonly<Record<SettledPickResult, string>> = {
  win: '✅',
  loss: '❌',
  push: '➖',
  void: '⚪',
};
/** The bot's own badges, by emoji name. Without them the plain marks are used. */
export const RESULT_BADGES: Readonly<Record<SettledPickResult, string>> = {
  win: 'ut_win',
  loss: 'ut_loss',
  push: 'ut_push',
  void: 'ut_void',
};
const MARKS: Readonly<Record<string, string>> = RESULT_MARKS;
/** Discord allows 2,000 characters. This leaves room for the first line. */
const LEGS_MAX = 1600;

export interface ResultReplyInput {
  market: string;
  selection: string;
  result: SettledPickResult;
  profitLossUnits: number;
  /** The legs of a parlay with how each ended. */
  legs?: readonly PresentationLeg[] | undefined;
  /** Set when members were told another result before. `was` is null when that one can't be read. */
  correction?: { was: SettledPickResult | null } | undefined;
}

/**
 * How a pick ended, in one line, for a correction or a pick that can't be marked. It is a reply to
 * the pick's own post, which shows the odds, stake and capper. A parlay adds one small line for each leg.
 */
export function buildResultReply(input: ResultReplyInput): string {
  const legs = input.legs ?? [];
  const outcome = `${MARKS[input.result]} **${input.result.toUpperCase()}** ${unitsText(input.profitLossUnits)}`;
  const bet = legs.length > 0 ? `${legs.length}-leg parlay` : betText(input.market, input.selection);
  const was = input.correction?.was;
  const correction = input.correction
    ? `✏️ **CORRECTION** ${was ? `Posted as ${was.toUpperCase()}, now` : 'Now'} `
    : '';
  return [`${correction}${outcome} · ${bet}`, ...legs.map((leg) => legText(leg, legs.length))].join('\n').slice(0, 2000);
}

function unitsText(value: number): string {
  // Adding zero turns a negative zero into a plain one.
  const rounded = Math.round(value * 100) / 100 + 0;
  return `${rounded > 0 ? '+' : ''}${rounded} ${Math.abs(rounded) === 1 ? 'unit' : 'units'}`;
}

/** `Thunder moneyline`, `O 208.5 game total`, but only `Rockets -5.5` for a spread. */
function betText(market: string, selection: string): string {
  const bet = selection.trim();
  const label = betMarketLabel(market, bet);
  const said =
    !label ||
    (label === 'moneyline' && /\b(ml|moneyline)$/iu.test(bet)) ||
    (label === 'spread' && /[+-]\d/u.test(bet)) ||
    bet.toLowerCase().includes(label);
  return said ? bet : `${bet} ${label}`;
}

function legText(leg: PresentationLeg, count: number): string {
  const room = Math.floor(LEGS_MAX / count) - 20;
  const selection = leg.selection.trim();
  const shown = selection.length > room ? `${selection.slice(0, room - 1)}…` : selection;
  const note =
    leg.outcome === 'push' || leg.outcome === 'void'
      ? ` (${leg.outcome})`
      : leg.outcome === 'pending'
        ? ' (not needed)'
        : '';
  // `-#` is Discord's small text.
  return `-# ${MARKS[leg.outcome ?? ''] ?? '▫️'} ${shown}${note}`;
}
