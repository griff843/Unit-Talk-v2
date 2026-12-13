export const EMBLEM_PATHS: readonly string[] = [
  'M18 20h42c57 0 92 39 92 95v176c0 45 23 70 63 70h84V210h86v272H202C85 482 18 412 18 299V20Z',
  'M241 20h481v126H585v210c0 79-54 126-139 126V146H241V20Z',
];
export function emblem(x: number, y: number, height: number): string {
  return `<svg x="${x}" y="${y}" width="${(height * 740) / 500}" height="${height}" viewBox="0 0 740 500">${EMBLEM_PATHS.map((d) => `<path fill="#FFFFFF" d="${d}"/>`).join('')}</svg>`;
}
