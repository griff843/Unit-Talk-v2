import sharp from 'sharp';
import { parseRightsPolicy } from './art-rights.js';
import type { CachedArt } from './asset.js';
import { emblem } from './brand.js';
import {
  betLabel,
  Drawing,
  glow,
  oddsLabel,
  officialPickCard,
  picture,
  preparePhoto,
  stakeLabel,
} from './official-pick.js';
import type { Card, OfficialPickView, TemplateContext } from './types.js';
/** WORK-2026121592: the recap cards in the pick card's look. */
export const RECAP_CARD_VERSION = '1.5.0';
export const PICKS_PER_RECAP_CARD = 10;
export const CAPPERS_PER_SUMMARY = 12;
export const IMAGES_PER_RECAP = 10;

export type RecapCardPeriod = 'daily' | 'weekly' | 'monthly';
/** One settled pick. Units are never rounded before they are added up. */
export interface RecapCardResult {
  result: 'win' | 'loss' | 'push';
  units: number;
  stakeUnits: number;
}
export interface RecapCardRow extends RecapCardResult {
  view: OfficialPickView;
  /** The prop player's confirmed photo. Without one the row shows the team logo. */
  photo?: RecapPhoto;
}
/** One player's photo, cut twice: the head for a row, and the whole picture for the background. */
export interface RecapPhoto {
  head: string;
  full: string;
  /** True when the photo has a solid background, so it can't stand free behind the text. */
  framed: boolean;
}
/** The best winning play, drawn faded behind the figures: the player, or else the team's logo. */
export type RecapBackdrop = Pick<RecapCardRow, 'view' | 'photo'>;
const HEAD_SIDE = 136;
/** Cuts a confirmed photo for a recap card. Null means: show the team logo. */
export async function prepareRecapPhoto(
  art: CachedArt | undefined,
  participantId: string,
  context: TemplateContext,
): Promise<RecapPhoto | null> {
  const photo = await preparePhoto(art, participantId, context);
  if (!photo) return null;
  try {
    const bytes = Buffer.from(
      photo.dataUri.slice(photo.dataUri.indexOf(',') + 1),
      'base64',
    );
    const { width = 0, height = 0 } = await sharp(bytes).metadata();
    // The head is in the upper middle of a league photo, above the shoulders.
    const side = Math.min(width, Math.round(height * 0.84));
    const head = await sharp(bytes)
      .extract({
        left: Math.floor((width - side) / 2),
        top: 0,
        width: side,
        height: side,
      })
      .resize(HEAD_SIDE, HEAD_SIDE)
      .png()
      .toBuffer();
    return {
      head: `data:image/png;base64,${head.toString('base64')}`,
      full: photo.dataUri,
      framed: photo.framed,
    };
  } catch {
    return null;
  }
}
export interface RecapCardHead {
  period: RecapCardPeriod;
  /** Such as "Wed, Dec 16" or "Dec 7-13". */
  date: string;
}
export interface RecapCardTotals {
  wins: number;
  losses: number;
  pushes: number;
  record: string;
  netUnits: number;
  riskedUnits: number;
  roiPercent: number;
}
const GOLD = '#C9A24B',
  MUTE = '#9A9DA4',
  SOFT = '#DADCE0',
  DATE = '#C9CBD0',
  BLACK = '#0A0A0B';
const RESULT_COLORS = {
  win: '#34D27B',
  loss: '#FF5A5F',
  push: '#C9CBD0',
} as const;
const ROW_STEP = 86;

const round = (value: number): number => {
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
};
const sign = (value: number): string =>
  value > 0 ? '+' : value < 0 ? '\u2212' : '';
const unitsText = (value: number): string => {
  const shown = round(value);
  return `${sign(shown)}${Math.abs(shown)} ${Math.abs(shown) === 1 ? 'UNIT' : 'UNITS'}`;
};
const shortUnits = (value: number): string => {
  const shown = round(value);
  return `${sign(shown)}${Math.abs(shown)}u`;
};
const roiText = (value: number): string => {
  const shown = round(value);
  return `${sign(shown)}${Math.abs(shown).toFixed(2)}%`;
};
/** Always two decimals, where figures stand in a column. */
const columnUnits = (value: number): string => {
  const shown = round(value);
  return `${sign(shown)}${Math.abs(shown).toFixed(2)}u`;
};
const unitsColor = (value: number): string => {
  const shown = round(value);
  return RESULT_COLORS[shown > 0 ? 'win' : shown < 0 ? 'loss' : 'push'];
};

export function recapTotals(rows: readonly RecapCardResult[]): RecapCardTotals {
  const count = (result: RecapCardResult['result']): number =>
    rows.filter((row) => row.result === result).length;
  const netUnits = rows.reduce((sum, row) => sum + row.units, 0),
    riskedUnits = rows.reduce((sum, row) => sum + row.stakeUnits, 0);
  const wins = count('win'),
    losses = count('loss'),
    pushes = count('push');
  return {
    wins,
    losses,
    pushes,
    record: `${wins}-${losses}${pushes ? `-${pushes}` : ''}`,
    netUnits,
    riskedUnits,
    roiPercent: riskedUnits > 0 ? (netUnits / riskedUnits) * 100 : 0,
  };
}

const title = (period: RecapCardPeriod): string =>
  `${period.toUpperCase()} RECAP`;
const spoken = (t: RecapCardTotals): string =>
  `${t.record}, ${shortUnits(t.netUnits)}, ROI ${roiText(t.roiPercent)}`;
/** Discord takes at most 1,024 characters for an image description. */
function altText(head: string, lines: readonly string[]): string {
  const full = [head, ...lines].join(' ');
  return full.length <= 1024 ? full : head.slice(0, 1024);
}

