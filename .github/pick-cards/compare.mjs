// Each drawn card against the stored one. Tolerance: at most 1.5% of pixels differ clearly.
import sharp from 'sharp'; import fs from 'node:fs';
const want = process.argv[2], rows = fs.readFileSync('/log/cards.log', 'utf8').split('\n').filter((l) => l.startsWith('CARD ')).map((l) => JSON.parse(l.slice(5)));
let worst = 0, n = 0;
for (const r of rows) { const ref = `/ref/${r.id}.png`, got = `/out/${r.message}.png`; if (!fs.existsSync(ref) || !fs.existsSync(got)) continue;
  const raw = (f) => sharp(f).flatten().removeAlpha().raw().toBuffer(); const a = await raw(ref), b = await raw(got); let d = 0;
  if (a.length !== b.length) d = a.length; else for (let i = 0; i < a.length; i += 3) if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > 48) d++;
  const pct = (300 * d) / a.length; worst = Math.max(worst, pct); n++; console.log(r.id, pct.toFixed(3) + '%'); }
console.log('compared', n, 'worst', worst.toFixed(3) + '%'); const same = n >= 25 && worst <= 1.5;
console.log(same === (want === 'same') ? 'PASS' : 'FAIL', want === 'same' ? 'cards match the stored ones' : 'a run without the font setting is caught'); process.exit(same === (want === 'same') ? 0 : 1);
