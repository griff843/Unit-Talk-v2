// The largest photo the loader allows: 2048 x 2048, just under 2 MB, see-through edges.
import sharp from 'sharp'; import fs from 'node:fs';
const src = '/repo/packages/presentation-cards/assets/fixtures/nba-1628369.png';
fs.copyFileSync(src, '/in/cutout.png');
await sharp(await sharp(src).trim().toBuffer()).flatten({ background: '#8C9096' }).png().toFile('/in/solid.png');
// The player is drawn as large as still fits under 2 MB, on the full 2048 x 2048 canvas.
for (let size = 2040; size > 900; size -= 10) {
  const person = await sharp(src).resize(size, size, { fit: 'inside' }).png().toBuffer();
  await sharp({ create: { width: 2048, height: 2048, channels: 4, background: '#0000' } }).composite([{ input: person }]).png({ compressionLevel: 9 }).toFile('/in/big.png');
  const bytes = fs.statSync('/in/big.png').size; if (bytes < 2 * 1024 * 1024) { console.log('big photo: player', size, 'px', bytes, 'bytes'); break; }
}
if (fs.statSync('/in/big.png').size >= 2 * 1024 * 1024) throw new Error('no size fits');
