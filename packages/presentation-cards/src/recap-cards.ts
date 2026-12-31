import sharp from 'sharp';
import { parseRightsPolicy } from './art-rights.js';
import type { CachedArt } from './asset.js';
import { emblem } from './brand.js';
import {
  betLabel,
  Drawing,
  glow,
  oddsLabel,
  picture,
  preparePhoto,
  stakeLabel,
} from './official-pick.js';
import type { Card, OfficialPickView, TemplateContext } from './types.js';
/** WORK-2026121592: the recap cards in the pick card's look. */
export const RECAP_CARD_VERSION = '1.1.0';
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

/** Decoration only: it sits behind everything and is not a layout box. */
function behind(height: number, backdrop?: RecapBackdrop): string {
  const photo = backdrop?.photo,
    logo = backdrop?.view.team?.logo;
  const shade = `<rect width="1200" height="${height}" fill="url(#shade)"/>`;
  if (photo && !photo.framed)
    return `<image href="${photo.full}" x="-22" y="${height - 555}" width="740" height="555" opacity=".55" preserveAspectRatio="xMidYMax meet"/>${shade}`;
  if (logo) return picture(logo, -30, height - 590, 560, 0.16) + shade;
  return `<g opacity=".07">${emblem(60, height - 330, 330)}</g>`;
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
    `<rect x="476" y="190" width="1" height="${height - 240}" fill="#3A3C42"/>`
  );
}

const rowBox = (y: number, color: string): string =>
  `<rect x="500" y="${y}" width="644" height="76" rx="10" fill="#FFFFFF" fill-opacity=".05"/><rect x="500" y="${y}" width="6" height="76" fill="${color}"/>`;

