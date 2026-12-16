// Rehearsal only: times each check of the saved-reply limit (one recursive listing, then one stat per file).
const fs = require('node:fs'), p = fs.promises, { readdir, lstat } = p; let c = null;
const flush = () => { if (c) { fs.appendFileSync(process.env.PROBE_OUT, `${new Date(c.at).toISOString()} ms=${Math.round(c.last - c.t)} files=${c.n}\n`); c = null; } };
p.readdir = async (d, o) => { if (!o || !o.recursive) return readdir.call(p, d, o); flush(); const m = c = { at: Date.now(), t: performance.now(), last: 0, n: 0 }; const r = await readdir.call(p, d, o); m.last = performance.now(); return r; };
p.lstat = async (f, o) => { const r = await lstat.call(p, f, o); if (c) { c.n++; c.last = performance.now(); } return r; };
setInterval(() => { if (c && c.last && performance.now() - c.last > 3000) flush(); }, 1000).unref();
