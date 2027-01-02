/**
 * The card for an update on a published pick: too late to bet, the market turned, or a hedge.
 *
 * It belongs to the pick card's family and is made from its parts. The owner approved the look on
 * January 1, 2027, with one plain line at the bottom. That line is `plainLine`, so its words can
 * change without touching the drawing. The full explanation is in the saved text.
 * A warning is drawn in grey, so nobody takes it for a new pick.
 */
import { parseRightsPolicy } from './art-rights.js';
import { usableArt } from './asset.js';
import { emblem } from './brand.js';
import { measure } from './layout.js';
import {
  betLabel,
  Drawing,
  glow,
  marketLabel,
  oddsLabel,
  picture,
  type PreparedPhoto,
} from './official-pick.js';
import type { Card, OfficialPickView, TemplateContext } from './types.js';
export const PICK_ALERT_VERSION = '2.0.0';
/** A price at one book, from the side it is for. */
export interface AlertPrice {
  line: number | null;
  odds: number;
  book: string;
}
/** What the card says, as the alert saved it. */
export type PickAlertView = {
  pick: OfficialPickView;
  /** The saved message, read to people who can't see the picture. */
  altText: string;
  /** When the game starts, such as `Fri, Jan 2 · 7:30 PM ET`. */
  starts?: string | null;
} & (
  | {
      alert: 'late' | 'turned';
      now: AlertPrice;
      books: number;
      /** Wins lost in 100 by betting it now. Null when this line isn't measured. */
      costs: number | null;
      /** The capper's own limit, which decides in place of the cost. */
      limit?: string;
      /** What the price now needs to break even, when only the price moved. */
      breakEven?: number | null;
      /** The estimate also rests on past NBA results. */
      pastResults?: boolean;
      /** Our estimate of wins in 100 for the posted bet, and what its price needs. */
      fair: number | null;
      needed: number;
    }
  | {
      alert: 'moved' | 'steam';
      now: AlertPrice;
      books: number;
      /** The saved words, because the worker reads them from the same place as the message. */
      words: { why: string; out: string };
    }
  | {
      alert: 'both';
      other: AlertPrice;
      wins: [first: number, last: number];
      chance: number;
    }
  | {
      alert: 'covered';
      other: AlertPrice;
      against: number;
      ahead: number;
      push: boolean;
    }
);
const GOLD = '#C9A24B',
  WHITE = '#FFFFFF',
  SOFT = '#DADCE0',
  MUTE = '#A6A9B0',
  BLACK = '#0A0A0B';
/** Not the win green or the loss red: an update says nothing about the result. */
const TONES = {
  late: '#FFB224',
  turned: '#FF6A3D',
  moved: '#B9C7DD',
  steam: '#A99BFF',
  both: '#45C8F0',
  covered: '#45C8F0',
} as const;
const HEADLINES = {
  late: 'TOO LATE TO BET',
  turned: 'MARKET TURNED',
  moved: 'LINE MOVED',
  steam: 'SEVERAL BOOKS MOVED',
  both: 'BOTH CAN WIN',
  covered: 'BOTH SIDES COVERED',
} as const;
const HEIGHT = 622;
/** Where the words on the left end and the player begins. */
const RIGHT = 752;

type Warning = Extract<PickAlertView, { costs: number | null }>;
/** Its words come with it, so they match the saved message. */
const hasWords = (a: PickAlertView): a is Extract<PickAlertView, { words: object }> =>
  a.alert === 'moved' || a.alert === 'steam';
const isWarning = (a: PickAlertView): a is Warning =>
  a.alert === 'late' || a.alert === 'turned';
