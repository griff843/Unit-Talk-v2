import { readFile } from 'node:fs/promises';
import { parseRightsPolicy, type RightsPolicy } from './art-rights.js';
import sharp from 'sharp';
import { sha256 } from './asset.js';
import type { Card } from './types.js';
export async function loadFontCss(): Promise<string> {
  const fonts = [
    ['Barlow', 'Barlow-SemiBold.ttf', 600],
    ['Barlow Condensed', 'BarlowCondensed-Medium.ttf', 500],
    ['Barlow Condensed', 'BarlowCondensed-SemiBold.ttf', 600],
    ['Barlow Condensed', 'BarlowCondensed-Bold.ttf', 700],
  ] as const;
  return (
    await Promise.all(
      fonts.map(
        async ([family, file, weight]) =>
          `@font-face{font-family:'${family}';font-style:normal;font-weight:${weight};src:url(data:font/ttf;base64,${(await readFile(new URL('../fonts/' + file, import.meta.url))).toString('base64')}) format('truetype');}`,
      ),
    )
  ).join('');
}
export interface RenderResult extends Card {
  png: Buffer;
  cacheKey: string;
}
export class RenderCache {
  private entries = new Map<string, { result: RenderResult; bytes: number }>();
  sizeBytes = 0;
  constructor(readonly byteCap = 32 * 1024 * 1024) {}
  get(key: string): RenderResult | undefined {
    const value = this.entries.get(key);
    if (!value) return;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value.result;
  }
  set(key: string, result: RenderResult): void {
    const bytes =
      result.png.length +
      Buffer.byteLength(result.svg) +
      Buffer.byteLength(result.altText);
    const old = this.entries.get(key);
    if (old) {
      this.sizeBytes -= old.bytes;
      this.entries.delete(key);
    }
    if (bytes > this.byteCap) return;
    this.entries.set(key, { result, bytes });
    this.sizeBytes += bytes;
    while (this.sizeBytes > this.byteCap) {
      const first = this.entries.entries().next().value;
      if (!first) break;
      this.entries.delete(first[0]);
      this.sizeBytes -= first[1].bytes;
    }
  }
}
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(',')}}`;
}
const defaultCache = new RenderCache();
export interface RenderOptions {
  rightsPolicy: RightsPolicy;
  deadlineMs?: number;
  cache?: RenderCache;
  rasterize?: (svg: Buffer) => Promise<Buffer>;
  /** Receives a promise that settles, and never rejects, once the drawing has really finished, even after the deadline. */
  onWork?: (work: Promise<void>) => void;
}
/** The deadline includes async asset loading in build; caller always receives a card or null. */
export async function renderCard(
  templateId: string,
  version: string,
  canonicalInput: unknown,
  build: () => Card | null | Promise<Card | null>,
  opts: RenderOptions,
): Promise<RenderResult | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  try {
    const rightsPolicy = parseRightsPolicy(opts?.rightsPolicy);
    const deadline = opts.deadlineMs ?? 2000,
      cache = opts.cache ?? defaultCache;
    const work = async (): Promise<RenderResult | null> => {
      const card = await build();
      if (
        expired ||
        !card ||
        card.rightsPolicy !== rightsPolicy ||
        card.height > 4096 ||
        card.width > 4096 ||
        Buffer.byteLength(card.svg) > 8 * 1024 * 1024
      )
        return null;
      // Context and asset hashes are in the SVG digest: a policy change or refreshed asset cannot hit an old result.
      const key = sha256(
        canonicalJson([
          templateId,
          version,
          canonicalInput,
          card.rightsPolicy,
          sha256(card.svg),
        ]),
      );
      const hit = cache.get(key);
      if (hit) return hit;
      const png = await (
        opts.rasterize ??
        ((svg) =>
          sharp(svg, { limitInputPixels: 4096 * 4096 })
            .png()
            .toBuffer())
      )(Buffer.from(card.svg));
      if (expired || png.length > 8 * 1024 * 1024) return null;
      const result = { ...card, png, cacheKey: key };
      cache.set(key, result);
      return result;
    };
    const running = work();
    opts.onWork?.(
      running.then(
        () => undefined,
        () => undefined,
      ),
    );
    return await Promise.race([
      running,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          expired = true;
          resolve(null);
        }, deadline);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
/** Preview-only Discord chrome; native production text remains the caller's responsibility. */
export async function discordPreview(
  png: Buffer,
  card: Pick<Card, 'width' | 'height'>,
  width: number,
  rightsPolicy: RightsPolicy,
): Promise<Buffer> {
  parseRightsPolicy(rightsPolicy);
  const resized = await sharp(png)
    .resize({ width: width - 40 })
    .png()
    .toBuffer();
  const height = Math.round((card.height * (width - 40)) / card.width);
  const nativeText = Buffer.from(
    `<svg width="${width}" height="60"><text x="20" y="25" fill="#FFFFFF" font-family="Barlow" font-size="16">UNIT TALK · native text accompanies every card</text></svg>`,
  );
  return sharp({
    create: { width, height: height + 120, channels: 4, background: '#313338' },
  })
    .composite([
      { input: nativeText, top: 10, left: 0 },
      { input: resized, top: 80, left: 20 },
    ])
    .png()
    .toBuffer();
}
