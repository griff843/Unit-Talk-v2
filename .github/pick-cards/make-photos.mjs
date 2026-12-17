// The largest photo the loader allows: 2048 x 2048, just under 2 MB, see-through edges.
import sharp from 'sharp'; import fs from 'node:fs';
const src = '/repo/packages/presentation-cards/assets/fixtures/nba-1628369.png';
fs.copyFileSync(src, '/in/cutout.png');
await sharp(await sharp(src).trim().toBuffer()).flatten({ background: '#8C9096' }).png().toFile('/in/solid.png');
for (const colours of [256, 128, 64, 32, 16]) {
  await sharp(src).resize(2048, 2048, { fit: 'contain', background: '#0000' }).png({ palette: true, colours, effort: 10 }).toFile('/in/big.png');
  const size = fs.statSync('/in/big.png').size; console.log('big photo', colours, size); if (size < 2 * 1024 * 1024) break;
}
