'use strict';
// Assassin — HTTP server, with live updates over Server-Sent Events.
// The database is the lobby. Live connections only make updates arrive sooner;
// losing one never changes the game.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const G = require('./game');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const store = require('./store')();
const KEEP_MS = 30 * 24 * 60 * 60 * 1000; // untouched games are cleared after 30 days

// A fingerprint of the app files, so phones on an older copy know to reload.
const VERSION = (() => {
  const h = crypto.createHash('sha1');
  for (const f of fs.readdirSync(PUBLIC).sort()) h.update(f).update(fs.readFileSync(path.join(PUBLIC, f)));
  return h.digest('hex').slice(0, 10);
})();
const stampFile = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8').replace(/__VERSION__/g, VERSION);
const STAMPED = { '/': ['text/html; charset=utf-8', stampFile('index.html')], '/sw.js': ['text/javascript; charset=utf-8', stampFile('sw.js')] };
const TYPES = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
};

const streams = new Map(); // code -> Set<{ res, secret }>
const due = new Map();     // code -> when the clock next does something (watched games only)

function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 10000) { reject(new G.GameError('Request too large.')); req.destroy(); } });
    req.on('end', () => { try { const b = data ? JSON.parse(data) : {}; resolve(b && typeof b === 'object' ? b : {}); } catch { reject(new G.GameError('Bad request.')); } });
    req.on('error', reject);
  });
}
const cleanCode = (c) => { const s = String(c || '').trim(); return /^\d{4}$/.test(s) ? s : '0'; };
const need = (g) => { if (!g) throw new G.GameError('No game with that code.'); return g; };
const view = (g, secret, now, as) => { const v = G.viewFor(g, secret, now, as); return v && { ...v, version: VERSION, durable: store.durable }; };

function push(conn, g, now) {
  const v = g && view(g, conn.secret, now, conn.as);
  if (v) conn.res.write(`data: ${JSON.stringify(v)}\n\n`);
  else conn.res.write('event: gone\ndata: {}\n\n');
  return !!v;
}

// Runs a change against the saved game, then updates every phone that's looking.
async function change(code, fn) {
  const now = Date.now();
  let after = null;
  const out = await store.update(code, (g) => { const r = fn(need(g), now); after = g; return r; });
  broadcast(code, after, now);
  return out;
}
function broadcast(code, g, now) {
  const set = streams.get(code);
  if (!set) return;
  due.set(code, G.nextEvent(g));
  for (const c of set) if (!push(c, g, now)) { c.res.end(); set.delete(c); }
}

async function openStream(req, res, query) {
  const code = cleanCode(query.get('game'));
  const conn = { res, secret: query.get('secret') || '', as: query.get('as') || null };
  const now = Date.now();
  let ticked = false;
  const g = await store.update(code, (s) => { if (s) ticked = G.tick(s, now); return s; });
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  if (!g || !push(conn, g, now)) { if (!g) res.write('event: gone\ndata: {}\n\n'); return res.end(); }
  if (!streams.has(code)) streams.set(code, new Set());
  streams.get(code).add(conn);
  due.set(code, G.nextEvent(g));
  if (ticked) broadcast(code, g, now);
  req.on('close', () => {
    const set = streams.get(code);
    if (set) { set.delete(conn); if (!set.size) { streams.delete(code); due.delete(code); } }
  });
}

