import sharp from 'sharp';
import { gameTimeLabel } from '@unit-talk/domain';
import { parseRightsPolicy } from './art-rights.js';
import { usableArt, type CachedArt } from './asset.js';
import { emblem } from './brand.js';
import { fit, measure, xml, type Face, type LayoutBox } from './layout.js';
import type { BrandedTeam } from './team-logos.js';
import type { Card, OfficialPickView, TemplateContext } from './types.js';
export const OFFICIAL_PICK_VERSION = '1.0.0';
/** For a small container: keep no decoded images between cards and use one thread. Affects the whole process. */
export function limitImageMemory(): void {
  sharp.cache(false);
  sharp.concurrency(1);
}
const GOLD = '#C9A24B',
  WHITE = '#FFFFFF',
  MUTE = '#9A9DA4',
  SOFT = '#DADCE0',
  BLACK = '#0A0A0B',
  GRADIENT = 'url(#gold)';
const MARKET_LABELS: Readonly<Record<OfficialPickView['market'], string>> = {
  moneyline: 'Moneyline',
  spread: 'Spread',
  'game-total': 'Game total',
  'team-total': 'Team total',
  'player-prop': 'Player prop',
};
export function stakeLabel(value: number): string {
  return `${value} ${value === 1 ? 'unit' : 'units'}`;
}
export function oddsLabel(value: number): string {
  return `${value > 0 ? '+' : ''}${value}`;
}
export function betLabel(p: OfficialPickView): string {
  if (p.market === 'moneyline') return 'Moneyline';
  if (p.market === 'spread') return `${p.line! > 0 ? '+' : ''}${p.line}`;
  return `${p.side === 'over' ? 'Over' : 'Under'} ${p.line}${p.market === 'player-prop' ? ` ${p.stat}` : ''}`;
}
export const marketLabel = (p: OfficialPickView): string =>
  p.period
    ? `${p.league} ${p.period} ${p.market === 'game-total' ? 'total' : MARKET_LABELS[p.market].toLowerCase()}`
    : `${p.league} ${MARKET_LABELS[p.market]}`;
export function officialPickAlt(p: OfficialPickView): string {
  const subject =
    p.market === 'game-total'
      ? ''
      : `${p.market !== 'player-prop' && p.team ? p.team.name : p.name} `;
  const matchup =
    p.away && p.home ? `${p.away.name} at ${p.home.name}` : p.matchup;
  const starts = gameTimeLabel(p.startsAt);
  return `Official pick. ${marketLabel(p)}: ${subject}${betLabel(p)}. Odds ${oddsLabel(p.odds)}. Stake ${stakeLabel(p.stakeUnits)}.${matchup ? ` ${matchup}.` : ''}${starts ? ` Starts ${starts}.` : ''} Capper ${p.capper}.`;
}
/** Everything the card states must be present and readable, or there is no card. */
function complete(p: OfficialPickView): boolean {
  const number = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v);
  const total = p.market !== 'moneyline' && p.market !== 'spread';
  return (
    p.market in MARKET_LABELS &&
    !!p.league &&
    !!p.capper &&
    number(p.odds) &&
    p.odds !== 0 &&
    number(p.stakeUnits) &&
    p.stakeUnits > 0 &&
    (p.market === 'moneyline' || number(p.line)) &&
    (!total || p.side === 'over' || p.side === 'under') &&
    (p.market === 'game-total' || !!p.name) &&
    (p.market !== 'player-prop' || !!p.stat)
  );
}
interface TextStyle {
  width?: number;
  size: number;
  floor?: number;
  fill?: string;
  weight?: 600 | 700;
  tracking?: number;
  anchor?: 'middle' | 'end';
}
export class Drawing {
  readonly boxes: LayoutBox[] = [];
  /** Set when any text had to be cut short: the card is then refused. */
  cut = false;
  text(
    id: string,
    x: number,
    y: number | ((size: number) => number),
    value: string,
    style: TextStyle,
  ): { svg: string; size: number; width: number; y: number } {
    const weight = style.weight ?? 700,
      tracking = style.tracking ?? 0;
    const face: Face =
      weight === 700 ? 'BarlowCondensed-Bold' : 'BarlowCondensed-SemiBold';
    let size = style.size,
      width = measure(value, size, face, tracking * size);
    if (style.width !== undefined) {
      const fitted = fit(value, style.width, size, style.floor ?? 20, face);
      if (fitted.text !== value) this.cut = true;
      ({ size, width } = fitted);
    }
    const base = typeof y === 'function' ? y(size) : y;
    const left =
      style.anchor === 'end'
        ? x - width
        : style.anchor === 'middle'
          ? x - width / 2
          : x;
    const rise = (accented(value) ? 0.93 : 0.72) * size,
      drop = (/[a-z,;()]/u.test(value) ? 0.2 : 0.02) * size;
    this.boxes.push({
      id,
      x: left,
      y: base - rise,
      width,
      height: rise + drop,
    });
    return {
      svg: `<text x="${x}" y="${base}" font-family="Barlow Condensed" font-weight="${weight}" font-size="${size}" fill="${style.fill ?? WHITE}"${tracking ? ` letter-spacing="${tracking}em"` : ''}${style.anchor ? ` text-anchor="${style.anchor}"` : ''}>${xml(value)}</text>`,
      size,
      width,
      y: base,
    };
  }
  mark(
    id: string,
    team: BrandedTeam,
    x: number,
    y: number,
    side: number,
  ): string {
    if (!team.logo)
      return this.text(id, x + side / 2, y + side * 0.64, team.code, {
        size: Math.round(side * 0.44),
        width: side,
        anchor: 'middle',
      }).svg;
    this.boxes.push({ id, x, y, width: side, height: side });
    return picture(team.logo, x, y, side);
  }
}
const accented = (value: string): boolean => value.normalize('NFD') !== value;
export const picture = (
  href: string,
  x: number,
  y: number,
  side: number,
  opacity = 1,
): string =>
  `<image href="${href}" x="${x}" y="${y}" width="${side}" height="${side}"${opacity === 1 ? '' : ` opacity="${opacity}"`}/>`;
