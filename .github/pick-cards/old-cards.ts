// Draws every result, recap, capper and leaderboard card, and prints a checksum of its pixels.
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { loadFontCss } from './render.js';
import { loadLeagueLogos } from './asset.js';
import { fixtureMatrix } from './fixtures.js';
const ctx = { rightsPolicy: 'owner-accepted', leagueLogos: await loadLeagueLogos('owner-accepted'), fontCss: await loadFontCss() } as any;
for (const f of fixtureMatrix()) { let i = 0; for (const card of f.build(ctx))
  console.log(f.id, i++, createHash('sha256').update(await sharp(Buffer.from(card.svg)).raw().toBuffer()).digest('hex')); }