async function api(req, res, route, query) {
  if (route === '/api/stream') return openStream(req, res, query);
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });
  const body = await readBody(req);

  if (route === '/api/create') {
    for (let i = 0; i < 200; i++) {
      const code = String(crypto.randomInt(1000, 10000));
      const now = Date.now();
      const g = G.createGame(code, now);
      const p = G.addPlayer(g, body.name, now);
      if (body.test) G.setUpTest(g, now);
      else if (body.pin != null) G.setPin(p, body.pin);
      if (await store.create(code, g)) return send(res, 200, { game: code, secret: p.secret });
    }
    throw new G.GameError('No free game codes. Try again later.');
  }
  if (route === '/api/join') {
    const code = cleanCode(body.game);
    const p = await change(code, (g, now) => G.addPlayer(g, body.name, now, false, body.key));
    return send(res, 200, { game: code, secret: p.secret });
  }
  if (route === '/api/rejoin') {
    const m = /^(\d{4})([A-Z0-9]{8})$/.exec(String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''));
    if (!m) throw new G.GameError('A rejoin code looks like 1234-ABCDEFGH.');
    const secret = await store.update(m[1], (g) => G.rejoin(need(g), m[2]));
    return send(res, 200, { game: m[1], secret });
  }
  if (route === '/api/host') {
    const code = cleanCode(body.game);
    const out = await store.update(code, (g) => G.hostRejoin(need(g), body.pin, Date.now()));
    if (out.fail) throw new G.GameError(out.fail);
    return send(res, 200, { game: code, secret: out.secret });
  }
  if (route === '/api/action') {
    const out = await change(cleanCode(body.game), (g, now) => G.handle(g, body.secret, body, now));
    return send(res, 200, { ok: true, ...out });
  }
  send(res, 404, { error: 'Not found.' });
}

function serveStatic(res, pathname) {
  const file = path.normalize(path.join(PUBLIC, pathname));
  const type = TYPES[path.extname(file)];
  if (!STAMPED[pathname] && type && file.startsWith(PUBLIC + path.sep) && fs.existsSync(file)) {
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    return res.end(fs.readFileSync(file));
  }
  // Anything else is the app itself, so links like /join/1234 work.
  const [t, bodyText] = STAMPED[pathname] || STAMPED['/'];
  res.writeHead(200, { 'Content-Type': t, 'Cache-Control': 'no-cache', 'Referrer-Policy': 'no-referrer' });
  res.end(bodyText);
}

const server = http.createServer(async (req, res) => {
  // Tells the app this is really the game, not Render's "waking up" page.
  res.setHeader('X-Assassin', '1');
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url.pathname, url.searchParams);
    if (url.pathname === '/healthz') return send(res, 200, { ok: true, app: 'assassin', database: store.durable });
    let pathname = '/';
    try { pathname = decodeURIComponent(url.pathname); } catch {} // a mangled link still opens the app
    serveStatic(res, pathname);
  } catch (err) {
    if (res.headersSent) return res.end();
    if (err instanceof G.GameError) return send(res, 400, { error: err.message });
    console.error(err);
    send(res, 503, { error: store.durable ? "The game's database isn't answering. The host should check it on Render." : 'The server had a problem. Try again in a moment.' });
  }
});

// The clock only needs to run while someone is watching. Otherwise the game
// catches up the next time anyone opens it.
const running = new Set();
setInterval(() => {
  const now = Date.now();
  for (const [code, t] of due) {
    if (!t || now < t || running.has(code)) continue;
    running.add(code);
    change(code, (g, n) => G.tick(g, n)).catch((e) => console.error(e)).finally(() => running.delete(code));
  }
}, 1000);

setInterval(() => { for (const set of streams.values()) for (const c of set) c.res.write(': ping\n\n'); }, 20000);
const prune = () => store.prune(Date.now() - KEEP_MS).catch((e) => console.error('Clean-up failed:', e.message));
prune();
setInterval(prune, 6 * 60 * 60 * 1000);

// Free Render servers sleep after 15 quiet minutes. While a phone is connected,
// a request to our own address keeps this one awake.
const SELF = process.env.RENDER_EXTERNAL_URL;
if (SELF) setInterval(() => { if (streams.size) https.get(`${SELF}/healthz`, (r) => r.resume()).on('error', () => {}); }, 10 * 60 * 1000);

if (!store.durable) console.warn('No DATABASE_URL: saving games to local files. Set one before deploying, or games are lost when the server sleeps.');
server.listen(PORT, () => console.log(`Assassin running on http://localhost:${PORT}`));

process.on('SIGTERM', () => { for (const s of streams.values()) for (const c of s) c.res.end(); server.close(() => store.close().finally(() => process.exit(0))); });