/** Decoration only: it sits behind everything and is not a layout box. As on the pick card, the player is on the team's color. */
function behind(height: number, backdrop?: RecapBackdrop): string {
  const photo = backdrop?.photo,
    team = backdrop?.view.team;
  const free = photo && !photo.framed ? photo : undefined;
  if (!free && !team?.logo)
    return `<g opacity=".07">${emblem(60, height - 330, 330)}</g>`;
  const color = team?.color ?? GOLD;
  return (
    `<defs>${glow('team', color, 370, height - 300, 560, 1)}</defs>` +
    `<rect width="1200" height="${height}" fill="url(#team)"/>` +
    (team?.logo ? picture(team.logo, 60, height - 610, 600, 0.18) : '') +
    (free
      ? `<image href="${free.full}" x="88" y="${height - 450}" width="600" height="450" preserveAspectRatio="xMidYMax meet"/>`
      : '') +
    `<rect width="1200" height="${height}" fill="url(#shade)"/>`
  );
}

function shell(
  d: Drawing,
  height: number,
  head: RecapCardHead,
  name: string,
  totals: RecapCardTotals,
  page?: string,
  backdrop?: RecapBackdrop,
): string {
  let b =
    `<rect width="1200" height="${height}" fill="url(#g)"/>${behind(height, backdrop)}` +
    emblem(56, 40, 34) +
    d.text('brand', 122, 64, 'UNIT TALK', {
      size: 19,
      weight: 600,
      tracking: 0.19,
    }).svg;
  const eyebrow = d.text('title', 76, 152, title(head.period), {
    size: 28,
    weight: 600,
    tracking: 0.14,
    fill: GOLD,
  });
  b +=
    `<rect x="56" y="126" width="6" height="32" fill="${GOLD}"/>` +
    eyebrow.svg +
    d.text('date', 76 + eyebrow.width + 14, 152, head.date.toUpperCase(), {
      size: 28,
      weight: 600,
      fill: DATE,
      tracking: 0.04,
    }).svg +
    d.text('name', 54, 232, name, { size: 72, width: 396, floor: 34 }).svg;
  if (page)
    b += d.text('page', 56, 264, page, {
      size: 24,
      weight: 600,
      fill: MUTE,
    }).svg;
  return (
    b +
    // A soft shadow keeps the figures readable over the player.
    '<g filter="url(#lift)">' +
    d.text('record', 50, 414, totals.record, {
      size: 180,
      width: 390,
      floor: 90,
    }).svg +
    d.text('units', 54, 512, unitsText(totals.netUnits), {
      size: 76,
      width: 390,
      floor: 40,
      fill: unitsColor(totals.netUnits),
    }).svg +
    d.text('roi-label', 56, 570, 'ROI', { size: 22, weight: 600, fill: MUTE })
      .svg +
    d.text('roi', 56, 620, roiText(totals.roiPercent), {
      size: 52,
      width: 390,
      floor: 30,
      fill: 'url(#gold)',
    }).svg +
    '</g>' +
    // Only a plain background needs the line between the figures and the rows.
    (backdrop?.photo || backdrop?.view.team?.logo
      ? ''
      : `<rect x="476" y="190" width="1" height="${height - 240}" fill="#3A3C42"/>`)
  );
}

const rowBox = (y: number, color: string): string =>
  `<rect x="500" y="${y}" width="644" height="76" rx="10" fill="#161617"/><rect x="500" y="${y}" width="6" height="76" fill="${color}"/>`;

function finish(
  d: Drawing,
  height: number,
  body: string,
  alt: string,
  context: TemplateContext,
): Card | null {
  if (d.cut) return null;
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${height}" viewBox="0 0 1200 ${height}">${context.fontCss ? `<style>${context.fontCss}</style>` : ''}<defs>${glow('g', GOLD, 260, 330, 620, 0.22)}<linearGradient id="gold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F3D88C"/><stop offset="1" stop-color="#B98A2E"/></linearGradient><linearGradient id="shade" x1="0" x2="1"><stop offset="0" stop-color="${BLACK}" stop-opacity=".92"/><stop offset=".14" stop-color="${BLACK}" stop-opacity=".7"/><stop offset=".27" stop-color="${BLACK}" stop-opacity=".05"/><stop offset=".36" stop-color="${BLACK}" stop-opacity="0"/><stop offset=".62" stop-color="${BLACK}" stop-opacity="1"/></linearGradient><filter id="lift" filterUnits="userSpaceOnUse" x="0" y="160" width="520" height="500"><feGaussianBlur in="SourceAlpha" stdDeviation="7"/><feComponentTransfer result="s"><feFuncA type="linear" slope="1.6"/></feComponentTransfer><feMerge><feMergeNode in="s"/><feMergeNode in="s"/><feMergeNode in="SourceGraphic"/></feMerge></filter><clipPath id="head" clipPathUnits="objectBoundingBox"><circle cx=".5" cy=".5" r=".5"/></clipPath></defs><rect width="1200" height="${height}" fill="${BLACK}"/>${body}<rect width="1200" height="5" fill="${GOLD}"/></svg>`,
    width: 1200,
    height,
    altText: alt,
    rightsPolicy: context.rightsPolicy,
    assets: [],
    boxes: d.boxes,
    templateId: 'recap',
    templateVersion: RECAP_CARD_VERSION,
  };
}

const valid = (row: RecapCardResult): boolean =>
  row.result in RESULT_COLORS &&
  Number.isFinite(row.units) &&
  Number.isFinite(row.stakeUnits) &&
  row.stakeUnits > 0;

/** What was bet, in full. A bet on part of a game always says so. */
function rowBet(p: OfficialPickView): string | null {
  const bet = p.market === 'moneyline' ? 'ML' : betLabel(p);
  const subject =
    p.market === 'game-total' || p.market === 'player-prop'
      ? ''
      : p.team?.nickname;
  if (subject === undefined) return null;
  return [subject, bet, p.period].filter(Boolean).join(' ');
}

