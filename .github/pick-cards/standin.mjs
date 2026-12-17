// Stands in for Discord, the photo servers and the database, over a real network.
import http from 'node:http'; import fs from 'node:fs';
let n = 0, first = null, big = fs.readFileSync('/in/big.png'), cut = fs.readFileSync('/in/cutout.png'), solid = fs.readFileSync('/in/solid.png');
http.createServer((q, s) => {
  const parts = []; q.on('data', (d) => parts.push(d)); q.on('end', () => {
    const body = Buffer.concat(parts), json = (v) => { s.setHeader('content-type', 'application/json'); s.end(JSON.stringify(v)); };
    if (q.url === '/first') return json(first); if (q.url === '/reset') { first = null; return json(0); }
    if (q.url.startsWith('/photo')) { s.setHeader('content-type', 'image/png'); return s.end(q.url.includes('big') ? big : q.url.includes('solid') ? solid : cut); }
    if (q.method === 'POST' && q.url.includes('/messages')) return json({ id: String(1e6 + n++), channel_id: '111' });
    if (q.method === 'PATCH' && q.url.includes('/messages/')) {
      const a = body.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47])), e = body.indexOf('IEND', a), id = q.url.split('/').pop();
      if (a > 0) fs.writeFileSync(`/out/${id}.png`, body.subarray(a, e + 8)); return json({ id });
    }
    if (q.url.startsWith('/rest/')) { if (q.url.includes('kill_switch')) first ??= Date.now(); return json(q.url.includes('/rpc/') ? null : q.method === 'GET' ? [] : [{ id: '00000000-0000-4000-8000-000000000001' }]); }
    if (q.method === 'GET' && /\/channels\/\d+$/.test(q.url)) return json({ id: '123456789012345678', guild_id: '100000000000000001', type: 11, thread_metadata: { archived: false, locked: true } });
    s.statusCode = 404; s.end();
  });
}).listen(8080);