function finish(
  d: Drawing,
  height: number,
  body: string,
  alt: string,
  context: TemplateContext,
): Card | null {
  if (d.cut) return null;
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${height}" viewBox="0 0 1200 ${height}">${context.fontCss ? `<style>${context.fontCss}</style>` : ''}<defs>${glow('g', GOLD, 260, 330, 620, 0.22)}<linearGradient id="gold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F3D88C"/><stop offset="1" stop-color="#B98A2E"/></linearGradient><linearGradient id="shade" x1="0" x2="1"><stop offset="0" stop-color="${BLACK}" stop-opacity=".55"/><stop offset=".3" stop-color="${BLACK}" stop-opacity=".2"/><stop offset=".5" stop-color="${BLACK}" stop-opacity=".8"/><stop offset=".6" stop-color="${BLACK}" stop-opacity="1"/></linearGradient><clipPath id="head" clipPathUnits="objectBoundingBox"><circle cx=".5" cy=".5" r=".5"/></clipPath></defs><rect width="1200" height="${height}" fill="${BLACK}"/>${body}<rect width="1200" height="5" fill="${GOLD}"/></svg>`,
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

/**
 * A capper's only pick, in the pick card's look: the pick is the biggest thing, with its result
 * below. A win has the player, or the team's logo, large behind it. Anything else has the plain
 * mark, with the player or logo small.
 */
function onlyPickCard(
  capper: string,
  row: RecapCardRow,
  bet: string,
  head: RecapCardHead,
  alt: string,
  context: TemplateContext,
): Card | null {
  const p = row.view,
    { away, home, team } = p as OfficialPickView & Required<Pick<OfficialPickView, 'away' | 'home'>>,
    d = new Drawing(),
    won = row.result === 'win',
    hero = won ? team : undefined,
    prop = p.market === 'player-prop',
    color = RESULT_COLORS[row.result];
  const placed = (id: string, href: string | undefined, x: number, y: number, side: number): string => {
    if (!href) return '';
    d.boxes.push({ id, x, y, width: side, height: side });
    return picture(href, x, y, side);
  };
  let b =
    '<rect width="1200" height="675" fill="url(#play)"/>' +
    (hero?.logo ? picture(hero.logo, 600, -60, 700, 0.18) : `<g opacity=".08">${emblem(700, 150, 360)}</g>`) +
    '<rect width="1200" height="675" fill="url(#fade)"/>' +
    emblem(56, 40, 34) +
    d.text('brand', 122, 64, 'UNIT TALK', { size: 19, weight: 600, tracking: 0.19 }).svg;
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
    }).svg;
  // The pick itself. A photo with a solid background is drawn in a frame.
  const words = p.name.trim().split(/\s+/u);
  const [top, big, line] = prop
    ? [words.length > 1 ? words[0]! : '', words.length > 1 ? words.slice(1).join(' ') : p.name, bet]
    : team
      ? [team.city, team.nickname, [p.market === 'moneyline' ? 'Moneyline' : betLabel(p), p.period].filter(Boolean).join(' ')]
      : ['', bet, ''];
  if (top) b += d.text('top0', 54, 232, top.toUpperCase(), { size: 70, width: 540, weight: 600, fill: SOFT }).svg;
  const name = big.toUpperCase();
  const main = d.text(
    'name0',
    50,
    (size) => Math.round(Math.max(306 + size * 0.4, name.normalize('NFD') === name ? 0 : 244 + size * 0.93)),
    name,
    { size: 150, width: 540, floor: 48 },
  );
  b += main.svg;
  if (line)
    b += d.text('bet0', 54, main.y + 84, line.toUpperCase(), { size: 70, width: 540, floor: 30, fill: 'url(#gold)' }).svg;
  b += d.text('meta0', 56, 522, [oddsLabel(p.odds), stakeLabel(p.stakeUnits)].join('\u00a0\u00a0·\u00a0\u00a0'), {
    size: 32,
    weight: 600,
    fill: DATE,
  }).svg;
  if (won && row.photo) {
    if (row.photo.framed) {
      d.boxes.push({ id: 'photo0', x: 762, y: 126, width: 380, height: 395 });
      b += `<image href="${row.photo.full}" x="762" y="126" width="380" height="395"/><rect x="762" y="126" width="380" height="395" fill="none" stroke="${GOLD}" stroke-width="4"/>`;
    } else {
      d.boxes.push({ id: 'photo0', x: 600, y: 95, width: 600, height: 450 });
      b += `<image href="${row.photo.full}" x="600" y="95" width="600" height="450" preserveAspectRatio="xMidYMax meet"/>`;
    }
  } else if (row.photo) {
    d.boxes.push({ id: 'photo0', x: 790, y: 190, width: 280, height: 280 });
    b +=
      `<circle cx="930" cy="330" r="140" fill="${team?.color ?? '#3A3C42'}"/>` +
      `<image href="${row.photo.full}" x="790" y="190" width="280" height="280" preserveAspectRatio="xMidYMin slice" clip-path="url(#head)"/>`;
    if (team?.logo) b += `<circle cx="1034" cy="434" r="44" fill="${BLACK}"/>` + picture(team.logo, 1002, 402, 64);
  } else if (team) b += won ? placed('logo0', team.logo, 742, 138, 400) : placed('logo0', team.logo, 790, 190, 280);
  else b += placed('away0', away.logo, 660, 220, 220) + placed('home0', home.logo, 920, 220, 220);
  // The result.
  b += `<rect x="0" y="545" width="1200" height="130" fill="#000" fill-opacity=".55"/><rect x="0" y="545" width="1200" height="3" fill="${color}"/>`;
  const label = (id: string, x: number, value: string, end = false): string =>
    d.text(`${id}-label`, x, 585, value, {
      size: 19,
      weight: 600,
      fill: MUTE,
      ...(end ? { anchor: 'end' as const } : {}),
    }).svg;
  const gameX = away.logo ? 578 : 520,
    game = d.text('game0', gameX, 637, `${away.code} @ ${home.code}`, { size: 42, width: 230, floor: 24 });
  b +=
    label('result0', 56, 'RESULT') +
    d.text('result0', 56, 642, row.result.toUpperCase(), { size: 60, width: 168, floor: 30, fill: color }).svg +
    label('units0', 236, 'UNITS') +
    d.text('units0', 236, 642, shortUnits(row.units), { size: 60, width: 236, floor: 30, fill: color }).svg +
    '<rect x="490" y="572" width="1" height="76" fill="#3A3C42"/>' +
    label('game0', 520, 'MATCHUP') +
    placed('away-small', away.logo, 516, 596, 52) +
    game.svg +
    placed('home-small', home.logo, gameX + game.width + 10, 596, 52) +
    label('name', 1144, 'CAPPER', true) +
    d.text('name', 1144, 637, capper, { size: 36, width: 250, floor: 16, weight: 600, anchor: 'end' }).svg;
  const defs =
    glow('play', hero?.color ?? GOLD, 900, 330, 640, hero ? 1 : 0.28) +
    `<linearGradient id="fade" x1="0" x2="1"><stop offset="0" stop-color="${BLACK}" stop-opacity=".96"/><stop offset=".62" stop-color="${BLACK}" stop-opacity="0"/></linearGradient>`;
  return finish(d, 675, `<defs>${defs}</defs>${b}`, alt, context);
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
      return onlyPickCard(capper, row, bet, head, altText(intro, said), context);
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