export const glow = (
  id: string,
  color: string,
  cx: number,
  cy: number,
  r: number,
  opacity: number,
): string =>
  `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx="${cx}" cy="${cy}" r="${r}"><stop offset="0" stop-color="${color}" stop-opacity="${opacity}"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient>`;
export interface PreparedPhoto {
  dataUri: string;
  /** True for a photo with a solid background, which is drawn in a frame. */
  framed: boolean;
}
/** Crops the empty space around the player. Null means: draw the name card. */
export async function preparePhoto(
  art: CachedArt | undefined,
  participantId: string,
  context: TemplateContext,
): Promise<PreparedPhoto | null> {
  const usable = usableArt(
    art,
    participantId,
    context.rightsPolicy,
    context.scope,
  );
  if (!usable) return null;
  try {
    const bytes = Buffer.from(
      usable.dataUri.slice(usable.dataUri.indexOf(',') + 1),
      'base64',
    );
    const { data, info } = await sharp(bytes)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    // Something visible must differ from the first corner, or there is no player to show.
    let seen = false;
    for (let i = 0; i < data.length && !seen; i += 4)
      seen =
        data[i + 3]! > 16 &&
        [0, 1, 2, 3].some((c) => Math.abs(data[i + c]! - data[c]!) > 10);
    if (!seen) return null;
    const framed = data[3]! > 16 || data[info.width * 4 - 1]! > 16;
    const raw = {
      raw: { width: info.width, height: info.height, channels: 4 as const },
    };
    const cropped = await sharp(data, raw)
      .trim()
      .png({ compressionLevel: 1 })
      .toBuffer();
    const placed = await sharp(cropped)
      .resize(framed ? 380 : 600, framed ? 395 : 450, {
        fit: framed ? 'cover' : 'inside',
        position: 'top',
      })
      .png({ compressionLevel: 1 })
      .toBuffer();
    return {
      dataUri: `data:image/png;base64,${placed.toString('base64')}`,
      framed,
    };
  } catch {
    return null;
  }
}
/** What a recap shows on the pick card of a capper's only pick. The rest of the card stays the same. */
export interface PickCardRecap {
  title: string;
  date: string;
  /** A win keeps the team's color and the large player. Anything else is plain, with a small one. */
  won: boolean;
  result: string;
  units: string;
  color: string;
}
/** The approved version B pick card. Null when a value is missing or would not fit in full. */
export function officialPickCard(
  p: OfficialPickView,
  context: TemplateContext,
  photo: PreparedPhoto | null = null,
  recap?: PickCardRecap,
): Card | null {
  parseRightsPolicy(context?.rightsPolicy);
  if (!complete(p)) return null;
  const d = new Drawing();
  const prop = p.market === 'player-prop',
    hero = p.market === 'game-total' ? undefined : p.team,
    { away, home } = p,
    pair = !hero && away && home ? { away, home } : null,
    shown = prop && hero ? photo : null,
    plain = !!recap && !recap.won;
  const first = hero?.color ?? away?.color ?? GOLD,
    second = hero?.color ?? home?.color ?? GOLD;
  const defs =
    (pair && !plain
      ? glow('g', first, 720, 120, 560, 0.85) +
        glow('h', second, 1120, 560, 560, 0.85)
      : hero && !plain
        ? glow('g', first, 900, 330, 640, 1) +
          glow('h', first, 1200, 675, 420, 0.3)
        : glow('g', GOLD, 1000, 300, 560, 0.28) +
          glow('h', GOLD, 1200, 675, 300, 0.1)) +
    `<linearGradient id="f" x1="0" x2="1"><stop offset="0" stop-color="${BLACK}" stop-opacity=".96"/><stop offset=".62" stop-color="${BLACK}" stop-opacity="0"/></linearGradient>` +
    '<linearGradient id="gold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F3D88C"/><stop offset="1" stop-color="#B98A2E"/></linearGradient>' +
    '<clipPath id="frame"><rect x="762" y="126" width="380" height="395" rx="18"/></clipPath>' +
    (plain && shown
      ? '<clipPath id="small"><circle cx="930" cy="330" r="140"/></clipPath>'
      : '');
  let b =
    '<rect width="1200" height="675" fill="url(#g)"/><rect width="1200" height="675" fill="url(#h)"/>';
  // Decoration only: these sit behind everything and are not layout boxes.
  if (pair && p.market === 'game-total')
    b += `<text x="400" y="530" font-family="Barlow Condensed" font-weight="700" font-size="540" fill="${WHITE}" opacity=".05">${xml(p.line!)}</text>`;
  else if (hero?.logo && !plain)
    b += prop
      ? picture(hero.logo, 600, -60, 700, 0.18)
      : picture(hero.logo, 560, -90, 860, 0.13);
  else if (!hero || plain) b += `<g opacity=".09">${emblem(700, 150, 360)}</g>`;
  b += '<rect width="1200" height="675" fill="url(#f)"/>';
  // Header.
  b +=
    emblem(56, 40, 34) +
    d.text('brand', 122, 64, 'UNIT TALK', {
      size: 19,
      weight: 600,
      tracking: 0.19,
    }).svg;
  const league = context.leagueLogos?.[p.league.toLowerCase()] ?? undefined;
  const mark = usableArt(
    league,
    `league:${p.league.toLowerCase()}`,
    context.rightsPolicy,
    context.scope,
  );
  if (mark) {
    d.boxes.push({ id: 'league', x: 1096, y: 28, width: 50, height: 50 });
    b += picture(mark.dataUri, 1096, 28, 50);
  }
  // A recap is about games that are over, so it has no start time.
  const starts = recap ? null : gameTimeLabel(p.startsAt);
  if (starts)
    b += d.text('starts', mark ? 1076 : 1144, 62, starts.toUpperCase(), {
      size: 34,
      weight: 600,
      tracking: 0.04,
      anchor: 'end',
    }).svg;
  const eyebrow = d.text('eyebrow', 76, 152, recap?.title ?? 'OFFICIAL PICK', {
    size: 28,
    weight: 600,
    tracking: 0.14,
    fill: GOLD,
  });
  b +=
    `<rect x="56" y="126" width="6" height="32" fill="${GOLD}"/>` +
    eyebrow.svg +
    (recap
      ? d.text('date', 76 + eyebrow.width + 14, 152, recap.date.toUpperCase(), {
          size: 28,
          weight: 600,
          tracking: 0.04,
          fill: '#C9CBD0',
        })
      : d.text('market', 278, 152, marketLabel(p).toUpperCase(), {
          size: 28,
          weight: 600,
          tracking: 0.06,
          fill: '#C9CBD0',
        })
    ).svg;
  // A recap's footer holds the result, so the odds and stake go above it. A bet on part of a game says so.
  if (recap)
    b += d.text(
      'meta',
      56,
      526,
      [p.period, oddsLabel(p.odds), stakeLabel(p.stakeUnits)]
        .filter(Boolean)
        .join('\u00a0\u00a0·\u00a0\u00a0'),
      { size: 32, width: 540, weight: 600, fill: '#C9CBD0' },
    ).svg;
  /** Keeps the bet clear of that line. */
  const above = (y: number): number => (recap ? Math.min(y, 492) : y);
  // The pick itself.
  if (p.market === 'game-total') {
    const up = recap ? 20 : 0;
    const side = d.text('side', 50, 330 - up, p.side!.toUpperCase(), {
      size: 190,
    });
    b +=
      side.svg +
      d.text('line', 50, 500 - up - (recap ? 4 : 0), String(p.line), {
        size: 190,
        width: 540,
        floor: 90,
        fill: GRADIENT,
      }).svg;
    const ax = 50 + side.width + 26;
    if (ax + 92 < 612)
      b += `<path d="${
        p.side === 'over'
          ? `M${ax} ${326 - up} L${ax + 46} ${250 - up} L${ax + 92} ${326 - up} Z`
          : `M${ax} ${250 - up} L${ax + 46} ${326 - up} L${ax + 92} ${250 - up} Z`
      }" fill="${GRADIENT}"/>`;
    if (pair) b += versus(d, pair, 613, 170, 250, 48);
  } else {
    const width = hero
      ? shown
        ? shown.framed
          ? 680
          : 540
        : 640
      : pair
        ? 600
        : 1060;
    const [top, big] = prop
      ? splitName(p.name)
      : hero
        ? [hero.city, hero.nickname]
        : ['', p.name];
    if (top)
      b += d.text('top', 54, 232, top.toUpperCase(), {
        size: 74,
        width,
        weight: 600,
        fill: SOFT,
      }).svg;
    const name = big.toUpperCase();
    const main = d.text(
      'name',
      50,
      (size) =>
        top
          ? // An accent on a capital needs room below the line above it.
            Math.round(
              Math.max(
                310 + size * 0.4,
                accented(name) ? 244 + size * 0.93 : 0,
              ),
            )
          : Math.round(268 + size * 0.4),
      name,
      { size: top ? 172 : 150, width, floor: 48 },
    );
    b += main.svg;
    const bet = betLabel(p).toUpperCase(),
      short = bet.length <= 6;
    b += d.text(
      'bet',
      54,
      above(
        top
          ? short
            ? Math.max(main.y + 104, 480)
            : Math.max(main.y + 88, 456)
          : main.y + (short ? 120 : 104),
      ),
      bet,
      { size: short ? 112 : 76, width, floor: 34, fill: GRADIENT },
    ).svg;
    if (pair) b += versus(d, pair, 690, 215, 210, 44);
    else if (plain && shown) {
      d.boxes.push({ id: 'photo', x: 790, y: 190, width: 280, height: 280 });
      b +=
        `<circle cx="930" cy="330" r="140" fill="${hero?.color ?? '#3A3C42'}"/>` +
        `<image href="${shown.dataUri}" x="790" y="190" width="280" height="280" preserveAspectRatio="xMidYMin slice" clip-path="url(#small)"/>`;
      if (hero?.logo)
        b +=
          `<circle cx="1034" cy="434" r="44" fill="${BLACK}"/>` +
          picture(hero.logo, 1002, 402, 64);
    } else if (plain && hero) b += d.mark('hero', hero, 790, 190, 280);
    else if (shown) {
      if (shown.framed) {
        d.boxes.push({ id: 'photo', x: 760, y: 124, width: 384, height: 399 });
        b += `<image href="${shown.dataUri}" x="762" y="126" width="380" height="395" clip-path="url(#frame)"/><rect x="762" y="126" width="380" height="395" rx="18" fill="none" stroke="${GOLD}" stroke-width="4"/>`;
      } else {
        d.boxes.push({ id: 'photo', x: 600, y: 95, width: 600, height: 450 });
        b += `<image href="${shown.dataUri}" x="600" y="95" width="600" height="450" preserveAspectRatio="xMidYMax meet"/>`;
      }
    } else if (hero && !prop) b += d.mark('hero', hero, 742, 138, 400);
    else if (hero && !hero.logo) b += d.mark('hero', hero, 742, 138, 400);
  }
  // Footer.
  b += `<rect x="0" y="545" width="1200" height="130" fill="#000" fill-opacity=".55"/>${recap ? `<rect x="0" y="545" width="1200" height="3" fill="${recap.color}"/>` : `<rect x="0" y="545" width="1200" height="2" fill="${GOLD}" fill-opacity=".7"/>`}`;
  const label = (id: string, x: number, value: string, end = false): string =>
    d.text(`${id}-label`, x, 585, value, {
      size: 19,
      weight: 600,
      fill: MUTE,
      ...(end ? { anchor: 'end' as const } : {}),
    }).svg;
  if (recap)
    b +=
      label('result', 56, 'RESULT') +
      d.text('result', 56, 642, recap.result, {
        size: 60,
        width: 168,
        floor: 30,
        fill: recap.color,
      }).svg +
      label('units', 236, 'UNITS') +
      d.text('units', 236, 642, recap.units, {
        size: 60,
        width: 236,
        floor: 30,
        fill: recap.color,
      }).svg;
  else
    b +=
      label('odds', 56, 'ODDS') +
      d.text('odds', 56, 642, oddsLabel(p.odds), {
        size: 60,
        width: 168,
        floor: 30,
      }).svg +
      label('stake', 236, 'STAKE') +
      d.text('stake', 236, 642, stakeLabel(p.stakeUnits).toUpperCase(), {
        size: 60,
        width: 236,
        floor: 30,
        fill: GRADIENT,
      }).svg;
  if (hero && away && home) {
    const small = (id: string, team: BrandedTeam, x: number): number => {
      if (team.logo) b += d.mark(`${id}-logo`, team, x, 596, 52);
      const at = x + (team.logo ? 62 : 0);
      const code = d.text(`${id}-code`, at, 637, team.code, { size: 42 });
      b += code.svg;
      return at + code.width + 14;
    };
    b += MATCHUP_RULE + label('matchup', 520, 'MATCHUP');
    const at = small('away', away, 516);
    b += d.text('at', at, 635, '@', { size: 30, weight: 600, fill: GOLD }).svg;
    small('home', home, at + 38);
  } else {
    const game = pair
      ? `${pair.away.nickname} @ ${pair.home.nickname}`
      : p.matchup;
    if (game)
      b +=
        MATCHUP_RULE +
        label('matchup', 520, 'MATCHUP') +
        d.text('matchup', 520, 637, game, {
          size: 38,
          width: 390,
          floor: 16,
          weight: 600,
        }).svg;
  }
  b +=
    label('capper', 1144, 'CAPPER', true) +
    d.text('capper', 1144, 637, p.capper, {
      size: 36,
      width: 210,
      floor: 16,
      weight: 600,
      anchor: 'end',
    }).svg;
  if (d.cut) return null;
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675">${context.fontCss ? `<style>${context.fontCss}</style>` : ''}<defs>${defs}</defs><rect width="1200" height="675" fill="${BLACK}"/>${b}<rect width="1200" height="5" fill="${GOLD}"/></svg>`,
    width: 1200,
    height: 675,
    altText: officialPickAlt(p),
    rightsPolicy: context.rightsPolicy,
    assets: [],
    boxes: d.boxes,
    templateId: 'official-pick',
    templateVersion: OFFICIAL_PICK_VERSION,
  };
}
const MATCHUP_RULE =
  '<rect x="490" y="572" width="1" height="76" fill="#3A3C42"/>';
function versus(
  d: Drawing,
  { away, home }: { away: BrandedTeam; home: BrandedTeam },
  x: number,
  y: number,
  side: number,
  codeSize: number,
): string {
  const right = side === 250 ? 895 : 940,
    middle = (x + side + right) / 2,
    under = y + side + (side === 250 ? 72 : 53);
  const code = (id: string, team: BrandedTeam, at: number): string =>
    // Without a logo the code is already drawn large in its place.
    team.logo
      ? d.text(`${id}-code`, at + side / 2, under, team.code, {
          size: codeSize,
          anchor: 'middle',
        }).svg
      : '';
  return (
    d.mark('away-logo', away, x, y, side) +
    d.mark('home-logo', home, right, y, side) +
    d.text('at', middle, y + side / 2 + 20, '@', {
      size: side === 250 ? 34 : 40,
      weight: 600,
      fill: GOLD,
      anchor: 'middle',
    }).svg +
    code('away', away, x) +
    code('home', home, right)
  );
}
/** A player's first name goes on the smaller line and the rest below it. */
function splitName(name: string): [string, string] {
  const words = name.trim().split(/\s+/u);
  return words.length < 2
    ? ['', words[0] ?? '']
    : [words[0]!, words.slice(1).join(' ')];
}
