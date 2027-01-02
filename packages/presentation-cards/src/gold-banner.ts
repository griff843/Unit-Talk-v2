import { parseRightsPolicy } from './art-rights.js';
import { emblem, EMBLEM_PATHS } from './brand.js';
import { Drawing, glow } from './official-pick.js';
import type { Card, TemplateContext } from './types.js';
/** The gold picture on top of the bot's messages to one member. Words only, no photos. */
export const GOLD_BANNER_VERSION = '1.0.0';
export interface GoldBannerText {
  /** Small gold label, such as "DAY FIVE". */
  label: string;
  /** Small grey text beside it. */
  detail: string;
  top: string;
  big: string;
  /** The gold line at the bottom. */
  bottom: string;
}
const GOLD = '#C9A24B';

export function goldBanner(text: GoldBannerText, context: TemplateContext): Card | null {
  parseRightsPolicy(context?.rightsPolicy);
  const d = new Drawing();
  const mark = (paint: string): string =>
    EMBLEM_PATHS.map((path) => `<path ${paint} d="${path}"/>`).join('');
  const label = d.text('label', 76, 160, text.label, { size: 32, weight: 600, tracking: 0.12, fill: GOLD });
  const body =
    `<rect width="1200" height="520" fill="url(#g)"/>` +
    `<g transform="translate(600 40) scale(.84)">${mark(`fill="url(#m)" stroke="${GOLD}" stroke-opacity=".28" stroke-width="2"`)}</g>` +
    emblem(56, 42, 33) +
    d.text('brand', 122, 66, 'UNIT TALK', { size: 22, weight: 600, tracking: 0.14 }).svg +
    `<rect x="56" y="132" width="6" height="34" fill="${GOLD}"/>` +
    label.svg +
    d.text('detail', 76 + label.width + 14, 160, text.detail, {
      size: 32, width: 1100 - label.width, floor: 22, weight: 600, fill: '#C9CACF',
    }).svg +
    d.text('top', 54, 246, text.top, { size: 82, width: 1090, floor: 50, weight: 600, fill: '#D9DADE' }).svg +
    d.text('big', 52, 376, text.big, { size: 150, width: 1090, floor: 80 }).svg +
    d.text('bottom', 54, 462, text.bottom, { size: 70, width: 1090, floor: 40, fill: 'url(#gold)' }).svg;
  if (d.cut) return null;
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="520" viewBox="0 0 1200 520">${context.fontCss ? `<style>${context.fontCss}</style>` : ''}<defs>${glow('g', GOLD, 1080, 80, 720, 0.34)}<linearGradient id="gold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F3D88C"/><stop offset="1" stop-color="#B98A2E"/></linearGradient><linearGradient id="m" gradientUnits="userSpaceOnUse" x1="600" y1="0" x2="150" y2="500"><stop offset="0" stop-color="#F3D88C" stop-opacity=".2"/><stop offset="1" stop-color="#F3D88C" stop-opacity=".05"/></linearGradient></defs><rect width="1200" height="520" fill="#0A0A0B"/>${body}<rect width="1200" height="6" fill="${GOLD}"/></svg>`,
    width: 1200,
    height: 520,
    altText: `${text.label}, ${text.detail}. ${text.top} ${text.big}. ${text.bottom}.`,
    rightsPolicy: context.rightsPolicy,
    assets: [],
    boxes: d.boxes,
    templateId: 'gold-banner',
    templateVersion: GOLD_BANNER_VERSION,
  };
}
