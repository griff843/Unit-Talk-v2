import { emblem } from './brand.js';
import { COLORS as C, TEAM_COLORS } from './tokens.js';
import {
  fit,
  xml,
  DISPLAY,
  BODY,
  type Face,
  type LayoutBox,
} from './layout.js';
import { usableArt, type CachedArt } from './asset.js';
import { RIGHTS_POLICY } from './art-rights.js';
import {
  pickAlt,
  settlementAlt,
  recapAlt,
  recapMetrics,
  performanceAlt,
  units,
  odds,
  decimal,
  percent,
} from './alt-text.js';
import type {
  Card,
  TemplateContext,
  PickView,
  SettlementView,
  RecapSummary,
  PerformanceRow,
} from './types.js';
export const TEMPLATE_VERSION = '2.0.0';
const defaultContext: TemplateContext = { rightsPolicy: RIGHTS_POLICY };
/** Each text run records its measured bounds for mechanical layout verification. */
class Canvas {
  boxes: LayoutBox[] = [];
  assets: { participantId: string; rightsStatus: CachedArt['rightsStatus'] }[] =
    [];
  constructor(readonly context: TemplateContext) {}
  text(
    id: string,
    x: number,
    y: number,
    value: string | number,
    width: number,
    size = 24,
    floor = 16,
    color: string = C.white,
    face: Face = DISPLAY,
  ): string {
    const f = fit(String(value), width, size, floor, face);
    this.boxes.push({
      id,
      x,
      y: y - f.size,
      width: f.width,
      height: f.size * 1.2,
    });
    return `<text x="${x}" y="${y}" font-family="${face === BODY ? 'Barlow' : 'Barlow Condensed'}" font-weight="600" font-size="${f.size}" fill="${color}">${xml(f.text)}</text>`;
  }
  image(
    id: string,
    art: CachedArt | undefined,
    participantId: string,
    x: number,
    y: number,
    width: number,
    height: number,
  ): string {
    const usable = usableArt(
      art,
      participantId,
      this.context.rightsPolicy,
      this.context.scope,
    );
    if (!usable) return '';
    this.assets.push({ participantId, rightsStatus: usable.rightsStatus });
    this.boxes.push({ id, x, y, width, height });
    return `<image x="${x}" y="${y}" width="${width}" height="${height}" href="${usable.dataUri}" preserveAspectRatio="xMidYMid meet"/>`;
  }
  frame(
    id: string,
    body: string,
    altText: string,
    right: string,
    height = 675,
  ): Card {
    const brand =
      emblem(56, 46, 34) +
      `<text x="122" y="69" font-family="Barlow Condensed" font-weight="600" font-size="19" letter-spacing=".19em" fill="${C.white}">UNIT TALK</text>`;
    const header = this.text('header', 790, 70, right, 354, 20, 16, C.mute);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${height}" viewBox="0 0 1200 ${height}"><style>${this.context.fontCss ?? ''}</style>${rect(0, 0, 1200, height, C.black)}${rect(0, 0, 1200, 4, C.gold)}${brand}${header}${rect(56, 104, 1088, 1, C.rule)}${body}</svg>`;
    if (
      /\b(confidence|edge|probability|ev|clv|lock)\b/i.test(
        svg
          .replace(/<style>[\s\S]*?<\/style>/g, '')
          .replace(/href="data:[^"]*"/g, '') +
          ' ' +
          altText,
      )
    )
      throw new Error('Forbidden presentation term');
    return {
      svg,
      width: 1200,
      height,
      altText,
      rightsPolicy: this.context.rightsPolicy,
      assets: this.assets,
      boxes: this.boxes,
      templateId: id,
      templateVersion: TEMPLATE_VERSION,
    };
  }
}
const rect = (
  x: number,
  y: number,
  w: number,
  h: number,
  fill: string,
): string =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}"/>`;
export function leagueKey(p: PickView): string | undefined {
  if (p.market === 'parlay') return undefined;
  const key = (
    p.sport.toUpperCase() === 'MMA' ? p.promotion : (p.league ?? p.sport)
  )?.toLowerCase();
  return key &&
    [
      'nba',
      'nfl',
      'mlb',
      'nhl',
      'wnba',
      'ufc',
      'pfl',
      'mls',
      'ncaaf',
      'ncaab',
    ].includes(key)
    ? key
    : undefined;
}
function leagueMark(c: Canvas, p: PickView, x: number, y: number): string {
  const key = leagueKey(p);
  const image = key
    ? c.image(
        'league',
        c.context.leagueLogos?.[key],
        `league:${key}`,
        x - 6,
        y - 6,
        48.6,
        48.6,
      )
    : '';
  if (image) return image;
  const label = (
    p.sport === 'MMA' ? (p.promotion ?? 'MMA') : (p.league ?? p.sport)
  ).toUpperCase();
  return (
    `<rect x="${x}" y="${y}" width="88" height="30" fill="none" stroke="${C.gold}"/>` +
    c.text('league-badge', x + 8, y + 22, label, 72, 20, 14, C.gold)
  );
}
function panel(c: Canvas, p: PickView): { body: string; hasArt: boolean } {
  let body = rect(784, 176, 360, 400, C.panel) + rect(784, 176, 360, 5, C.gold);
  if (p.market === 'parlay')
    return {
      body:
        body +
        c.text(
          'leg-count',
          812,
          390,
          `${p.legs?.length ?? 0} LEGS`,
          304,
          76,
          40,
        ),
      hasArt: false,
    };
  const art = c.image(
    'participant-art',
    p.art,
    p.participantId,
    810,
    258,
    308,
    260,
  );
  body += leagueMark(c, p, art ? 812 : 1028, 208);
  if (art) return { body: body + art, hasArt: true };
  body += c.text('matchup-label', 812, 230, 'MATCHUP', 190, 18, 16, C.mute);
  [p.away, p.home].forEach((t, i) => {
    if (!t) return;
    const y = 318 + i * 140,
      picked =
        p.pickedSide === (i === 0 ? 'away' : 'home') &&
        p.market !== 'player-prop';
    const logo = c.image(`team-${i}`, t.art, t.id, 808, y - 42, 44, 50);
    body += logo || rect(812, y - 42, 14, 54, TEAM_COLORS[t.id] ?? C.graphite);
    body += c.text(
      `abbr-${i}`,
      862,
      y,
      t.abbreviation,
      picked ? 170 : 252,
      54,
      24,
    );
    body += c.text(
      `team-name-${i}`,
      812,
      y + 34,
      t.name,
      304,
      19,
      14,
      C.mute,
      BODY,
    );
    if (!p.individual && p.sport !== 'MMA')
      body += c.text(
        `side-${i}`,
        862,
        y - 66,
        i ? 'HOME' : 'AWAY',
        86,
        15,
        12,
        C.mute,
      );
    if (picked)
      body +=
        rect(1046, y - 28, 70, 28, C.gold) +
        c.text(`pick-tag-${i}`, 1058, y - 8, 'PICK', 46, 19, 16, C.black);
  });
  body += c.text(
    'versus',
    812,
    398,
    p.individual || p.sport === 'MMA' ? 'VS' : '@',
    60,
    22,
    18,
    C.gold,
  );
  if (p.startsAt)
    body += c.text('start', 812, 548, p.startsAt, 304, 18, 14, C.mute);
  return { body, hasArt: false };
}
export function pickCard(
  p: PickView,
  context: TemplateContext = defaultContext,
): Card {
  const c = new Canvas(context),
    art = panel(c, p);
  let body = c.text(
    'eyebrow',
    56,
    150,
    `${p.market === 'parlay' ? 'PARLAY' : p.sport.toUpperCase() + ' · ' + p.market.toUpperCase()}${p.synthetic ? ' · SYNTHETIC' : ''}`,
    688,
    22,
    16,
    C.gold,
  );
  body += c.text('headline', 56, 246, p.headline, 688, 76, 40);
  body += c.text('market', 56, 306, p.marketLine, 688, 40, 24, C.mute);
  if (art.hasArt && p.away && p.home && p.market !== 'parlay')
    body += c.text(
      'event',
      56,
      350,
      `${p.away.name} vs ${p.home.name}`,
      688,
      23,
      16,
      C.mute,
      BODY,
    );
  if (p.legs) {
    const visible = p.legs.slice(0, 4);
    visible.forEach((leg, i) => {
      body += c.text(
        `leg-${i}`,
        56,
        350 + i * 24,
        `${i + 1}. ${leg}`,
        688,
        20,
        16,
        C.mute,
      );
    });
    if (p.legs.length > 4)
      body += c.text(
        'more-legs',
        56,
        450,
        `+${p.legs.length - 4} more · full list in native text`,
        688,
        18,
        16,
        C.gold,
      );
  }
  body +=
    c.text('odds-label', 56, 488, 'ODDS', 180, 18, 16, C.mute) +
    c.text('odds', 56, 542, odds(p.odds), 210, 46, 28);
  body +=
    c.text('stake-label', 306, 488, 'STAKE', 180, 18, 16, C.mute) +
    c.text(
      'stake',
      306,
      542,
      p.stakeUnits === null ? 'UNKNOWN' : `${decimal(p.stakeUnits)}u`,
      210,
      46,
      24,
    );
  body +=
    rect(56, 565, 688, 1, C.rule) +
    c.text('capper', 56, 610, `CAPPER ${p.capper}`, 688, 20, 16, C.mute);
  return c.frame('pick', body + art.body, pickAlt(p), `PICK · ${p.id}`);
}
export function settlementCard(
  s: SettlementView,
  context: TemplateContext = defaultContext,
): Card {
  const c = new Canvas(context),
    p = s.pick;
  let body =
    c.text(
      'eyebrow',
      56,
      150,
      p.synthetic ? 'SETTLEMENT · SYNTHETIC' : 'SETTLEMENT',
      800,
      22,
      18,
      C.gold,
    ) + (p.market === 'parlay' ? '' : leagueMark(c, p, 1084, 125));
  body +=
    rect(56, 190, 8, 120, C[s.result]) +
    c.text('result', 84, 290, s.result.toUpperCase(), 650, 108, 50);
  body +=
    c.text('units-label', 850, 210, 'UNITS', 260, 20, 16, C.mute) +
    c.text('units', 850, 300, units(s.profitLossUnits), 294, 80, 36);
  body +=
    c.text('headline', 56, 390, p.headline, 850, 60, 32) +
    c.text('market', 56, 444, p.marketLine, 850, 34, 22, C.mute);
  if (p.market !== 'parlay' && p.away && p.home)
    body += c.text(
      'event',
      56,
      488,
      `${p.away.name} vs ${p.home.name}`,
      850,
      22,
      16,
      C.mute,
      BODY,
    );
  if (s.result === 'correction')
    body += c.text(
      'correction',
      56,
      540,
      `PRIOR ${s.priorResult ?? 'unknown'} → CORRECTED ${s.correctedResult ?? 'unknown'}`,
      1088,
      26,
      18,
      C.correction,
    );
  if (p.market !== 'parlay')
    body += c.image(
      'settlement-art',
      p.art,
      p.participantId,
      960,
      350,
      156,
      156,
    );
  body +=
    rect(56, 570, 1088, 1, C.rule) +
    c.text(
      'footer',
      56,
      615,
      `ODDS ${odds(p.odds)} · STAKE ${p.stakeUnits === null ? 'UNKNOWN' : decimal(p.stakeUnits) + 'u'} · CAPPER ${p.capper}`,
      1088,
      22,
      16,
      C.mute,
    );
  return c.frame('settlement', body, settlementAlt(s), `RESULT · ${p.id}`);
}
export function recapCard(
  s: RecapSummary | null,
  context: TemplateContext = defaultContext,
): Card[] | null {
  if (s === null) return null;
  const perPage = 12,
    pages = Math.max(1, Math.ceil(s.picks.length / perPage));
  return Array.from({ length: pages }, (_, page) => {
    const c = new Canvas(context),
      metrics = recapMetrics(s),
      start = page * perPage,
      subset = s.picks.slice(start, start + perPage);
    let body = c.text(
      'period',
      56,
      151,
      `${s.period.toUpperCase()} RECAP · ${s.window.label}`,
      1088,
      28,
      20,
      C.gold,
    );
    body += c.text('sample', 56, 187, s.sampleContext, 1088, 18, 14, C.mute);
    ['RECORD', 'NET UNITS', 'ROI', 'RISKED', 'COUNT'].forEach((label, i) => {
      body +=
        c.text(
          `metric-label-${i}`,
          56 + i * 220,
          228,
          label,
          200,
          18,
          16,
          C.mute,
        ) + c.text(`metric-${i}`, 56 + i * 220, 275, metrics[i]!, 200, 40, 24);
    });
    // Only geometry is derived: each bar scales the supplied per-pick value around the same zero baseline.
    const max = Math.max(
        1,
        ...s.picks.map((p) => Math.abs(p.profitLossUnits ?? 0)),
      ),
      baseline = 356;
    body += rect(56, baseline, 1088, 1, C.rule);
    const barWidth = 1088 / Math.max(1, s.picks.length);
    s.picks.forEach((p, i) => {
      const v = p.profitLossUnits;
      if (v === null) return;
      const h = (Math.abs(v) / max) * 48;
      body += rect(
        56 + i * barWidth,
        v >= 0 ? baseline - h : baseline,
        Math.max(0.1, barWidth * 0.72),
        h,
        v >= 0 ? C.win : C.loss,
      );
    });
    subset.forEach((p, i) => {
      const y = 458 + i * 36;
      body += c.text(
        `pick-${start + i}`,
        56,
        y,
        `${start + i + 1}. ${p.selection}${p.market ? ` · ${p.market}` : ''}`,
        800,
        23,
        16,
      );
      body += c.text(
        `pick-result-${start + i}`,
        880,
        y,
        p.result.toUpperCase(),
        120,
        20,
        16,
        C[p.result],
      );
      body += c.text(
        `pick-units-${start + i}`,
        1020,
        y,
        p.profitLossUnits === null ? 'UNKNOWN' : units(p.profitLossUnits),
        124,
        23,
        16,
      );
    });
    body += c.text(
      'unknown-stakes',
      56,
      924,
      s.unknownStakeCount > 0
        ? `UNKNOWN STAKE ${s.unknownStakeCount}`
        : s.windowDescription,
      1088,
      20,
      16,
      C.mute,
    );
    return c.frame(
      'recap',
      body,
      recapAlt(s, start, start + perPage, page + 1, pages),
      `PAGE ${page + 1}/${pages}`,
      980,
    );
  });
}
export function capperCard(
  row: PerformanceRow,
  context: TemplateContext = defaultContext,
): Card {
  return performanceCard([row], context, 'capper');
}
export function leaderboardCard(
  rows: readonly PerformanceRow[],
  context: TemplateContext = defaultContext,
): Card[] {
  return Array.from(
    { length: Math.max(1, Math.ceil(rows.length / 7)) },
    (_, i) =>
      performanceCard(rows.slice(i * 7, i * 7 + 7), context, 'leaderboard'),
  );
}
function performanceCard(
  rows: readonly PerformanceRow[],
  context: TemplateContext,
  id: string,
): Card {
  const c = new Canvas(context);
  let body = c.text('title', 56, 158, id.toUpperCase(), 1088, 36, 24, C.gold);
  ['CAPPER', 'RECORD', 'UNITS', 'ROI', 'COUNT'].forEach((v, i) => {
    body += c.text(`column-${i}`, 56 + i * 220, 220, v, 200, 20, 16, C.mute);
  });
  rows.forEach((r, i) => {
    [
      r.name,
      r.record,
      units(r.units),
      percent(r.roiPercent),
      String(r.sampleSize),
    ].forEach((v, j) => {
      body += c.text(
        `row-${i}-${j}`,
        56 + j * 220,
        282 + i * 48,
        v,
        200,
        28,
        18,
      );
    });
  });
  return c.frame(id, body, rows.map(performanceAlt).join('\n'), 'PERFORMANCE');
}
