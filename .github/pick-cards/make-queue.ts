import fs from 'node:fs';
import { DECEMBER_16, LAYOUT_SAMPLES, queuedSample } from '@unit-talk/presentation-cards';
const list = JSON.parse(fs.readFileSync('/repo/packages/presentation-cards/assets/teams/team-logos.json', 'utf8'));
const rows: any[] = Object.entries(list).map(([externalId, v]) => ({ externalId, ...(v as object) }));
const keys: string[] = rows.map((r) => r.externalId); if (keys.length !== 124 || !keys[0]) throw new Error('team list shape');
fs.writeFileSync('/in/team-keys.json', JSON.stringify(keys));
const url = (s: any) => s.photo ? `https://cdn.nba.com/${s.photo}/${encodeURIComponent(s.id)}.png` : undefined;
const tatum = LAYOUT_SAMPLES.find((s) => s.id === 'prop-photo')!;
const q: any[] = [{ id: 'first-big-photo', payload: queuedSample(tatum, 'https://cdn.nba.com/big/1.png') }];
for (const s of [...DECEMBER_16, ...LAYOUT_SAMPLES]) if (!s.noLogo) q.push({ id: s.id, payload: queuedSample(s, url(s)) });
for (let i = 0; i < 50; i++) { const k = keys[(i * 5) % 124]!, o = keys.filter((x) => x.split('_').pop() === k.split('_').pop() && x !== k)[i % 20]!;
  q.push({ id: `row-${i}`, payload: queuedSample({ id: 'x', league: k.split('_').pop()!, market: 'moneyline', name: rows.find((r) => (r.externalId) === k).city + ' ' + rows.find((r) => (r.externalId) === k).nickname, teams: [k, o], picked: 0, odds: -110 - i, stakeUnits: 1 }) }); }
fs.writeFileSync('/in/queue.json', JSON.stringify(q)); console.log('queued', q.length);
