import { ADVANCES } from './advances.js';
export type Face = keyof typeof ADVANCES;
export const DISPLAY: Face = 'BarlowCondensed-SemiBold';
export const BODY: Face = 'Barlow-SemiBold';
export const xml = (value: string | number): string =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
export function measure(
  text: string,
  size: number,
  face: Face = DISPLAY,
  tracking = 0,
): number {
  const table: Readonly<Record<string, number>> = ADVANCES[face];
  return [...text].reduce(
    (sum, glyph) => sum + (table[glyph] ?? 1.1) * size + tracking,
    0,
  );
}
export function fit(
  text: string,
  width: number,
  size: number,
  floor = 16,
  face: Face = DISPLAY,
): { text: string; size: number; width: number } {
  while (size > floor && measure(text, size, face) > width) size--;
  let shown = text;
  while (shown.length && measure(shown, size, face) > width)
    shown = [...shown].slice(0, -1).join('');
  if (shown !== text) {
    while (shown.length && measure(shown + '…', size, face) > width)
      shown = [...shown].slice(0, -1).join('');
    shown += '…';
  }
  return { text: shown, size, width: measure(shown, size, face) };
}
export interface LayoutBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}