/** A capper's only pick is the pick card itself, with the result in place of the odds and stake. */
function onlyPickCard(
  capper: string,
  row: RecapCardRow,
  head: RecapCardHead,
  alt: string,
  context: TemplateContext,
): Card | null {
  const card = officialPickCard(
    { ...row.view, capper },
    context,
    row.photo ? { dataUri: row.photo.full, framed: row.photo.framed } : null,
    {
      title: title(head.period),
      date: head.date,
      won: row.result === 'win',
      result: row.result.toUpperCase(),
      units: shortUnits(row.units),
      color: RESULT_COLORS[row.result],
    },
  );
  return (
    card && {
      ...card,
      altText: alt,
      templateId: 'recap',
      templateVersion: RECAP_CARD_VERSION,
    }
  );
}

/** One capper's picks. `all` holds every pick of the capper, so each card shows the full totals. */
export function recapCapperCard(
  capper: string,
  rows: readonly RecapCardRow[],
  head: RecapCardHead,
  context: TemplateContext,
  all: readonly RecapCardRow[] = rows,
  page?: string,
  backdrop?: RecapBackdrop,
): Card | null {
  parseRightsPolicy(context?.rightsPolicy);
  if (
    !capper.trim() ||
    rows.length === 0 ||
    rows.length > PICKS_PER_RECAP_CARD ||
    !all.every(valid)
  )
    return null;
  const d = new Drawing(),
    height = Math.max(675, 200 + rows.length * ROW_STEP + 30),
    totals = recapTotals(all);
  let b = shell(d, height, head, capper, totals, page, backdrop);
  const said: string[] = [];
  const intro = `${title(head.period)}, ${head.date}. ${capper}: ${spoken(totals)}.${page ? ` ${page}.` : ''}`;
  for (const [i, row] of rows.entries()) {
    const p = row.view,
      y = 190 + i * ROW_STEP,
      color = RESULT_COLORS[row.result],
      bet = rowBet(p);
    if (!p.away || !p.home || !bet) return null;
    const game = `${p.away.code} @ ${p.home.code}`,
      price = `${oddsLabel(p.odds)}`,
      stake = stakeLabel(p.stakeUnits);
    said.push(
      `${row.result[0]!.toUpperCase()}${row.result.slice(1)}: ${p.market === 'player-prop' ? `${p.name} ` : ''}${bet}, ${game}, ${price}, ${stake}, ${shortUnits(row.units)}.`,
    );
    if (all.length === 1)
      return onlyPickCard(capper, row, head, altText(intro, said), context);
    b += rowBox(y, color);
    const logo = (id: string, href: string | undefined, x: number, side: number): void => {
      if (!href) return;
      const top = y + (76 - side) / 2;
      d.boxes.push({ id: `${id}${i}`, x, y: top, width: side, height: side });
      b += picture(href, x, top, side);
    };
    if (row.photo) {
      d.boxes.push({ id: `photo${i}`, x: 522, y: y + 4, width: 68, height: 68 });
      b +=
        `<circle cx="556" cy="${y + 38}" r="34" fill="${p.team?.color ?? '#3A3C42'}"/>` +
        `<image href="${row.photo.head}" x="522" y="${y + 4}" width="68" height="68" clip-path="url(#head)"/>`;
      if (p.team?.logo)
        b +=
          `<circle cx="585" cy="${y + 60}" r="15" fill="${BLACK}"/>` +
          picture(p.team.logo, 574, y + 49, 22);
    } else if (p.team) logo('logo', p.team.logo, 530, 52);
    else {
      logo('away', p.away.logo, 518, 42);
      logo('home', p.home.logo, 562, 42);
    }
    const meta = [game, price, stake].join('\u00a0\u00a0·\u00a0\u00a0');
    if (p.market === 'player-prop')
      b +=
        d.text(`name${i}`, 616, y + 28, p.name, {
          size: 28,
          width: 310,
          floor: 20,
        }).svg +
        d.text(`bet${i}`, 616, y + 49, bet, {
          size: 21,
          width: 310,
          floor: 15,
          weight: 600,
          fill: SOFT,
        }).svg +
        d.text(`meta${i}`, 616, y + 69, meta, {
          size: 18,
          width: 310,
          floor: 14,
          weight: 600,
          fill: MUTE,
        }).svg;
    else
      b +=
        d.text(`bet${i}`, 616, y + 36, bet, {
          size: 34,
          width: 310,
          floor: 20,
        }).svg +
        d.text(`meta${i}`, 616, y + 64, meta, {
          size: 21,
          width: 310,
          floor: 16,
          weight: 600,
          fill: MUTE,
        }).svg;
    b +=
      d.text(`result${i}`, 976, y + 50, row.result.toUpperCase(), {
        size: 32,
        anchor: 'middle',
        fill: color,
      }).svg +
      d.text(`units${i}`, 1124, y + 50, shortUnits(row.units), {
        size: 36,
        width: 108,
        floor: 20,
        anchor: 'end',
      }).svg;
  }
  return finish(d, height, b, altText(intro, said), context);
}

