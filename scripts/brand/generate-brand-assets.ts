/**
 * Regenerates the Unit Talk brand assets from the approved emblem.
 *
 * Source of truth: apps/smart-form/app/submit/components/BrandLogo.tsx (two paths,
 * viewBox 0 0 740 500). Approved by Griff (owner) on 2026-12-12:
 * "the correct one is the one being used for the smart form".
 *
 * The "UNIT TALK" wordmark is live type next to the emblem (weight 600, tracking .19em),
 * as in Smart Form, so no lockup is generated here.
 *
 * Usage (from the repo root):
 *   npx tsx scripts/brand/generate-brand-assets.ts [--out docs/03_product/brand/assets] [--check]
 *
 * --check regenerates the SVGs in memory and exits 1 if any committed SVG differs (PNG bytes
 * depend on the rasterizer build, so PNGs are only regenerated, not compared).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const EMBLEM_SOURCE =
  'apps/smart-form/app/submit/components/BrandLogo.tsx';
const BG = '#090A0A'; // apps/web themeColor

export function readEmblemPaths(root = ROOT): string[] {
  const src = readFileSync(join(root, EMBLEM_SOURCE), 'utf8');
  const paths = [...src.matchAll(/<path fill="currentColor" d="([^"]+)"/g)].map(
    (m) => m[1]!,
  );
  if (paths.length !== 2)
    throw new Error(
      `expected 2 emblem paths in ${EMBLEM_SOURCE}, found ${paths.length}`,
    );
  return paths;
}

export function buildSvgs(emblem: string[]): Record<string, string> {
  const paths = (fill: string) =>
    emblem.map((d) => `<path fill="${fill}" d="${d}"/>`).join('');
  const head = (vb: string, title: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" role="img" aria-labelledby="title"><title id="title">${title}</title>`;
  const mark = (fill: string) =>
    `${head('0 0 740 500', 'Unit Talk emblem')}${paths(fill)}</svg>\n`;
  const square = (rx: number) => {
    const S = 1000,
      w = 760,
      h = (w * 500) / 740,
      x = (S - w) / 2,
      y = (S - h) / 2;
    return `${head(`0 0 ${S} ${S}`, 'Unit Talk icon')}<rect width="${S}" height="${S}" rx="${rx}" fill="${BG}"/><g transform="translate(${x} ${y}) scale(${w / 740})">${paths('#FFFFFF')}</g></svg>\n`;
  };
  return {
    'unit-talk-mark.svg': mark('#000000'),
    'unit-talk-mark-white.svg': mark('#FFFFFF'),
    'unit-talk-icon-dark.svg': square(180),
    'unit-talk-discord.svg': square(0), // Discord crops to a circle itself
  };
}

/** [source svg, width px, output png] */
export const PNG_EXPORTS: Array<[string, number, string]> = [
  ...[1024, 512, 256, 128, 64, 32].map((s): [string, number, string] => [
    'unit-talk-icon-dark.svg',
    s,
    `unit-talk-icon-${s}.png`,
  ]),
  ['unit-talk-discord.svg', 1024, 'unit-talk-discord-1024.png'],
  ['unit-talk-icon-dark.svg', 32, 'favicon-32.png'],
  ['unit-talk-icon-dark.svg', 64, 'favicon-64.png'],
  ['unit-talk-mark.svg', 2048, 'unit-talk-mark-2048.png'],
  ['unit-talk-mark-white.svg', 2048, 'unit-talk-mark-white-2048.png'],
];

async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outDir = resolve(
    ROOT,
    outIdx >= 0 ? args[outIdx + 1]! : 'docs/03_product/brand/assets',
  );
  const emblem = readEmblemPaths();
  const svgs = buildSvgs(emblem);

  if (args.includes('--check')) {
    const drift = Object.entries(svgs).filter(
      ([n, s]) =>
        !existsSync(join(outDir, n)) ||
        readFileSync(join(outDir, n), 'utf8') !== s,
    );
    if (drift.length) {
      console.error(
        `brand assets out of date: ${drift.map(([n]) => n).join(', ')}`,
      );
      process.exit(1);
    }
    console.log(`brand SVGs match ${EMBLEM_SOURCE}`);
    return;
  }

  mkdirSync(outDir, { recursive: true });
  for (const [n, s] of Object.entries(svgs)) writeFileSync(join(outDir, n), s);
  // sharp is Next.js's image dependency. pnpm isolates transitive dependencies, so resolve
  // it through next (from apps/web), without adding a root dependency.
  const webRequire = createRequire(join(ROOT, 'apps/web/package.json'));
  const require = createRequire(webRequire.resolve('next/package.json'));
  type SharpChain = {
    resize(o: { width: number }): SharpChain;
    png(o: { compressionLevel: number }): SharpChain;
    toBuffer(): Promise<Buffer>;
  };
  const sharp = require('sharp') as (
    input: Buffer,
    o: { density: number },
  ) => SharpChain;
  for (const [svg, w, name] of PNG_EXPORTS) {
    const buf = await sharp(Buffer.from(svgs[svg]!), { density: 300 })
      .resize({ width: w })
      .png({ compressionLevel: 9 })
      .toBuffer();
    writeFileSync(join(outDir, name), buf);
  }
  const files = [...Object.keys(svgs), ...PNG_EXPORTS.map(([, , n]) => n)];
  const manifest = {
    identity: 'Unit Talk UT emblem',
    identity_version: '2026-12-12',
    approved_by:
      'Griff (owner), 2026-12-12: "the correct one is the one being used for the smart form"',
    geometry_source: EMBLEM_SOURCE,
    geometry_sha256: createHash('sha256')
      .update(emblem.join('\n'))
      .digest('hex'),
    wordmark:
      '"UNIT TALK" is live type beside the emblem (weight 600, tracking .19em), as in Smart Form',
    generator: 'scripts/brand/generate-brand-assets.ts',
    files: Object.fromEntries(
      files.map((f) => [
        f,
        createHash('sha256')
          .update(readFileSync(join(outDir, f)))
          .digest('hex'),
      ]),
    ),
  };
  writeFileSync(
    join(outDir, 'brand-assets.json'),
    JSON.stringify(manifest, null, 2) + '\n',
  );
  console.log(`${files.length + 1} files written to ${outDir}`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
