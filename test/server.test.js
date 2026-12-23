'use strict';
// End to end: real server process, killed and restarted mid-game.
// Uses Postgres when TEST_DATABASE_URL is set, local files otherwise.
const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const PORT = 4100 + Math.floor(Math.random() * 800), URL_ = `http://localhost:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assassin-'));
const env = { ...process.env, PORT, DATA_DIR: dir }; delete env.DATABASE_URL;
if (process.env.TEST_DATABASE_URL) env.DATABASE_URL = process.env.TEST_DATABASE_URL;
let child;
async function boot() {
  child = spawn(process.execPath, [path.join(__dirname, '../server.js')], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(URL_ + '/healthz')).ok) return; } catch {} await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('server did not start');
}
const crash = () => new Promise((r) => { child.once('exit', r); child.kill('SIGKILL'); });
const post = async (p, b) => { const r = await fetch(URL_ + p, { method: 'POST', body: JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw new Error(j.error); return j; };
async function look(s) { // opens the live stream, takes the first update, disconnects
  const c = new AbortController(); const r = await fetch(`${URL_}/api/stream?${new URLSearchParams(s)}`, { signal: c.signal });
  let t = ''; for await (const x of r.body) { t += Buffer.from(x); if (t.includes('\n\n')) break; } c.abort();
  return t.startsWith('event: gone') ? null : JSON.parse(t.split('\n')[0].slice(6));
}
(async () => {
  await boot();
  const seats = [await post('/api/create', { name: 'Host' })];
  // everyone joins at the same instant: nobody may be lost
  seats.push(...await Promise.all(['A', 'B', 'C', 'D', 'E'].map((name) => post('/api/join', { game: seats[0].game, name }))));
  assert.equal((await look(seats[0])).players.length, 6);
  await crash(); await boot();
  assert.equal((await look(seats[3])).players.length, 6, 'lobby survives a crash');
  await post('/api/action', { ...seats[0], type: 'start' });
  let views = await Promise.all(seats.map(look));
  await crash(); await boot();
  const again = await Promise.all(seats.map(look));
  views.forEach((v, i) => { assert.equal(v.me.target.id, again[i].me.target.id); assert.equal(v.me.task, again[i].me.task); assert.equal(v.me.code, again[i].me.code); });
  const k = views[2], vi = views.findIndex((v) => v.me.id === k.me.target.id), victim = views[vi];
  const c = { ...seats[2], type: 'claim', id: 'one', round: 1, target: victim.me.id, code: victim.me.code, at: Date.now() };
  await Promise.all([1, 2, 3, 4].map(() => post('/api/action', c))); // the same kill sent four times at once
  const after = await look(seats[2]);
  assert.equal(after.alive, 5); assert.equal(after.me.kills, 1);
  assert.equal(after.me.target.id, victim.me.target.id); assert.equal(after.me.task, victim.me.task);
  assert.equal((await look(seats[vi])).me.death.by, k.me.name);
  const back = await post('/api/rejoin', { code: k.me.rejoin.toLowerCase() }); assert.equal(back.secret, seats[2].secret);
  assert.equal(await look({ game: seats[0].game, secret: 'nope' }), null);
  assert.equal((await fetch(URL_ + '/../server.js')).headers.get('content-type'), 'text/html; charset=utf-8');
  await assert.rejects(post('/api/join', { game: seats[0].game, name: 'Late' }), /already started/);
  await crash(); fs.rmSync(dir, { recursive: true });
  console.log(`server: end-to-end passed (${env.DATABASE_URL ? 'Postgres' : 'local files'})`);
})().catch((e) => { console.error(e); child && child.kill('SIGKILL'); process.exit(1); });