/** The small line under the numbers: what they mean, and where an estimate comes from. */
function reason(p: OfficialPickView, a: PickAlertView): string {
  if (hasWords(a)) return a.words.why;
  if (a.alert === 'both') return `We estimate both win ${a.chance} times in 100, from past NBA results.`;
  if (a.alert === 'covered')
    return a.push
      ? `A ${p.market === 'moneyline' ? 'tie' : 'push'} returns both bets.`
      : `$100 and ${dollars(a.against)} in, at least $${Math.floor(100 + a.against + a.ahead)} back, whoever wins.`;
  if (a.alert === 'turned')
    return a.fair === null
      ? 'No book we checked still has our number.'
      : `Posted bet: we estimate ${a.fair} in 100 from ${a.pastResults ? 'odds, past results' : 'the books’ odds'}. Needs ${a.needed}.`;
  if (a.limit) return `The capper’s limit was ${a.limit}.`;
  if (a.costs === null) return 'Every book we checked has a harder number.';
  if (a.breakEven) return `It now needs ${a.breakEven} wins in 100 to break even, up from ${a.needed}.`;
  return `We estimate it costs ${a.costs} wins in 100 now, from ${a.pastResults ? 'odds and past results' : 'the books’ odds'}.`;
}
/** The one plain line at the bottom. It must be true every time it is shown. */
function plainLine(p: OfficialPickView, a: PickAlertView): string {
  if (isWarning(a))
    return a.alert === 'late'
      ? 'Haven’t bet it? Skip it. No book we checked still has the posted bet.'
      : 'The market moved away from our side. Check the news before you bet.';
  if (hasWords(a)) return a.words.out;
  const named = other(p, a.other);
  const side = named.startsWith('Other side')
    ? named.replace('Other side', 'the other side')
    : p.market === 'moneyline' || p.market === 'spread'
      ? `the ${named}`
      : named;
  if (a.alert === 'both') return `Got the posted bet? Adding ${side} wins both if it lands ${landing(a.wins)}.`;
  // True only at this price, which can change after it was read.
  return `Got the posted bet? ${dollars(a.against)} at ${oddsLabel(a.other.odds)} on ${side} per $100 ends at least $${a.ahead} up${a.push ? `, unless it ${p.market === 'moneyline' ? 'ends tied' : 'pushes'}` : ''}.`;
}
const dollars = (amount: number): string => `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
const landing = ([first, last]: readonly [number, number]): string =>
  first === last ? `on ${first}` : `${first} to ${last}`;
/** Two lines of about the same length, or null when the text needs more. */
function twoLines(text: string, size: number, width: number): string[] | null {
  const parts = text.split(' ');
  const wide = (value: string): number =>
    measure(value, size, 'BarlowCondensed-SemiBold');
  if (wide(text) <= width * 0.8) return [text];
  let best: string[] | null = null,
    shortest = Infinity;
  for (let i = 1; i < parts.length; i++) {
    const lines = [parts.slice(0, i).join(' '), parts.slice(i).join(' ')];
    const longest = Math.max(...lines.map(wide));
    if (longest <= width && longest < shortest)
      [best, shortest] = [lines, longest];
  }
  return best;
}
const SHORT: readonly [RegExp, string][] = [
  [/\bPoints\b/gu, 'Pts'],
  [/\bRebounds\b/gu, 'Reb'],
  [/\bAssists\b/gu, 'Ast'],
];
/** A combined stat is shortened when the line would not fit. */
const shorter = (text: string): string =>
  SHORT.reduce((value, [word, short]) => value.replace(word, short), text);
function subject(p: OfficialPickView): string {
  if (p.market === 'game-total') {
    const game =
      p.away && p.home
        ? `${p.away.nickname} @ ${p.home.nickname}`
        : (p.matchup ?? '');
    return `${game} ${betLabel(p)}`.trim();
  }
  return `${p.market !== 'player-prop' && p.team ? p.team.name : p.name} ${betLabel(p)}`;
}
/** The same bet label with another line, or for the other side. */
function other(p: OfficialPickView, price: AlertPrice): string {
  if (p.market === 'moneyline' || p.market === 'spread') {
    const opponent =
      p.team && p.away && p.home
        ? p.team.code === p.away.code
          ? p.home.nickname
          : p.away.nickname
        : 'Other side';
    return p.market === 'moneyline'
      ? opponent
      : `${opponent} ${price.line! > 0 ? '+' : ''}${price.line}`;
  }
  return `${p.side === 'over' ? 'Under' : 'Over'} ${price.line}`;
}
const own = (p: OfficialPickView): string =>
  p.market === 'moneyline'
    ? (p.team?.nickname ?? p.name)
    : p.market === 'spread'
      ? `${p.team?.nickname ?? p.name} ${betLabel(p)}`
      : `${p.side === 'over' ? 'Over' : 'Under'} ${p.line}`;

interface Side {
  label: string;
  big: string;
  top?: string;
  under?: string;
  fill: string;
}
/** Two numbers side by side, as large as fits. */
function numbers(
  d: Drawing,
  from: Side,
  to: Side,
  between: 'arrow' | 'plus',
  tone: string,
): string {
  const bold = 'BarlowCondensed-Bold',
    semi = 'BarlowCondensed-SemiBold';
  const row = (s: Side, size: number): number => {
    const beside = Math.max(
      s.top ? measure(s.top, 48, bold) : 0,
      s.under ? measure(s.under, 34, semi) : 0,
    );
    return measure(s.big, size, bold) + (beside ? 12 + beside : 0);
  };
  const wide = (s: Side, size: number): number =>
    Math.max(row(s, size), measure(s.label, 28, semi));
  const gap = 100;
  let size = 124;
  while (size > 70 && 56 + row(from, size) + gap + wide(to, size) > RIGHT)
    size -= 2;
  // Lined up with the two-column cards when there is room.
  const second = Math.max(
    56 + Math.max(row(from, size) + gap, measure(from.label, 28, semi) + 30),
    Math.min(424, RIGHT - wide(to, size)),
  );
  if (second + wide(to, size) > RIGHT + 4) d.cut = true;
  const side = (id: string, x: number, s: Side): string => {
    const big = d.text(`${id}-number`, x - 3, 434, s.big, { size, fill: s.fill });
    const at = x + big.width + 9;
    return (
      d.text(`${id}-label`, x, 330, s.label, {
        size: 28,
        weight: 600,
        fill: MUTE,
      }).svg +
      big.svg +
      (s.top
        ? d.text(`${id}-price`, at, 388, s.top, { size: 48, fill: s.fill }).svg
        : '') +
      (s.under
        ? d.text(`${id}-book`, at, 433, s.under, {
            size: 34,
            weight: 600,
            fill: SOFT,
          }).svg
        : '')
    );
  };
  const x = (56 + row(from, size) + second) / 2;
  return (
    side('from', 56, from) +
    (between === 'plus'
      ? `<path d="M${x} 372v40M${x - 20} 392h40" stroke="${MUTE}" stroke-width="7" stroke-linecap="round"/>`
      : `<path d="M${x - 26} 392h48M${x + 4} 370l22 22l-22 22" fill="none" stroke="${tone}" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>`) +
    side('to', second, to)
  );
}
/** Where the two bets overlap: the results that win both. */
function range(
  d: Drawing,
  p: OfficialPickView,
  a: Extract<PickAlertView, { alert: 'both' }>,
  tone: string,
): string {
  const left = 56,
    right = 716,
    from = 290,
    to = 482;
  const posted = `${own(p).toUpperCase()}   ${oddsLabel(p.odds)} posted`,
    offered = `${other(p, a.other).toUpperCase()}   ${oddsLabel(a.other.odds)} ${a.other.book}`;
  const over = p.side === 'over';
  const bar = (x: number, y: number, fill: string, id: string, text: string) =>
    `<rect x="${x}" y="${y}" width="${to - left}" height="42" rx="6" fill="${fill}"/>` +
    d.text(id, x + 14, y + 33, text, {
      size: 34,
      width: to - left - 28,
      floor: 26,
      fill: BLACK,
    }).svg;
  const wins =
    a.wins[0] === a.wins[1] ? `${a.wins[0]}` : `${a.wins[0]} to ${a.wins[1]}`;
  return (
    `<rect x="${from}" y="306" width="${to - from}" height="150" rx="8" fill="${tone}" fill-opacity=".2"/>` +
    bar(from, 306, over ? 'url(#gold)' : tone, 'over', over ? posted : offered) +
    bar(left, 354, over ? tone : 'url(#gold)', 'under', over ? offered : posted) +
    d.text('wins', (from + to) / 2, 446, wins, {
      size: 54,
      width: to - from - 12,
      floor: 34,
      anchor: 'middle',
    }).svg +
    d.text('one-left', left, 444, 'ONE WINS', { size: 30, weight: 600, fill: MUTE })
      .svg +
    d.text('one-right', right, 444, 'ONE WINS', {
      size: 30,
      weight: 600,
      fill: MUTE,
      anchor: 'end',
    }).svg
  );
}
/** Null when something would not fit in full: the update is then posted as text. */
export function pickAlertCard(
  a: PickAlertView,
  context: TemplateContext,
  photo: PreparedPhoto | null = null,
): Card | null {
  parseRightsPolicy(context?.rightsPolicy);
  const p = a.pick,
    d = new Drawing(),
    tone = TONES[a.alert],
    warning = isWarning(a) || hasWords(a);
  const hero = p.market === 'game-total' ? undefined : p.team,
    pair = !hero && p.away && p.home ? [p.away, p.home] : null,
    shown = p.market === 'player-prop' && hero ? photo : null,
    color = hero?.color ?? p.away?.color ?? GOLD;
  const full = subject(p),
    name =
      measure(full.toUpperCase(), 34, 'BarlowCondensed-Bold') > 660
        ? shorter(full)
        : full;
  const defs =
    (warning
      ? glow('g', tone, 985, 300, 430, 0.5) + glow('h', '#3A3C42', 1200, 560, 420, 0.4)
      : glow('g', color, 980, 300, 520, 1) +
        glow('h', p.home && pair ? p.home.color : color, 1200, 560, 420, 0.4)) +
    `<linearGradient id="f" x1="0" x2="1"><stop offset=".3" stop-color="${BLACK}" stop-opacity=".97"/><stop offset=".72" stop-color="${BLACK}" stop-opacity="0"/></linearGradient>` +
    '<linearGradient id="gold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F3D88C"/><stop offset="1" stop-color="#B98A2E"/></linearGradient>' +
    '<clipPath id="frame"><rect x="800" y="110" width="340" height="353" rx="18"/></clipPath>' +
    '<filter id="grey" color-interpolation-filters="sRGB"><feColorMatrix type="matrix" values=".17 .56 .06 0 0 .17 .56 .06 0 0 .17 .56 .06 0 0 0 0 0 1 0"/></filter>';
  const grey = (svg: string): string =>
    warning ? `<g filter="url(#grey)">${svg}</g>` : svg;
  let b =
    '<rect width="1200" height="675" fill="url(#g)"/><rect width="1200" height="675" fill="url(#h)"/>';
  // Art sits behind the words: none of it is a layout box, and a fade keeps the words clear of it.
  if (shown) {
    if (hero?.logo) b += picture(hero.logo, 640, -50, 640, warning ? 0.07 : 0.18);
    b += grey(
      shown.framed
        ? `<image href="${shown.dataUri}" x="800" y="110" width="340" height="353" preserveAspectRatio="xMidYMin slice" clip-path="url(#frame)"/>`
        : `<image href="${shown.dataUri}" x="690" y="96" width="556" height="417" preserveAspectRatio="xMidYMax meet"/>`,
    );
  } else if (hero?.logo) b += grey(picture(hero.logo, 772, 100, 384));
  else if (pair?.every((team) => team.logo))
    b += grey(
      picture(pair[0]!.logo!, 772, 110, 220) + picture(pair[1]!.logo!, 944, 272, 220),
    );
  else b += `<g opacity=".12">${emblem(780, 170, 260)}</g>`;
  b += '<rect width="1200" height="675" fill="url(#f)"/>';
  b +=
    emblem(56, 36, 34) +
    d.text('brand', 122, 60, 'UNIT TALK', { size: 19, weight: 600, tracking: 0.19 })
      .svg;
  const key = p.league.toLowerCase();
  const mark = usableArt(
    context.leagueLogos?.[key],
    `league:${key}`,
    context.rightsPolicy,
    context.scope,
  );
  if (mark) {
    d.boxes.push({ id: 'league', x: 1096, y: 26, width: 50, height: 50 });
    b += picture(mark.dataUri, 1096, 26, 50);
  }
  const by = `PICK BY ${p.capper}`.toUpperCase();
  const fits = (size: number, tracking: number): boolean =>
    measure(by, size, 'BarlowCondensed-SemiBold', tracking * size) <= 420;
  let bySize = 30;
  const spacing = fits(bySize, 0.14) ? 0.14 : 0.02;
  while (bySize > 22 && !fits(bySize, spacing)) bySize--;
  if (!fits(bySize, spacing)) return null;
  if (a.starts)
    b += d.text('starts', mark ? 1076 : 1144, 60, a.starts.toUpperCase(), {
      size: 30,
      weight: 600,
      tracking: 0.04,
      anchor: 'end',
    }).svg;
  const eyebrow = d.text('eyebrow', 76, 124, by, {
    size: bySize,
    weight: 600,
    tracking: spacing,
    fill: tone,
  });
  b +=
    `<rect x="56" y="98" width="6" height="32" fill="${tone}"/>` +
    eyebrow.svg +
    d.text('market', 76 + eyebrow.width + 14, 124, marketLabel(p).toUpperCase(), {
      size: 30,
      weight: 600,
      tracking: 0.06,
      fill: '#C9CBD0',
    }).svg +
    d.text('headline', 52, 228, HEADLINES[a.alert], {
      size: 116,
      width: 680,
      floor: 60,
      fill: tone,
    }).svg +
    d.text('pick', 56, 282, name.toUpperCase(), { size: 46, width: 660, floor: 28 })
      .svg;
  if (a.alert === 'both') b += range(d, p, a, tone);
  else if (a.alert === 'covered')
    b += numbers(
      d,
      { label: `${own(p)}, posted`.toUpperCase(), big: oddsLabel(p.odds), fill: '#F0CF7E' },
      {
        label: `${other(p, a.other)}, ${a.other.book}`.toUpperCase(),
        big: oddsLabel(a.other.odds),
        fill: tone,
      },
      'plus',
      tone,
    );
  else if (isWarning(a) || hasWords(a)) {
    // The line is the big number, unless only the price moved.
    const line = (value: number): string =>
      p.market === 'spread' ? (value === 0 ? 'PK' : oddsLabel(value)) : `${value}`;
    const byLine = a.now.line !== null && a.now.line !== p.line;
    const label =
      a.books === 1
        ? `NOW, ONLY AT ${a.now.book.toUpperCase()}`
        : a.alert === 'moved'
          ? `CLOSEST OF ${a.books} BOOKS NOW`
        : a.alert === 'late' || a.alert === 'steam'
          ? `BEST OF ${a.books} BOOKS NOW`
          : `EASIER AT ${a.books === 2 ? 'BOTH' : `ALL ${a.books}`} BOOKS NOW`;
    b += numbers(
      d,
      {
        label: 'POSTED',
        big: byLine ? line(p.line!) : oddsLabel(p.odds),
        ...(byLine ? { top: oddsLabel(p.odds) } : {}),
        fill: '#B9BCC3',
      },
      {
        label,
        big: byLine ? line(a.now.line!) : oddsLabel(a.now.odds),
        ...(byLine ? { top: oddsLabel(a.now.odds) } : {}),
        ...(a.books === 1 ? {} : { under: a.now.book }),
        fill: WHITE,
      },
      'arrow',
      tone,
    );
  }
  const curly = (text: string): string => text.replace(/'/gu, '’');
  b +=
    d.text('why', 56, 499, curly(reason(a.pick, a)), { size: 36, width: 690, floor: 28, weight: 600 })
      .svg +
    `<rect x="0" y="520" width="1200" height="${HEIGHT - 520}" fill="#000" fill-opacity=".78"/>` +
    `<rect x="0" y="520" width="1200" height="3" fill="${tone}"/>`;
  const line = curly(plainLine(p, a));
  const lineFits = (size: number): boolean => measure(line, size, 'BarlowCondensed-SemiBold') <= 1088;
  let size = 46;
  while (size > 38 && !lineFits(size)) size--;
  const lines = lineFits(size) ? [line] : twoLines(line, (size = 36), 1088);
  if (!lines) return null;
  lines.forEach((value, i) => {
    b += d.text(`line-${i}`, 56, (lines.length === 1 ? 588 : 565) + i * 42, value, { size, weight: 600 }).svg;
  });
  if (d.cut) return null;
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${HEIGHT}" viewBox="0 0 1200 ${HEIGHT}">${context.fontCss ? `<style>${context.fontCss}</style>` : ''}<defs>${defs}</defs><rect width="1200" height="675" fill="${BLACK}"/>${b}<rect width="1200" height="5" fill="${GOLD}"/></svg>`,
    width: 1200,
    height: HEIGHT,
    altText: a.altText,
    rightsPolicy: context.rightsPolicy,
    assets: [],
    boxes: d.boxes,
    templateId: 'pick-alert',
    templateVersion: PICK_ALERT_VERSION,
  };
}
