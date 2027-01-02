import { parseRightsPolicy } from './art-rights.js';
import { emblem } from './brand.js';
import { Drawing, betLabel, oddsLabel, picture, stakeLabel } from './official-pick.js';
import type { RecapPhoto } from './recap-cards.js';
import type { Card, OfficialPickView, TemplateContext } from './types.js';

/** One finished pick as a betting ticket, for the results channel (owner, 2027-01-02). */
export const RESULT_TICKET_VERSION = '1.0.0';
export type TicketResult = 'win' | 'loss' | 'push' | 'void';
export interface TicketLeg {
  selection: string;
  eventName?: string | null;
  odds: number;
  /** How the leg ended. Absent when the result was entered by hand. */
  outcome?: TicketResult | 'pending';
}
export interface TicketParlay {
  legs: readonly TicketLeg[];
  /** The price it was paid at, which is smaller than the posted one after a dropped leg. */
  odds: number;
  stakeUnits: number;
  capper: string;
}
export interface ResultTicket {
  pick: { view: OfficialPickView; photo?: RecapPhoto } | { parlay: TicketParlay };
  result: TicketResult;
  /** Units won or lost. Zero for a push and a void. */
  units: number;
  /** The day of the game, such as "Thu, Dec 17". Left out when it isn't saved. */
  date?: string;
  /** Set on the new ticket that is posted after a correction. `was` is null when that is not known. */
  correction?: { was: TicketResult | null };
}

const PAPER = '#F4F1E8',
  INK = '#141415',
  BLACK = '#0A0A0B',
  GOLD = '#C9A24B',
  DIM = '#63625C',
  PLAIN = '#3A3C42';
const COLORS: Readonly<Record<TicketResult, string>> = {
  win: '#138A4A',
  loss: '#C4353A',
  push: '#5E6068',
  void: '#5E6068',
};
const STAMPS: Readonly<Record<TicketResult, string>> = { win: 'WON', loss: 'LOST', push: 'PUSH', void: 'VOID' };
const MAX_LEGS = 12;
const WIDTH = 900;

const unitsText = (value: number): string => {
  const shown = Math.round(value * 100) / 100;
  return `${shown > 0 ? '+' : shown < 0 ? '\u2212' : ''}${Math.abs(shown).toFixed(2)}u`;
};
/** The units must say the same as the stamp. */
const agrees = ({ result, units }: ResultTicket): boolean =>
  Number.isFinite(units) && (result === 'win' ? units > 0 : result === 'loss' ? units < 0 : units === 0);

/** The ticket's two lines of name: a player, the picked team, or both teams of a game total. */
function names(p: OfficialPickView): [string, string] {
  if (p.market === 'game-total') {
    if (p.away && p.home) return [`${p.away.nickname} @`, p.home.nickname];
    const [away, home] = (p.matchup ?? '').split(' @ ');
    return away && home ? [`${away} @`, home] : ['', p.matchup ?? ''];
  }
  if (p.market !== 'player-prop' && p.team) return [p.team.city, p.team.nickname];
  if (p.market !== 'player-prop') return ['', p.name];
  const [first = '', ...rest] = p.name.trim().split(/\s+/u);
  return rest.length ? [first, rest.join(' ')] : ['', first];
}

