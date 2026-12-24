'use strict';
const assert = require('assert');
const G = require('../game');
const MIN = G.MIN, T0 = 1e12;
let n = 0;
const test = (name, fn) => { fn(); n++; };
let cid = 0;

function game(count, settings = {}) {
  const g = G.createGame('1234', T0);
  for (let i = 0; i < count; i++) G.addPlayer(g, 'P' + i, T0);
  Object.assign(g.settings, settings);
  G.handle(g, g.players[0].secret, { type: 'start' }, T0);
  return g;
}
const get = (g, id) => g.players.find((p) => p.id === id);
const tgt = (g, p) => get(g, p.target);
const claim = (g, k, v, at, now = at, extra = {}) =>
  G.handle(g, k.secret, { type: 'claim', id: 'c' + ++cid, round: g.round, target: v.id, code: v.code, at, ...extra }, now);
function ring(g) { // everyone alive forms exactly one loop, with different tasks
  const a = G.living(g);
  const seen = new Set(); let p = a[0];
  while (!seen.has(p.id)) { seen.add(p.id); p = tgt(g, p); assert(p.alive); }
  assert.equal(seen.size, a.length);
  assert.equal(new Set(a.map((x) => x.task)).size, a.length);
}

test('needs 3 players, no joining late, no duplicate names', () => {
  const g = G.createGame('1', T0);
  const a = G.addPlayer(g, 'Al', T0); G.addPlayer(g, 'Bo', T0);
  assert.throws(() => G.addPlayer(g, ' al ', T0), /already has/);
  assert.throws(() => G.handle(g, a.secret, { type: 'start' }, T0), /3 players/);
  const g2 = game(3); assert.throws(() => G.addPlayer(g2, 'Late', T0), /already started/);
});
test('ring is one loop and kill inherits target and task, plus a free swap', () => {
  for (let c = 3; c <= 20; c++) {
    const g = game(c); ring(g);
    const a = g.players[1], b = tgt(g, a), [t, k] = [b.target, b.task];
    assert.equal(claim(g, a, b, T0 + 1000).message, 'Confirmed.');
    assert.equal(a.target, t); assert.equal(a.task, k); assert(a.freeSwap); ring(g);
  }
});
test('play to the last survivor', () => {
  const g = game(8); const a = g.players[2];
  for (let i = 1; i < 8; i++) claim(g, a, tgt(g, a), T0 + i * 1000);
  assert.equal(g.phase, 'finished'); assert.deepEqual(g.winners, [a.id]);
  assert.equal(G.viewFor(g, a.secret, T0).end.scores[0].kills, 7);
});
test('wrong code fails, gets limited; repeat of the same claim is harmless', () => {
  const g = game(5); const a = g.players[0], b = tgt(g, a);
  const bad = b.code === '0000' ? '0001' : '0000';
  const wrong = g.players.some((p) => p.code === bad) ? 'xxxx' : bad;
  assert(claim(g, a, b, T0 + 1, T0 + 1, { code: wrong }).fail); assert(b.alive);
  const x = { type: 'claim', id: 'same', round: 1, target: b.id, code: b.code, at: T0 + 2 };
  const r1 = G.handle(g, a.secret, x, T0 + 2), r2 = G.handle(g, a.secret, x, T0 + 3);
  assert.deepEqual(r1, r2); assert.equal(G.living(g).length, 4);
  for (let i = 0; i < 6; i++) claim(g, a, tgt(g, a), T0 + 5, T0 + 5, { code: 'zzzz' });
  assert(claim(g, a, tgt(g, a), T0 + 6).retry);
  assert.equal(claim(g, a, tgt(g, a), T0 + 6 * MIN).message, 'Confirmed.');
});
test('late claim: B got C offline before A got B', () => {
  const g = game(5); const a = g.players[0], b = tgt(g, a), c = tgt(g, b), d = tgt(g, c), ct = c.task;
  claim(g, a, b, T0 + 10 * MIN); assert.equal(a.target, c.id);
  assert.equal(claim(g, b, c, T0 + 5 * MIN, T0 + 20 * MIN).message, 'Confirmed.');
  assert.equal(c.killedBy, b.id); assert.equal(a.target, d.id); assert.equal(a.task, ct); ring(g);
});
test('a dead player cannot claim a kill from after they died', () => {
  const g = game(5); const a = g.players[0], b = tgt(g, a), c = tgt(g, b);
  claim(g, a, b, T0 + MIN); assert(claim(g, b, c, T0 + 2 * MIN).fail); assert(c.alive);
});
test('swap opens each interval, never stacks, and gives something new', () => {
  const g = game(6); const a = g.players[0];
  const swap = (at) => G.handle(g, a.secret, { type: 'swap', seq: a.seq }, at);
  assert.throws(() => swap(T0 + 29 * MIN), /swap yet/);
  const old = a.task, t = a.target; swap(T0 + 30 * MIN);
  assert.notEqual(a.task, old); assert.equal(a.target, t);
  assert.throws(() => swap(T0 + 31 * MIN));
  g.settings.stallMin = 0;
  swap(T0 + 200 * MIN); assert.throws(() => swap(T0 + 201 * MIN)); ring(g);
});
test('free swap is used before the timed one', () => {
  const g = game(6); const a = g.players[0]; claim(g, a, tgt(g, a), T0 + 31 * MIN);
  G.handle(g, a.secret, { type: 'swap', seq: a.seq }, T0 + 32 * MIN); assert(!a.freeSwap);
  G.handle(g, a.secret, { type: 'swap', seq: a.seq }, T0 + 32 * MIN);
  assert.throws(() => G.handle(g, a.secret, { type: 'swap', seq: a.seq }, T0 + 32 * MIN));
});
test('stalemate reshuffles everyone at 4+, never at 3', () => {
  for (let c = 4; c <= 12; c++) for (let r = 0; r < 20; r++) {
    const g = game(c); const was = g.players.map((p) => [p, p.target, p.task]);
    assert(!G.tick(g, T0 + 45 * MIN - 1)); assert(G.tick(g, T0 + 45 * MIN)); ring(g);
    for (const [p, t, k] of was) { assert.notEqual(p.target, t); assert.notEqual(p.task, k); }
  }
  const g = game(3); assert(!G.tick(g, T0 + 500 * MIN));
});
test('kill made before a reshuffle still counts when it arrives after', () => {
  const g = game(6); const a = g.players[0], b = tgt(g, a);
  G.tick(g, T0 + 45 * MIN); const mine = a.target;
  assert.equal(claim(g, a, b, T0 + 44 * MIN, T0 + 60 * MIN).message, 'Confirmed.');
  assert.equal(b.killedBy, a.id); if (mine !== b.id) assert.equal(a.target, mine); ring(g);
  // and typing the old target's code just after the screen changed
  const g2 = game(6); const x = g2.players[0], y = tgt(g2, x); G.tick(g2, T0 + 45 * MIN);
  assert.equal(claim(g2, x, tgt(g2, x), T0 + 46 * MIN, T0 + 46 * MIN, { code: y.code }).message, 'Confirmed.'); assert(!y.alive);
});
test('late claim leaves at least the warning time before a reshuffle', () => {
  const g = game(8); const a = g.players[0];
  claim(g, a, tgt(g, a), T0 + MIN, T0 + 46 * MIN);
  assert(G.stallAt(g) >= T0 + 51 * MIN - 1); assert.equal(g.log.filter((e) => e.type === 'reshuffle').length, 0);
});
test('leaving closes the ring without a kill; host passes on', () => {
  const g = game(5); const h = g.players[0]; const hunter = g.players.find((p) => p.target === h.id), t = h.target;
  G.handle(g, h.secret, { type: 'leave' }, T0 + 1);
  assert.equal(hunter.target, t); ring(g); assert.notEqual(g.hostId, h.id); assert.equal(G.viewFor(g, h.secret, T0), null);
});
test('disputed kill can be undone, including a game-ending one', () => {
  for (const c of [3, 4, 7]) {
    const g = game(c); const a = g.players[0];
    let v; while (g.phase === 'playing') { v = tgt(g, a); claim(g, a, v, T0 + 1000); }
    assert.throws(() => G.handle(g, a.secret, { type: 'resolve', player: v.id, undo: true }, T0 + 2000));
    const code = v.code;
    G.handle(g, v.secret, { type: 'dispute' }, T0 + 2000);
    G.handle(g, a.secret, { type: 'resolve', player: v.id, undo: true }, T0 + 3000);
    assert.equal(g.phase, 'playing'); assert(v.alive); assert.notEqual(v.code, code); ring(g);
  }
});
test('time limit: most kills wins, ties favour the living, late claims recount', () => {
  const g = game(8, { limitMin: 60, stallMin: 0 }); const a = g.players[0], b = tgt(g, a);
  const x = tgt(g, tgt(g, b)); // someone else, not next in line
  claim(g, a, b, T0 + MIN); G.tick(g, T0 + 61 * MIN);
  assert.equal(g.phase, 'finished'); assert.deepEqual(g.winners, [a.id]);
  claim(g, x, tgt(g, x), T0 + 59 * MIN, T0 + 70 * MIN); assert.deepEqual(new Set(g.winners), new Set([a.id, x.id]));
  assert(claim(g, x, tgt(g, x), T0 + 65 * MIN, T0 + 70 * MIN).fail);
});
test('no phone is told anything it should not know', () => {
  const g = game(8); const a = g.players[3], b = tgt(g, a); claim(g, a, b, T0 + 1);
  for (const p of g.players) {
    const s = JSON.stringify(G.viewFor(g, p.secret, T0 + 2));
    for (const q of g.players) if (q !== p) {
      assert(!s.includes(q.secret) && !s.includes(q.rejoin) && !s.includes(`"${q.code}"`));
      if (q.alive && !(p === b && q === a)) assert(!s.includes(JSON.stringify(q.task)), 'task leaked');
    }
    assert(!/"alive":(true|false)/.test(JSON.stringify(G.viewFor(g, p.secret, T0 + 2).players)), 'deaths leaked');
  }
});
test('rejoin code returns the same seat; reissue signs the old phone out', () => {
  const g = game(4); const h = g.players[0], p = g.players[1];
  assert.equal(G.rejoin(g, p.rejoin), p.secret);
  const old = p.secret; const r = G.handle(g, h.secret, { type: 'reissue', player: p.id }, T0 + 1);
  assert.equal(G.viewFor(g, old, T0), null); assert.equal(G.rejoin(g, r.rejoin.split('-')[1]), p.secret);
});
test('play again keeps everyone and rejects old claims', () => {
  const g = game(3); const a = g.players[0]; claim(g, a, tgt(g, a), T0 + 1); claim(g, a, tgt(g, a), T0 + 2);
  G.handle(g, a.secret, { type: 'again' }, T0 + 3); G.handle(g, a.secret, { type: 'start' }, T0 + 4); ring(g);
  assert(claim(g, a, tgt(g, a), T0 + 5, T0 + 5, { round: 1 }).fail);
});
test('debug: host can play bot seats, and nobody else can', () => {
  const g = G.createGame('1', T0); const h = G.addPlayer(g, 'Me', T0); G.setUpTest(g, T0);
  const real = G.addPlayer(g, 'Friend', T0); assert.equal(g.players.length, 7);
  G.handle(g, h.secret, { type: 'start' }, T0);
  const bots = g.players.filter((p) => p.bot), b = bots.find((p) => tgt(g, p).bot), v = tgt(g, b), next = v.target;
  const seen = G.viewFor(g, h.secret, T0, b.id);
  assert.equal(seen.me.id, b.id); assert.equal(seen.me.host, false); assert.equal(seen.dbg.as, b.id);
  assert.equal(G.viewFor(g, h.secret, T0, real.id).me.id, h.id, 'never a real player');
  assert.equal(G.viewFor(g, real.secret, T0, b.id).me.id, real.id); assert(!G.viewFor(g, real.secret, T0).dbg);
  const c = { type: 'claim', id: 'z', round: 1, target: v.id, code: v.code, at: T0 + 1, as: b.id };
  assert.throws(() => G.handle(g, real.secret, c, T0 + 1), /play as/);
  assert.throws(() => G.handle(g, h.secret, { ...c, as: real.id }, T0 + 1), /play as/);
  assert.equal(G.handle(g, h.secret, c, T0 + 1).message, 'Confirmed.'); assert.equal(b.target, next); assert.equal(v.killedBy, b.id);
  G.handle(g, h.secret, { type: 'swap', seq: b.seq, as: b.id }, T0 + 2); assert(!b.freeSwap);
  G.handle(g, h.secret, { type: 'dispute', as: v.id }, T0 + 3);
  G.handle(g, h.secret, { type: 'resolve', player: v.id, undo: true }, T0 + 4); assert(v.alive); ring(g);
  G.handle(g, h.secret, { type: 'leave', as: v.id }, T0 + 5); assert(!v.alive && !h.gone); ring(g);
  g.debug = false; assert.throws(() => G.handle(g, h.secret, { type: 'swap', seq: b.seq, as: b.id }, T0 + 6), /play as/);
});
test('debug: skipping time opens swaps, then reshuffles, then ends the game', () => {
  const g = G.createGame('1', T0); const h = G.addPlayer(g, 'Me', T0); G.setUpTest(g, T0); g.settings.limitMin = 60;
  G.handle(g, h.secret, { type: 'start' }, T0);
  const skip = (minutes) => G.handle(g, h.secret, { type: 'skip', minutes }, T0 + 10);
  assert.throws(() => skip(7)); skip(30); G.handle(g, h.secret, { type: 'swap', seq: h.seq }, T0 + 10);
  const t = h.target; skip(5); skip(5); assert.equal(h.target, t); skip(5); assert.notEqual(h.target, t); ring(g);
  assert.equal(g.phase, 'playing'); skip(30); assert.equal(g.phase, 'finished');
});
test('someone who left stays gone, and the host is always someone still here', () => {
  const g = game(6); const h = g.players[0], a = g.players[1], v = tgt(g, a) === h ? tgt(g, h) : tgt(g, a), k = g.players.find((p) => p.target === v.id);
  claim(g, k, v, T0 + 1); G.handle(g, v.secret, { type: 'dispute' }, T0 + 2); G.handle(g, v.secret, { type: 'leave' }, T0 + 3);
  const host = () => get(g, g.hostId);
  assert.equal(G.viewFor(g, host().secret, T0 + 3).disputes.length, 0);
  assert.throws(() => G.handle(g, host().secret, { type: 'resolve', player: v.id, undo: true }, T0 + 4)); assert(!v.alive);
  for (let i = 0; i < 5; i++) { const x = host(); assert(!x.gone); G.handle(g, x.secret, { type: 'leave' }, T0 + 5); }
});
test('undoing the last kill after the winner has gone home does not trap anyone', () => {
  const g = game(3); const a = g.players[0]; let v; while (g.phase === 'playing') { v = tgt(g, a); claim(g, a, v, T0 + 1); }
  G.handle(g, a.secret, { type: 'leave' }, T0 + 2); G.handle(g, v.secret, { type: 'dispute' }, T0 + 3);
  G.handle(g, get(g, g.hostId).secret, { type: 'resolve', player: v.id, undo: true }, T0 + 4);
  assert.equal(g.phase, 'finished'); assert.deepEqual(g.winners, [v.id]);
});
test('host PIN: gets only the current host back in, with limited guesses', () => {
  const g = game(5), h = g.players[0], p = g.players[1];
  assert(G.hostRejoin(g, '1234', T0).fail);
  for (const x of ['12', 'abcd', 1234, null]) assert.throws(() => G.handle(g, h.secret, { type: 'setPin', pin: x }, T0), /4 digits/);
  assert.throws(() => G.handle(g, p.secret, { type: 'setPin', pin: '1111' }, T0), /Only the host/);
  G.handle(g, h.secret, { type: 'setPin', pin: '0042' }, T0);
  assert.equal(G.hostRejoin(g, '0042', T0).secret, h.secret);
  for (const q of g.players) assert(!JSON.stringify(G.viewFor(g, q.secret, T0)).includes(h.pin)); assert(!JSON.stringify(g).includes('"0042"'));
  for (let i = 0; i < 5; i++) assert(G.hostRejoin(g, '9999', T0).fail);
  assert(G.hostRejoin(g, '0042', T0 + 9 * MIN).fail); assert.equal(G.hostRejoin(g, '0042', T0 + 11 * MIN).secret, h.secret);
  G.handle(g, h.secret, { type: 'makeHost', player: p.id }, T0 + 12 * MIN);
  assert(G.hostRejoin(g, '0042', T0 + 12 * MIN).fail, 'old host PIN stops working');
  G.handle(g, p.secret, { type: 'setPin', pin: '7777' }, T0 + 12 * MIN); assert.equal(G.hostRejoin(g, '7777', T0 + 12 * MIN).secret, p.secret);
});
test('names: awkward characters are cleaned, and a repeated join gets the same seat', () => {
  const g = G.createGame('1', T0); const nm = (s) => G.addPlayer(g, s, T0).name;
  const cut = nm('Bartholomew Jay\u{1F451}\u{1F451}'); assert(cut.isWellFormed ? cut.isWellFormed() : true); assert.equal([...cut].length, 16);
  assert.equal(nm('Al\u0000ex'), 'Alex'); assert.equal(nm('\u202eBo'), 'Bo');
  for (const bad of ['\u200b\u200b', '   ', '', ['a'], { a: 1 }, null]) assert.throws(() => nm(bad), /Enter your name/);
  const key = 'k'.repeat(24), a = G.addPlayer(g, 'Sam', T0, false, key); assert.equal(G.addPlayer(g, 'Sam', T0, false, key), a);
  assert.throws(() => G.addPlayer(g, 'Sam', T0, false, 'x'.repeat(24)), /already has/);
});
test('random games always keep one valid ring', () => {
  for (let r = 0; r < 400; r++) {
    const g = game(3 + r % 10); let t = T0; const pend = [];
    for (let i = 0; i < 80 && g.phase === 'playing'; i++) {
      t += Math.random() * 12 * MIN; const L = G.living(g), k = L[Math.floor(Math.random() * L.length)], z = Math.random();
      if (z < .25) claim(g, k, tgt(g, k), t);
      else if (z < .4) pend.push([k, tgt(g, k), t]);
      else if (z < .5 && pend.length) { const [a, b, at] = pend.shift(); claim(g, a, b, at, t); }
      else if (z < .55 && L.length > 2) G.handle(g, k.secret, { type: 'leave' }, t);
      else if (z < .7) try { G.handle(g, k.secret, { type: 'swap', seq: k.seq }, t); } catch (e) { if (!(e instanceof G.GameError)) throw e; }
      else if (z < .8) { const d = g.players.find((p) => p.out === 'kill' && !p.gone); const h = get(g, g.hostId); if (d && !h.gone) { G.handle(g, d.secret, { type: 'dispute' }, t); G.handle(g, h.secret, { type: 'resolve', player: d.id, undo: true }, t); } }
      else G.tick(g, t);
      if (g.phase === 'playing') ring(g);
    }
  }
});
console.log(`rules: ${n} checks passed (${G.TASKS.length} tasks)`);
