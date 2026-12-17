// The largest photo the loader allows: 2048 x 2048, just under 2 MB, see-through edges.
import sharp from 'sharp'; import fs from 'node:fs';
const src = '/repo/packages/presentation-cards/assets/fixtures/nba-1628369.png';
fs.copyFileSync(src, '/in/cutout.png');
await sharp(await sharp(src).trim().toBuffer()).flatten({ background: '#8C9096' }).png().toFile('/in/solid.png');
const base = await sharp(src).resize(2048, 2048, { fit: 'contain', background: '#0000' }).raw().toBuffer();
// Fine noise makes the file as large as allowed. The strongest noise that still fits is used.
for (const noise of [24, 16, 12, 8, 6, 4, 3, 2, 1, 0]) {
  const data = Buffer.from(base); let seed = 7;
  if (noise) for (let i = 0; i < data.length; i += 4) if (data[i + 3]) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; data[i] = Math.min(255, data[i] + (seed >> 16) % (noise + 1)); }
  await sharp(data, { raw: { width: 2048, height: 2048, channels: 4 } }).png({ compressionLevel: 9 }).toFile('/in/big.png');
  const size = fs.statSync('/in/big.png').size; console.log('big photo: noise', noise, size, 'bytes'); if (size < 2 * 1024 * 1024) break;
}