/** Null means: this can't be said in full on a ticket, so the result goes out as text. */
export function resultTicketCard(ticket: ResultTicket, context: TemplateContext): Card | null {
  parseRightsPolicy(context?.rightsPolicy);
  const { pick, result, units, date, correction } = ticket;
  const parlay = 'parlay' in pick ? pick.parlay : null;
  const view = 'view' in pick ? pick.view : null;
  const { odds, stakeUnits, capper } = (parlay ?? view)!;
  if (!agrees(ticket) || !(stakeUnits > 0) || !Number.isFinite(odds)) return null;
  if (parlay && (parlay.legs.length < 2 || parlay.legs.length > MAX_LEGS)) return null;

  const d = new Drawing(),
    color = COLORS[result];
  let b = '',
    defs = '',
    at: number,
    what: string,
    game = '';
  if (view) {
    const { team, away, home } = view,
      photo = 'view' in pick ? pick.photo : undefined,
      [top, name] = names(view),
      bet = [betLabel(view), view.period].filter(Boolean).join(' ');
    if (!name) return null;
    game = away && home ? `${away.code} @ ${home.code}` : (view.matchup ?? '');
    at = 552;
    defs =
      `<linearGradient id="band" x1="0" x2="1"><stop offset="0" stop-color="${BLACK}"/><stop offset=".75" stop-color="${team?.color ?? PLAIN}"/></linearGradient>` +
      `<clipPath id="in"><rect x="40" y="222" width="820" height="330"/></clipPath>`;
    b += `<rect x="40" y="222" width="820" height="330" fill="url(#band)"/><g clip-path="url(#in)">`;
    if (team?.logo) b += picture(team.logo, 470, 170, 430, 0.16);
    if (photo)
      b += `<image href="${photo.full}" x="488" y="232" width="380" height="320" preserveAspectRatio="xMidYMax ${photo.framed ? 'slice' : 'meet'}"/>`;
    b += '</g>';
    if (!photo) {
      if (team) b += d.mark('logo', team, 572, 262, 250);
      else if (view.market === 'game-total' && away && home)
        b += d.mark('away', away, 540, 244, 148) + d.mark('home', home, 694, 398, 140);
      else b += `<g opacity=".3">${emblem(584, 302, 170)}</g>`;
    }
    const wide = 460;
    if (top) b += d.text('top', 76, 312, top.toUpperCase(), { size: 54, width: wide, floor: 28, weight: 600, fill: '#DADCE0' }).svg;
    b +=
      d.text('name', 74, 424, name.toUpperCase(), {
        // An accent on a capital would touch the line above.
        size: top && name.normalize('NFD') !== name ? 112 : 130,
        width: wide,
        floor: 40,
      }).svg +
      d.text('bet', 76, 500, bet.toUpperCase(), { size: 58, width: wide, floor: 26, fill: '#F3D88C' }).svg;
    what = `${view.market === 'game-total' ? game : view.market === 'player-prop' ? view.name : (team?.name ?? view.name)} ${bet}`;
  } else {
    const { legs } = parlay!;
    at = 222 + 104 + legs.length * 78 + 12;
    b +=
      `<rect x="40" y="222" width="820" height="${at - 222}" fill="${BLACK}"/>` +
      d.text('name', 74, 300, `${legs.length}-LEG PARLAY`, { size: 72, width: 740, fill: '#F3D88C' }).svg;
    for (const [i, leg] of legs.entries()) {
      const y = 326 + i * 78;
      b +=
        `<rect x="76" y="${y}" width="748" height="1" fill="#FFFFFF" opacity=".18"/>` +
        `<circle cx="96" cy="${y + 39}" r="19" fill="${leg.outcome && leg.outcome !== 'pending' ? COLORS[leg.outcome] : PLAIN}"/>` +
        (leg.outcome === 'win'
          ? `<path d="M87 ${y + 40} l6 7 l12 -15" fill="none" stroke="#FFFFFF" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`
          : leg.outcome === 'loss'
            ? `<path d="M89 ${y + 32} l14 14 m0 -14 l-14 14" stroke="#FFFFFF" stroke-width="4" stroke-linecap="round"/>`
            : leg.outcome
              ? `<path d="M88 ${y + 39} h16" stroke="#FFFFFF" stroke-width="4" stroke-linecap="round"/>`
              : d.text(`n${i}`, 96, y + 48, String(i + 1), { size: 25, anchor: 'middle' }).svg) +
        d.text(`leg${i}`, 132, y + (leg.eventName ? 39 : 51), leg.selection, { size: 36, width: 560, floor: 20 }).svg +
        (leg.eventName ? d.text(`game${i}`, 132, y + 66, leg.eventName, { size: 21, width: 560, floor: 15, weight: 600, fill: '#9A9DA4' }).svg : '') +
        d.text(`price${i}`, 824, y + 51, oddsLabel(leg.odds), { size: 36, width: 120, floor: 22, anchor: 'end' }).svg;
    }
    what = `${legs.length}-leg parlay (${legs.map((leg) => `${leg.selection}${leg.outcome ? `, ${leg.outcome === 'pending' ? 'not needed' : leg.outcome}` : ''}`).join('; ')})`;
  }

  for (const [x, label, value, width, end] of [
    [76, 'ODDS', oddsLabel(odds), 220, false],
    [310, 'STAKE', stakeLabel(stakeUnits).toUpperCase(), 210, false],
    [824, 'GAME', game.toUpperCase(), 270, true],
  ] as const)
    if (value)
      b +=
        d.text(`label-${label}`, x, at + 50, label, { size: 22, weight: 600, fill: DIM, ...(end ? { anchor: 'end' as const } : {}) }).svg +
        d.text(label.toLowerCase(), x, at + 102, value, { size: 52, width, floor: 14, fill: INK, ...(end ? { anchor: 'end' as const } : {}) }).svg;
  const first = correction?.was && correction.was !== result ? STAMPS[correction.was] : null;
  const note = correction
    ? `CORRECTION${first ? `, FIRST POSTED AS ${first}` : ''}`
    : result === 'push' || result === 'void'
      ? 'STAKE RETURNED'
      : '';
  const height = at + 398;
  b +=
    `<path d="M76 ${at + 136} H824" stroke="${INK}" stroke-width="3" stroke-dasharray="10 8"/>` +
    d.text('units', 72, at + (note ? 258 : 284), unitsText(units), { size: 130, width: 430, floor: 70, fill: color }).svg +
    (note ? d.text('note', 76, at + 314, note, { size: 28, width: 430, floor: 20, weight: 600, fill: INK }).svg : '') +
    `<g transform="rotate(-9 680 ${at + 230})"><rect x="540" y="${at + 170}" width="280" height="120" rx="14" fill="none" stroke="${color}" stroke-width="9"/>` +
    `<text x="683" y="${at + 264}" text-anchor="middle" font-family="Barlow Condensed" font-weight="700" font-size="98" letter-spacing="6" fill="${color}">${STAMPS[result]}</text></g>`;
  const head =
    d.text('brand', 142, 92, 'UNIT TALK', { size: 19, weight: 600, tracking: 0.19, fill: BLACK }).svg +
    d.text('capper', 824, 98, capper, { size: 32, width: 480, floor: 18, anchor: 'end', fill: BLACK }).svg +
    (date ? d.text('date', 76, 194, date.toUpperCase(), { size: 40, width: 440, fill: INK }).svg : '') +
    d.text('league', 824, 194, view ? view.league : 'PARLAY', { size: 28, width: 260, weight: 600, tracking: 0.14, fill: DIM, anchor: 'end' }).svg;
  if (d.cut) return null;
  const tear = Array.from({ length: 41 }, (_, i) => `l-10 ${i % 2 ? -14 : 14} l-10 ${i % 2 ? 14 : -14}`).join(' ');
  return {
    svg:
      `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}">` +
      `${context.fontCss ? `<style>${context.fontCss}</style>` : ''}<defs>${defs}</defs><rect width="${WIDTH}" height="${height}" fill="${BLACK}"/>` +
      `<path d="M40 40 H860 V${height - 46} ${tear} Z" fill="${PAPER}"/><rect x="40" y="40" width="820" height="92" fill="${GOLD}"/>` +
      `${emblem(76, 68, 34).replaceAll('#FFFFFF', BLACK)}${head}${b}</svg>`,
    width: WIDTH,
    height,
    altText:
      `${STAMPS[result]}: ${what}. ${game ? `${game}. ` : ''}Odds ${oddsLabel(odds)}, stake ${stakeLabel(stakeUnits)}, ${unitsText(units)}. ${date ? `${date}. ` : ''}${capper}.${correction ? ` Correction${first ? `, first posted as ${first.toLowerCase()}` : ''}.` : ''}`.slice(0, 1024),
    rightsPolicy: context.rightsPolicy,
    assets: [],
    boxes: d.boxes,
    templateId: 'result-ticket',
    templateVersion: RESULT_TICKET_VERSION,
  };
}