export interface RecapCapperTotals {
  name: string;
  results: readonly RecapCardResult[];
}
/** Best units first, on unrounded numbers. The cards after the summary follow the same order. */
export function byBestUnits<T extends RecapCapperTotals>(
  cappers: readonly T[],
): T[] {
  const net = (capper: T): number => recapTotals(capper.results).netUnits;
  return [...cappers].sort(
    (a, b) => net(b) - net(a) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
}

export function recapSummaryCard(
  cappers: readonly RecapCapperTotals[],
  head: RecapCardHead,
  context: TemplateContext,
  backdrop?: RecapBackdrop,
): Card | null {
  parseRightsPolicy(context?.rightsPolicy);
  const results = cappers.flatMap((capper) => capper.results);
  if (
    cappers.length === 0 ||
    cappers.length > CAPPERS_PER_SUMMARY ||
    cappers.some((c) => !c.name.trim() || c.results.length === 0) ||
    !results.every(valid)
  )
    return null;
  const d = new Drawing(),
    height = Math.max(675, 236 + cappers.length * ROW_STEP + 30),
    totals = recapTotals(results);
  let b = shell(d, height, head, 'All cappers', totals, undefined, backdrop);
  for (const [x, label, anchor] of [
    [524, 'CAPPER', undefined],
    [796, 'RECORD', 'middle'],
    [926, 'ROI', 'middle'],
    [1124, 'UNITS', 'end'],
  ] as const)
    b += d.text(`head-${label}`, x, 212, label, {
      size: 19,
      weight: 600,
      fill: MUTE,
      ...(anchor ? { anchor } : {}),
    }).svg;
  const said: string[] = [];
  for (const [i, capper] of byBestUnits(cappers).entries()) {
    const t = recapTotals(capper.results),
      y = 228 + i * ROW_STEP,
      color = unitsColor(t.netUnits);
    b +=
      rowBox(y, color) +
      d.text(`capper${i}`, 524, y + 50, capper.name, {
        size: 36,
        width: 206,
        floor: 20,
      }).svg +
      d.text(`record${i}`, 796, y + 50, t.record, {
        size: 34,
        width: 112,
        floor: 20,
        anchor: 'middle',
      }).svg +
      d.text(`roi${i}`, 926, y + 49, roiText(t.roiPercent), {
        size: 26,
        width: 120,
        floor: 18,
        weight: 600,
        fill: SOFT,
        anchor: 'middle',
      }).svg +
      d.text(`units${i}`, 1124, y + 50, shortUnits(t.netUnits), {
        size: 36,
        width: 125,
        floor: 20,
        anchor: 'end',
        fill: color,
      }).svg;
    said.push(`${capper.name}: ${spoken(t)}.`);
  }
  const intro = `${title(head.period)}, ${head.date}. All cappers: ${spoken(totals)}.`;
  return finish(d, height, b, altText(intro, said), context);
}

// ---------------------------------------------------------------------------
// The monthly poster and the weekly climb (owner, 2027-01-01)
// ---------------------------------------------------------------------------

/** What the record leaves out or changed, said on the card in a few words. */
export interface RecapCardNotes {
  voids: number;
  corrected: number;
}
function noteText({ voids, corrected }: RecapCardNotes): string {
  const parts = [
    voids && `${voids} ${voids === 1 ? 'pick' : 'picks'} void, not counted`,
    corrected && `${corrected} ${corrected === 1 ? 'result' : 'results'} corrected`,
  ].filter(Boolean);
  return parts.length ? `${parts.join('. ')}.` : '';
}
const usable = (cappers: readonly RecapCapperTotals[]): boolean =>
  cappers.length > 0 &&
  cappers.length <= CAPPERS_PER_SUMMARY &&
  cappers.every((c) => !!c.name.trim() && c.results.length > 0 && c.results.every(valid));
/** Green and red that stay readable on gold. */
const ON_GOLD = ['#0A6B34', '#B01212'] as const;
/** Points up for units won and down for units lost, and is left out at zero. `x` is its left edge. */
function trend(units: number, x: number, baseline: number, size: number, colors?: readonly [string, string]): string {
  const shown = round(units);
  if (shown === 0) return '';
  const up = shown > 0,
    high = size * 0.86,
    from = baseline - (up ? 0 : high),
    tip = baseline - (up ? high : 0);
  return `<path class="${up ? 'up' : 'down'}" d="M${x} ${from} h${size} L${x + size / 2} ${tip} Z" fill="${colors ? colors[up ? 0 : 1] : unitsColor(units)}"/>`;
}
/** A winning play in words, such as "Devin Booker Over 29.5 Points". Null when it can't be said in full. */
function playText({ view }: RecapCardRow): string | null {
  const bet = rowBet(view);
  if (!bet) return null;
  if (view.market === 'player-prop') return `${view.name} ${bet}`;
  if (view.market !== 'game-total') return bet;
  return view.away && view.home ? `${view.away.nickname} @ ${view.home.nickname} ${bet}` : null;
}
/** The play's player, team or both teams in a dark circle. */
function playArt(row: RecapCardRow, cx: number, cy: number, r: number): string {
  const { team, away, home } = row.view;
  if (row.photo)
    return (
      `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${team?.color ?? '#3A3C42'}"/>` +
      `<image href="${row.photo.head}" x="${cx - r}" y="${cy - r}" width="${2 * r}" height="${2 * r}" clip-path="url(#head)"/>`
    );
  const ring = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${BLACK}"/>`;
  if (team?.logo) return ring + picture(team.logo, cx - r * 0.65, cy - r * 0.65, r * 1.3);
  if (!team && away?.logo && home?.logo)
    return ring + picture(away.logo, cx - r * 0.95, cy - r * 0.46, r * 0.92) + picture(home.logo, cx + r * 0.03, cy - r * 0.46, r * 0.92);
  return ring;
}
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function card(
  d: Drawing,
  width: number,
  height: number,
  defs: string,
  body: string,
  alt: string,
  context: TemplateContext,
): Card | null {
  if (d.cut) return null;
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${context.fontCss ? `<style>${context.fontCss}</style>` : ''}<defs><linearGradient id="gold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F3D88C"/><stop offset="1" stop-color="#B98A2E"/></linearGradient><clipPath id="head" clipPathUnits="objectBoundingBox"><circle cx=".5" cy=".5" r=".5"/></clipPath>${defs}</defs><rect width="${width}" height="${height}" fill="${BLACK}"/>${body}</svg>`,
    width,
    height,
    altText: alt,
    rightsPolicy: context.rightsPolicy,
    assets: [],
    boxes: d.boxes,
    templateId: 'recap',
    templateVersion: RECAP_CARD_VERSION,
  };
}

const POSTER_BAR = 742;
/** Light rays from behind the player, as on a printed poster. */
const RAYS = Array.from({ length: 28 }, (_, i) => {
  const at = (angle: number): string => `${Math.round(760 + 1700 * Math.cos(angle))} ${Math.round(470 + 1700 * Math.sin(angle))}`;
  return `M760 470 L${at((i * Math.PI) / 14)} L${at(((i + 0.5) * Math.PI) / 14)} Z`;
}).join(' ');
const posterDefs = (height: number): string =>
  '<linearGradient id="poster" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FBE9A9"/><stop offset=".3" stop-color="#E2BC5C"/><stop offset=".62" stop-color="#C6963A"/><stop offset="1" stop-color="#9A6C1E"/></linearGradient>' +
  '<radialGradient id="shine" gradientUnits="userSpaceOnUse" cx="760" cy="450" r="520"><stop offset="0" stop-color="#FFF6D2" stop-opacity=".95"/><stop offset=".5" stop-color="#FFE9A8" stop-opacity=".35"/><stop offset="1" stop-color="#FFE9A8" stop-opacity="0"/></radialGradient>' +
  '<radialGradient id="rays" gradientUnits="userSpaceOnUse" cx="760" cy="470" r="900"><stop offset="0" stop-color="#6B4708" stop-opacity=".13"/><stop offset="1" stop-color="#6B4708" stop-opacity=".03"/></radialGradient>' +
  `<linearGradient id="melt" gradientUnits="userSpaceOnUse" x1="0" y1="200" x2="0" y2="${POSTER_BAR}"><stop offset=".55" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>` +
  `<mask id="fade" maskUnits="userSpaceOnUse" x="0" y="0" width="1080" height="${height}"><rect y="200" width="1080" height="${POSTER_BAR - 200}" fill="url(#melt)"/></mask>`;
/**
 * The best play beside the record, melting into the gold: the player with the team's logo faint
 * behind, else the team's logo, else both teams' logos, else our own mark. Decoration, not a layout box.
 */
function posterArt(best?: RecapCardRow): string {
  const { team, away, home } = best?.view ?? {};
  const photo = best?.photo && !best.photo.framed ? best.photo : undefined;
  if (photo)
    return (
      (team?.logo ? picture(team.logo, 560, 250, 480, 0.2) : '') +
      `<g mask="url(#fade)"><image href="${photo.full}" x="392" y="222" width="712" height="520" preserveAspectRatio="xMidYMax meet"/></g>`
    );
  if (team?.logo) return picture(team.logo, 610, 335, 400, 0.55);
  if (best && !team && away?.logo && home?.logo)
    return picture(away.logo, 540, 410, 250, 0.55) + picture(home.logo, 790, 410, 250, 0.55);
  return `<g opacity=".1">${emblem(600, 400, 270).replaceAll('#FFFFFF', BLACK)}</g>`;
}

/**
 * The monthly recap: a gold poster with the record beside the month's best play, then the cappers in
 * order of units. With one capper the list would repeat the figures, so it shows that capper's best
 * plays instead. `plays` starts with the best one. With several cappers only that one is used.
 */
export function recapPosterCard(
  cappers: readonly RecapCapperTotals[],
  head: RecapCardHead,
  context: TemplateContext,
  plays: readonly RecapCardRow[] = [],
  notes: RecapCardNotes = { voids: 0, corrected: 0 },
): Card | null {
  parseRightsPolicy(context?.rightsPolicy);
  if (!usable(cappers) || !plays.every(valid)) return null;
  const d = new Drawing(),
    one = cappers.length === 1,
    totals = recapTotals(cappers.flatMap((c) => c.results)),
    note = noteText(notes),
    best = plays[0],
    bestText = best && playText(best);
  const [short = '', year = ''] = head.date.split(' ');
  const month = MONTHS.find((name) => name.startsWith(short) && short.length === 3);
  const top = POSTER_BAR,
    list = one ? plays.length : cappers.length,
    step = list > 6 ? 76 : 88,
    from = top + 132 + (bestText ? 64 : 8),
    height = from + list * step + (note ? 72 : 40);
  const ink = { fill: BLACK } as const;
  let b =
    `<rect width="1080" height="${height}" fill="url(#poster)"/>` +
    `<path d="${RAYS}" fill="url(#rays)"/>` +
    `<rect width="1080" height="${top}" fill="url(#shine)"/>` +
    emblem(56, 46, 36).replaceAll('#FFFFFF', BLACK) +
    d.text('brand', 126, 72, 'UNIT TALK', { size: 20, weight: 600, tracking: 0.19, ...ink }).svg +
    (one ? d.text('who', 1024, 74, cappers[0]!.name, { size: 34, width: 560, floor: 20, anchor: 'end', ...ink }).svg : '') +
    d.text('month', 52, 318, (month ?? head.date).toUpperCase(), { size: 268, width: 982, floor: 80, ...ink }).svg +
    // In front of the month. Without words for the play, nothing would say who this is.
    posterArt(bestText ? best : undefined) +
    d.text('title', 56, 372, `${title(head.period)}${month ? ` ${year}` : ''}`, { size: 32, tracking: 0.13, ...ink }).svg +
    // Narrow enough to stay clear of the player.
    d.text('record', 52, 656, totals.record, { size: 330, width: 442, floor: 90, ...ink }).svg +
    `<rect y="${top}" width="1080" height="124" fill="${BLACK}"/><rect y="${top}" width="1080" height="5" fill="url(#gold)"/>` +
    trend(totals.netUnits, 56, top + 94, 62) +
    d.text('units', round(totals.netUnits) ? 136 : 56, top + 98, columnUnits(totals.netUnits), {
      size: 98,
      width: 400,
      floor: 50,
      fill: unitsColor(totals.netUnits),
    }).svg +
    d.text('roi', 1024, top + 96, `${roiText(totals.roiPercent)} ROI`, {
      size: 66,
      width: 440,
      floor: 36,
      anchor: 'end',
      fill: 'url(#gold)',
    }).svg;
  const said: string[] = [];
  const rule = (y: number): string => `<rect x="56" y="${y}" width="968" height="3" fill="${BLACK}"/>`;
  if (bestText)
    b += d.text('plays', 56, top + 176, one ? (list === 1 ? 'BEST PLAY' : 'BEST PLAYS') : `BEST PLAY: ${bestText.toUpperCase()}, ${shortUnits(best.units)}`, {
      size: 30,
      width: 968,
      floor: 18,
      tracking: one ? 0.14 : 0.08,
      ...ink,
    }).svg;
  if (one)
    for (const [i, row] of plays.entries()) {
      const y = from + i * step,
        text = playText(row);
      if (!text) return null;
      b +=
        rule(y) +
        playArt(row, 94, y + 45, 36) +
        d.text(`play${i}`, 154, y + 60, text, { size: 46, width: 640, floor: 24, ...ink }).svg +
        trend(row.units, 992, y + 58, 32, ON_GOLD) +
        d.text(`units${i}`, 978, y + 60, columnUnits(row.units), { size: 50, width: 150, floor: 30, anchor: 'end', ...ink }).svg;
      said.push(`Best play: ${text}, ${shortUnits(row.units)}.`);
    }
  else {
    for (const [i, capper] of byBestUnits(cappers).entries()) {
      const t = recapTotals(capper.results),
        y = from + i * step,
        line = y + Math.round(step * 0.68);
      b +=
        (i || bestText ? rule(y) : '') +
        d.text(`rank${i}`, 56, line, String(i + 1), { size: 48, ...ink }).svg +
        d.text(`capper${i}`, 118, line, capper.name, { size: 46, width: 340, floor: 22, ...ink }).svg +
        d.text(`record${i}`, 550, line, t.record, { size: 44, width: 150, floor: 26, anchor: 'middle', ...ink }).svg +
        d.text(`roi${i}`, 716, line - 2, roiText(t.roiPercent), { size: 34, width: 150, floor: 22, weight: 600, anchor: 'middle', ...ink }).svg +
        trend(t.netUnits, 992, line - 2, 32, ON_GOLD) +
        d.text(`units${i}`, 978, line, columnUnits(t.netUnits), { size: 50, width: 158, floor: 30, anchor: 'end', ...ink }).svg;
      said.push(`${capper.name}: ${spoken(t)}.`);
    }
    if (bestText) said.push(`Best play: ${bestText}, ${shortUnits(best.units)}.`);
  }
  if (note) b += d.text('note', 56, height - 30, note, { size: 24, width: 968, weight: 600, ...ink }).svg;
  return card(
    d,
    1080,
    height,
    posterDefs(height),
    b,
    altText(`${title(head.period)}, ${head.date}. ${one ? cappers[0]!.name : 'All cappers'}: ${spoken(totals)}.${note ? ` ${note}` : ''}`, said),
    context,
  );
}

export interface RecapTimedResult extends RecapCardResult {
  /** When the pick was first settled, in milliseconds. */
  settledAt: number;
  /** The play that `best` names. Its label stands on the graph at this point. */
  best?: boolean;
}
export interface RecapClimbCapper extends RecapCapperTotals {
  results: readonly RecapTimedResult[];
}
export interface RecapCardWindow {
  startsAt: number;
  endsAt: number;
  /** One label for each day of the window, such as "MON 28". */
  days: readonly string[];
}
/** Lines of the best cappers. The rest are gray, so a busy week stays readable. */
const LINE_COLORS = ['#F3C558', '#4CC9F0', '#B388FF', '#FF8A5B', '#7BE495'] as const;
const GRAY_LINE = '#62656D';

const LABEL_HEIGHT = 68;
type Point = { x: number; y: number };
/** Whether the line passes through the box. */
function crosses(line: readonly Point[], x0: number, y0: number, x1: number, y1: number): boolean {
  return line.some((to, i) => {
    const from = line[i - 1];
    if (!from || to.x < x0 || from.x > x1) return false;
    const at = (x: number): number =>
      to.x === from.x ? to.y : from.y + ((to.y - from.y) * (x - from.x)) / (to.x - from.x);
    const a = at(Math.max(x0, from.x)),
      b = at(Math.min(x1, to.x));
    return Math.min(a, b) < y1 && Math.max(a, b) > y0;
  });
}
/**
 * The free place nearest to the point, straight above or below it, for a label of this width. The
 * line has one height at each x, so the pointer from the label to the point never crosses it.
 */
function labelPlace(
  line: readonly Point[],
  point: Point,
  width: number,
  area: { left: number; right: number; top: number; bottom: number; zero: number },
): { x: number; y: number } | null {
  const gap = 12;
  let found: { x: number; y: number; far: number } | null = null;
  for (let y = area.top; y <= area.bottom - LABEL_HEIGHT; y += 6) {
    const away = y > point.y ? y - point.y : point.y - (y + LABEL_HEIGHT);
    if (away < 26) continue;
    const over = area.zero > y - 4 && area.zero < y + LABEL_HEIGHT + 4 ? 40 : 0;
    for (const share of [0, 0.1, 0.3, 0.5, 0.7, 0.9]) {
      const x = point.x - share * width,
        far = away + over + Math.abs(share - 0.1) * 20;
      if (x < area.left || x + width > area.right || (found && found.far <= far)) continue;
      if (!crosses(line, x - gap, y - gap, x + width + gap, y + LABEL_HEIGHT + gap)) found = { x, y, far };
    }
  }
  return found;
}

/** The weekly recap: units won and lost, pick by pick, over the days. One line for each capper. */
export function recapClimbCard(
  cappers: readonly RecapClimbCapper[],
  head: RecapCardHead,
  context: TemplateContext,
  window: RecapCardWindow,
  best?: RecapCardRow,
  notes: RecapCardNotes = { voids: 0, corrected: 0 },
): Card | null {
  parseRightsPolicy(context?.rightsPolicy);
  const span = window.endsAt - window.startsAt,
    days = window.days.length;
  if (!usable(cappers) || !(span > 0) || days === 0 || days > 10 || (best && !valid(best))) return null;
  const ordered = byBestUnits(cappers),
    one = ordered.length === 1,
    all = ordered.flatMap((c) => c.results);
  if (!all.every((r) => r.settledAt >= window.startsAt && r.settledAt < window.endsAt)) return null;
  const d = new Drawing(),
    totals = recapTotals(all),
    note = noteText(notes),
    color = unitsColor(totals.netUnits);

  // Across: each day is equally wide, and its picks are spread evenly in the order they settled.
  const left = 104,
    right = 1096,
    column = (right - left) / days;
  const dayOf = (r: RecapTimedResult): number =>
    Math.min(days - 1, Math.floor(((r.settledAt - window.startsAt) / span) * days));
  const across = new Map<RecapTimedResult, number>();
  for (let day = 0; day < days; day += 1) {
    const picks = all.filter((r) => dayOf(r) === day).sort((x, y) => x.settledAt - y.settledAt);
    picks.forEach((r, i) => across.set(r, left + (day + (i + 1) / (picks.length + 1)) * column));
  }
  const lines = ordered.map((capper) => {
    let sum = 0;
    return [...capper.results]
      .sort((x, y) => x.settledAt - y.settledAt)
      .map((result) => ({ result, x: across.get(result)!, sum: (sum += result.units) }));
  });
  const sums = [0, ...lines.flat().map((point) => point.sum)];
  const high = Math.max(...sums),
    low = Math.min(...sums),
    range = Math.max(high - low, 1);
  const bottom = one ? 576 : 548;
  let top = 268;
  const y = (value: number): number => bottom - ((value - low) / range) * (bottom - top);

  // One capper: the best play is named on the graph, at its own point.
  const bestText = one && best ? playText(best) : null,
    bestPoint = lines[0]!.find((point) => point.result.best);
  let label = '';
  if (best && bestText && bestPoint) {
    const first = `BEST PLAY ${columnUnits(best.units)}`,
      draft = new Drawing(),
      wide = draft.text('best', 0, 0, bestText, { size: 34, width: 520, floor: 22 }),
      width = 76 + Math.max(wide.width, draft.text('best-label', 0, 0, first, { size: 24, weight: 600 }).width);
    if (draft.cut) return null;
    const place = (): { x: number; y: number } | null =>
      labelPlace(
        [{ x: left, y: y(0) }, ...lines[0]!.map((point) => ({ x: point.x, y: y(point.sum) }))],
        { x: bestPoint.x, y: y(bestPoint.sum) },
        width,
        { left, right: 1144, top: 244, bottom: bottom - 6, zero: y(0) },
      );
    let spot = place();
    // No room around the line: the graph gets lower, and the label stands over it.
    if (!spot) {
      top = 244 + LABEL_HEIGHT + 36;
      spot = place();
    }
    if (!spot) return null;
    const at = y(bestPoint.sum),
      above = spot.y < at,
      { logo } = best.view.team ?? {};
    label =
      `<path d="M${bestPoint.x} ${at + (above ? -14 : 14)} V${above ? spot.y + LABEL_HEIGHT + 4 : spot.y - 4}" stroke="${GOLD}" stroke-width="2.5"/>` +
      (!best.photo && logo ? picture(logo, spot.x, spot.y + 2, 64) : playArt(best, spot.x + 32, spot.y + 34, 32)) +
      d.text('best-label', spot.x + 76, spot.y + 24, first, { size: 24, weight: 600, fill: GOLD }).svg +
      d.text('best', spot.x + 76, spot.y + 58, bestText, { size: 34, width: 520, floor: 22 }).svg;
  }
  const step = [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500].find((s) => range / s <= 5) ?? 1000;

  let b =
    `<rect width="1200" height="100%" fill="url(#g)"/>` +
    emblem(56, 40, 34) +
    d.text('brand', 122, 64, 'UNIT TALK', { size: 19, weight: 600, tracking: 0.19 }).svg +
    d.text('who', 1144, 64, one ? ordered[0]!.name : `${ordered.length} cappers`, { size: 30, width: 600, floor: 20, weight: 600, fill: SOFT, anchor: 'end' }).svg +
    d.text('title', 56, 132, title(head.period), { size: 26, weight: 600, tracking: 0.14, fill: GOLD }).svg +
    d.text('date', 52, 212, head.date.replace('-', ' - ').toUpperCase(), { size: 84, width: 500, floor: 40 }).svg;
  for (const [x, label, value, fill, anchor, width] of [
    [646, 'RECORD', totals.record, '#FFFFFF', 'middle', 150],
    [838, 'UNITS', columnUnits(totals.netUnits), color, 'middle', 200],
    [1144, 'ROI', roiText(totals.roiPercent), 'url(#gold)', 'end', 196],
  ] as const)
    b +=
      d.text(`label-${label}`, x, 140, label, { size: 20, weight: 600, fill: MUTE, anchor }).svg +
      d.text(label.toLowerCase(), x, 204, value, { size: 54, width, floor: 28, fill, anchor }).svg;
  for (let value = Math.ceil(low / step) * step; value <= high + 1e-9; value += step) {
    const shown = round(value);
    b +=
      `<rect x="${left}" y="${y(shown)}" width="${right - left}" height="1" fill="#FFFFFF" opacity="${shown ? 0.1 : 0.4}"/>` +
      d.text(`tick${shown}`, left - 14, y(shown) + 7, `${sign(shown)}${Math.abs(shown)}`, { size: 20, weight: 600, fill: MUTE, anchor: 'end' }).svg;
  }
  window.days.forEach((day, i) => {
    const center = left + (i + 0.5) * column;
    if (i) b += `<rect x="${left + i * column}" y="${top}" width="1" height="${bottom - top}" fill="#FFFFFF" opacity=".06"/>`;
    b += d.text(`day${i}`, center, bottom + 42, day, { size: 24, width: column - 8, floor: 14, weight: 600, fill: SOFT, anchor: 'middle' }).svg;
  });
  const path = (points: (typeof lines)[number]): string =>
    `M${left} ${y(0)} ${points.map((p) => `L${p.x} ${y(p.sum)}`).join(' ')}`;
  if (one) {
    const points = lines[0]!,
      last = points.at(-1)!,
      r = points.length > 60 ? 4 : points.length > 30 ? 6 : 9;
    b +=
      `<path d="${path(points)} L${last.x} ${y(0)} Z" fill="${color}" opacity=".16"/>` +
      `<path d="${path(points)}" fill="none" stroke="${color}" stroke-width="6" stroke-linejoin="round" stroke-linecap="round"/>` +
      points
        .map((p) => `<circle cx="${p.x}" cy="${y(p.sum)}" r="${r}" fill="${RESULT_COLORS[p.result.result]}" stroke="${BLACK}" stroke-width="${r / 2.5}"/>`)
        .join('') +
      label;
  } else {
    // The best capper's line is drawn last, over the others.
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const stroke = LINE_COLORS[i] ?? GRAY_LINE;
      b += `<path d="${path(lines[i]!)} L${right} ${y(lines[i]!.at(-1)!.sum)}" fill="none" stroke="${stroke}" stroke-width="${i === 0 ? 7 : i < LINE_COLORS.length ? 4 : 2.5}" stroke-linejoin="round" stroke-linecap="round"/>`;
    }
    // The number in the list stands at the end of each colored line, moved apart where lines end together.
    const ends = lines
      .slice(0, LINE_COLORS.length)
      .map((points, i) => ({ i, at: y(points.at(-1)!.sum), y: y(points.at(-1)!.sum) }))
      .sort((m, n) => m.y - n.y || m.i - n.i);
    ends.forEach((end, i) => {
      if (i) end.y = Math.max(end.y, ends[i - 1]!.y + 32);
    });
    for (let i = ends.length - 1, limit = bottom; i >= 0; i -= 1, limit -= 32) ends[i]!.y = Math.min(ends[i]!.y, limit);
    for (const end of ends)
      b +=
        `<path d="M${right} ${end.at} L${right + 20} ${end.y}" stroke="${LINE_COLORS[end.i]}" stroke-width="2"/>` +
        `<circle cx="${right + 34}" cy="${end.y}" r="15" fill="${LINE_COLORS[end.i]}"/>` +
        d.text(`end${end.i}`, right + 34, end.y + 8, String(end.i + 1), { size: 22, fill: BLACK, anchor: 'middle' }).svg;
  }

  const said: string[] = [];
  let bottomEdge = 620;
  if (one) {
    if (best && label) said.push(`Best play: ${bestText}, ${shortUnits(best.units)}.`);
  } else {
    // Two columns when one would make the picture too tall to read on a phone.
    const columns = ordered.length > 5 ? 2 : 1,
      perColumn = Math.ceil(ordered.length / columns),
      width = columns === 2 ? 536 : 1088;
    for (const [i, capper] of ordered.entries()) {
      const t = recapTotals(capper.results),
        x = 56 + Math.floor(i / perColumn) * 552,
        at = 616 + (i % perColumn) * 62,
        wide = columns === 1;
      b +=
        `<rect x="${x}" y="${at}" width="${width}" height="54" rx="8" fill="#161617"/>` +
        `<circle cx="${x + 30}" cy="${at + 27}" r="16" fill="${LINE_COLORS[i] ?? GRAY_LINE}"/>` +
        d.text(`rank${i}`, x + 30, at + 35, String(i + 1), { size: 22, fill: BLACK, anchor: 'middle' }).svg +
        d.text(`capper${i}`, x + 58, at + 38, capper.name, { size: 32, width: wide ? 400 : 158, floor: 16 }).svg +
        d.text(`record${i}`, x + (wide ? 560 : 264), at + 38, t.record, { size: 30, width: wide ? 150 : 84, floor: 18, anchor: 'middle' }).svg +
        d.text(`roi${i}`, x + (wide ? 790 : 356), at + 37, roiText(t.roiPercent), { size: 22, width: wide ? 160 : 86, floor: 14, weight: 600, fill: SOFT, anchor: 'middle' }).svg +
        d.text(`units${i}`, x + width - 18, at + 39, columnUnits(t.netUnits), { size: 32, width: wide ? 180 : 112, floor: 20, anchor: 'end', fill: unitsColor(t.netUnits) }).svg;
      said.push(`${capper.name}: ${spoken(t)}.`);
    }
    bottomEdge = 616 + perColumn * 62 - 8;
  }
  if (note) b += d.text('note', 56, bottomEdge + 36, note, { size: 22, width: 1088, weight: 600, fill: MUTE }).svg;
  const height = Math.max(675, bottomEdge + (note ? 62 : 36));
  return card(
    d,
    1200,
    height,
    glow('g', color, 1050, 300, 620, 0.14),
    b + `<rect width="1200" height="5" fill="${GOLD}"/>`,
    altText(`${title(head.period)}, ${head.date}. ${one ? ordered[0]!.name : 'All cappers'}: ${spoken(totals)}.${note ? ` ${note}` : ''}`, said),
    context,
  );
}
