'use strict';
// Assassin — rules engine.
// A game is one plain JSON object, so it can be saved to the database whole after
// every change. Nothing here knows about connections: being offline means nothing.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MIN = 60 * 1000;
const WARN_MS = 5 * MIN;          // reshuffle warning
const OLD_TARGET_GRACE = 5 * MIN; // a code from your pre-reshuffle target still works this long
const TASKS = fs.readFileSync(path.join(__dirname, 'tasks.txt'), 'utf8')
  .split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));

const OPTIONS = {
  swapMin: [0, 1, 15, 20, 30, 45, 60],
  stallMin: [0, 2, 30, 45, 60, 90],
  limitMin: [0, 60, 120, 180, 240, 360, 480],
  deaths: ['count', 'names'],
};

class GameError extends Error {}

const rand = (n) => crypto.randomInt(n);
const pick = (a) => a[rand(a.length)];
function shuffle(a) {
  const b = a.slice();
  for (let i = b.length - 1; i > 0; i--) { const j = rand(i + 1); [b[i], b[j]] = [b[j], b[i]]; }
  return b;
}
const token = () => crypto.randomBytes(18).toString('base64url');
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const rejoinCode = () => Array.from({ length: 8 }, () => pick(LETTERS)).join('');

// ---------- helpers ----------

const byId = (g, id) => g.players.find((p) => p.id === id);
const living = (g) => g.players.filter((p) => p.alive);
const hunterOf = (g, id) => living(g).find((p) => p.target === id);
const killsOf = (g, id) => g.players.filter((p) => p.killedBy === id).length;

function newDeathCode(g) {
  for (;;) {
    const c = String(rand(10000)).padStart(4, '0');
    if (!g.players.some((p) => p.code === c)) return c;
  }
}

function newTask(g, p) {
  const held = new Set(living(g).map((q) => q.task));
  let pool = TASKS.filter((t) => !held.has(t) && !p.seen.includes(t));
  if (!pool.length) pool = TASKS.filter((t) => !held.has(t));
  if (!pool.length) pool = TASKS.filter((t) => t !== p.task);
  return pick(pool);
}

function assign(p, target, task, at, why) {
  const last = p.hist[p.hist.length - 1];
  if (last && last.to == null) last.to = at;
  p.target = target;
  p.task = task;
  p.hist.push({ target, task, from: at, to: null });
  if (!p.seen.includes(task)) p.seen.push(task);
  p.seq++;
  p.why = why;
}

function dealRing(g, order, at, why) {
  // Clear old tasks first so nobody is dealt one that is about to be freed up twice.
  for (const p of order) p.task = null;
  order.forEach((p, i) => {
    assign(p, order[(i + 1) % order.length].id, newTask(g, p), at, why);
    p.freeSwap = false;
  });
}

// ---------- lobby ----------

function createGame(code, now) {
  return {
    code, round: 1, phase: 'lobby', hostId: null, debug: false,
    settings: { swapMin: 30, stallMin: 45, limitMin: 0, deaths: 'count' },
    players: [], claims: {}, log: [], touched: now,
  };
}

// Drops invisible and control characters, and never cuts an emoji in half: the
// database refuses to store either.
const cleanName = (s) => (typeof s === 'string'
  ? [...s.normalize('NFC').replace(/\s+/gu, ' ').replace(/[\p{C}\u2800\u3164]/gu, '').trim()].slice(0, 16).join('').trim() : '');

function addPlayer(g, rawName, now, bot = false, key = null) {
  const name = cleanName(rawName);
  // Same phone asking again because the first answer never arrived.
  const again = typeof key === 'string' && /^[\w-]{16,64}$/.test(key) ? key : null;
  const mine = again && g.players.find((p) => p.key === again && !p.gone);
  if (mine) return mine;
  if (!name) throw new GameError('Enter your name.');
  if (g.phase !== 'lobby') throw new GameError('This game has already started. If you were in it, use your rejoin code.');
  if (g.players.length >= 40) throw new GameError('This game is full.');
  if (g.players.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw new GameError('Someone already has that name. If it was you, use your rejoin code.');
  const p = { id: crypto.randomBytes(5).toString('hex'), name, secret: token(), rejoin: rejoinCode(), bot, key: again };
  resetPlayer(p);
  g.players.push(p);
  if (!g.hostId) g.hostId = p.id;
  g.touched = now;
  return p;
}

function resetPlayer(p) {
  Object.assign(p, {
    alive: true, target: null, task: null, code: null, hist: [], seen: [], seq: 0, why: null,
    freeSwap: false, swapWindow: 0, killedBy: null, deadAt: null, deathTask: null, out: null, dispute: false, wrong: [],
  });
}

function start(g, now) {
  if (g.phase !== 'lobby') throw new GameError('The game has already started.');
  if (g.players.length < 3) throw new GameError('You need at least 3 players.');
  Object.assign(g, {
    phase: 'playing', startedAt: now, stallFrom: now, claims: {}, log: [],
    endsAt: g.settings.limitMin ? now + g.settings.limitMin * MIN : null,
    endedAt: null, endReason: null, winners: null,
  });
  for (const p of g.players) p.code = newDeathCode(g);
  const order = shuffle(g.players);
  dealRing(g, order, now, 'start');
  g.log.push({ type: 'start', at: now, ring: order.map((p) => p.id) });
}

// ---------- the clock ----------

const stallAt = (g) => (g.phase === 'playing' && g.settings.stallMin && living(g).length > 3
  ? g.stallFrom + g.settings.stallMin * MIN : null);
const swapWindow = (g, now) => (g.settings.swapMin ? Math.floor((now - g.startedAt) / (g.settings.swapMin * MIN)) : 0);
const nextSwapAt = (g, now) => (g.settings.swapMin ? g.startedAt + (swapWindow(g, now) + 1) * g.settings.swapMin * MIN : null);

function nextEvent(g) {
  if (g.phase !== 'playing') return null;
  const t = [g.endsAt, stallAt(g)].filter(Boolean);
  return t.length ? Math.min(...t) : null;
}

// Catches the game up to `now`. Safe to call at any time, however long the server slept.
function tick(g, now) {
  if (g.phase !== 'playing') return false;
  const s = stallAt(g);
  if (g.endsAt && now >= g.endsAt) { finish(g, g.endsAt, 'time'); return true; }
  if (s && now >= s) { reshuffle(g, now); return true; }
  return false;
}

function reshuffle(g, now) {
  const old = living(g);
  const was = new Map(old.map((p) => [p.id, p.target]));
  const fresh = (o) => o.every((p, i) => was.get(p.id) !== o[(i + 1) % o.length].id);
  let order = null;
  for (let i = 0; i < 300 && !order; i++) { const o = shuffle(old); if (fresh(o)) order = o; }
  if (!order) { // the current ring backwards always gives everyone someone new
    order = [old[0]];
    while (order.length < old.length) order.push(byId(g, was.get(order[order.length - 1].id)));
    order.reverse();
  }
  dealRing(g, order, now, 'reshuffle');
  g.stallFrom = now;
  g.log.push({ type: 'reshuffle', at: now });
}

// ---------- eliminations ----------

// Takes v out of the ring. Whoever is hunting v right now inherits v's target and task,
// which is normally the killer, but not when a claim arrives late.
function takeOut(g, v, killer, at, now, why) {
  const h = hunterOf(g, v.id);
  const entry = { type: why === 'left' ? 'left' : 'kill', at, victim: v.id, killer: killer ? killer.id : null };
  if (killer) {
    const old = killer.hist.filter((x) => x.target === v.id).pop();
    entry.task = (killer.target === v.id ? killer.task : old && old.task) || null;
  }
  v.alive = false;
  v.deadAt = at;
  v.killedBy = killer ? killer.id : null;
  v.out = entry.type;
  v.deathTask = entry.task || null;
  const last = v.hist[v.hist.length - 1];
  if (last && last.to == null) last.to = at;
  if (h) {
    assign(h, v.target, v.task, at, why === 'left' ? 'left' : (h === killer ? 'kill' : 'late'));
    h.freeSwap = true;
  }
  if (g.phase === 'playing') {
    // A late claim never triggers a reshuffle without the usual warning first.
    const stall = g.settings.stallMin * MIN;
    g.stallFrom = Math.max(g.stallFrom, at, now - Math.max(0, stall - WARN_MS));
  }
  g.log.push(entry);
  if (living(g).length <= 1 && g.phase === 'playing') finish(g, now, 'survivor');
  else if (g.phase === 'finished') g.winners = winners(g);
}

function claim(g, k, body, now) {
  const id = String(body.id || '');
  if (!/^[a-zA-Z0-9-]{1,64}$/.test(id)) throw new GameError('Bad request.');
  if (body.round !== g.round) return { fail: 'That was from an earlier game.' };
  if (g.claims[id]) return g.claims[id];
  if (g.phase === 'lobby') throw new GameError("The game hasn't started.");
  // When it really happened, by the phone's clock, kept within sensible bounds.
  const at = Math.min(now, Math.max(g.startedAt, Number(body.at) || now));
  const done = (r) => (g.claims[id] = r);

  if (g.phase === 'finished' && (g.endReason === 'survivor' || at > g.endedAt)) return done({ fail: 'The game was already over.' });
  if (!k.alive && at > k.deadAt) return done({ fail: 'You were already out by then.' });
  k.wrong = k.wrong.filter((t) => now - t < 5 * MIN);
  if (k.wrong.length >= 6) return { fail: 'Too many wrong codes. Wait a few minutes.', retry: true };

  const code = String(body.code || '').trim();
  let v = k.hist.some((h) => h.target === body.target) ? byId(g, body.target) : null;
  if (!v || v.code !== code) {
    // The phone may have just been reshuffled between the kill and typing the code.
    v = k.hist.filter((h) => h.to == null || now - h.to < OLD_TARGET_GRACE)
      .map((h) => byId(g, h.target)).find((p) => p && p.alive && p.code === code);
  }
  if (!v) { k.wrong.push(now); return done({ fail: "That code isn't right. Check it with your target." }); }
  if (!v.alive) return done({ fail: 'They were already out.' });

  takeOut(g, v, k, at, now, 'kill');
  return done({ message: 'Confirmed.' });
}

function finish(g, at, reason) {
  g.phase = 'finished';
  g.endedAt = at;
  g.endReason = reason;
  g.winners = winners(g);
}

function winners(g) {
  if (g.endReason === 'survivor') return living(g).map((p) => p.id);
  // Most kills; a tie goes to whoever is still alive.
  const pool = g.players.filter((p) => p.out !== 'left');
  if (!pool.length) return [];
  const score = (p) => killsOf(g, p.id) * 2 + (p.alive ? 1 : 0);
  const best = Math.max(...pool.map(score));
  return pool.filter((p) => score(p) === best).map((p) => p.id);
}

// Puts a player back in the ring directly in front of whoever they were after.
function undoKill(g, v, now) {
  const entry = g.log.filter((e) => e.type === 'kill' && e.victim === v.id && !e.undone).pop();
  if (v.gone) throw new GameError('They have left the game.');
  if (!entry || v.alive) throw new GameError("There's nothing to undo.");
  const others = living(g);
  const h = hunterOf(g, v.target) || (others.length ? pick(others) : null);
  if (!h) throw new GameError('Nobody is left to play on with.');
  const [target, task] = [h.target, h.task];
  const back = entry.task && !living(g).some((p) => p.task === entry.task) ? entry.task : newTask(g, h);
  Object.assign(v, { alive: true, deadAt: null, killedBy: null, deathTask: null, out: null, dispute: false, code: newDeathCode(g) });
  assign(h, v.id, back, now, 'undo');
  h.freeSwap = false;
  assign(v, target, task, now, 'undo');
  entry.undone = true;
  g.stallFrom = now;
  if (g.phase === 'finished' && g.endReason === 'survivor') {
    Object.assign(g, { phase: 'playing', endedAt: null, endReason: null, winners: null });
    // Anyone who left from the results screen can't be part of the restarted game.
    for (const p of living(g)) if (p.gone && g.phase === 'playing') takeOut(g, p, null, now, now, 'left');
  }
  else if (g.phase === 'finished') g.winners = winners(g);
}

function leave(g, p, now) {
  if (g.phase === 'lobby') {
    g.players = g.players.filter((q) => q !== p);
  } else if (p.alive && g.phase === 'playing') {
    takeOut(g, p, null, now, now, 'left');
  }
  if (g.hostId === p.id) {
    const next = g.players.find((q) => q !== p && !q.bot && !q.gone);
    g.hostId = next ? next.id : (g.phase === 'lobby' ? null : g.hostId);
  }
  p.gone = true;
  p.dispute = false;
}

// ---------- actions from phones ----------

// In debug mode the host can sit in a bot's seat. Never a real player's.
function botSeat(g, p, id) {
  if (!id || !g.debug || !p || p.gone || g.hostId !== p.id) return null;
  return g.players.find((q) => q.id === id && q.bot) || null;
}
const SEAT_ACTIONS = new Set(['claim', 'swap', 'dispute', 'leave']);

// Debug: moves the whole game into the past, which is the same as time passing.
function skipTime(g, ms) {
  const back = (o, ...keys) => { for (const k of keys) if (o[k] != null) o[k] -= ms; };
  back(g, 'startedAt', 'stallFrom', 'endsAt');
  for (const p of g.players) { back(p, 'deadAt'); p.hist.forEach((h) => back(h, 'from', 'to')); p.wrong = p.wrong.map((t) => t - ms); }
  g.log.forEach((e) => back(e, 'at'));
}

function handle(g, secret, body, now) {
  let me = g.players.find((p) => p.secret === secret);
  if (body.as && SEAT_ACTIONS.has(body.type)) {
    me = botSeat(g, me, body.as);
    if (!me) throw new GameError("You can't play as them.");
  }
  // Someone removed while offline can still hand in a kill they made before that.
  if (!me || (me.gone && body.type !== 'claim')) throw new GameError("You're not in this game.");
  const host = () => { if (g.hostId !== me.id) throw new GameError('Only the host can do that.'); };
  const lobby = () => { if (g.phase !== 'lobby') throw new GameError('That can only be changed in the lobby.'); };
  const debug = () => { host(); if (!g.debug) throw new GameError('Turn on debug mode first.'); };
  const other = () => { const p = byId(g, body.player); if (!p) throw new GameError('No such player.'); return p; };
  // A claim is judged by when it happened, so it goes in before the clock catches up.
  if (body.type === 'claim') { g.touched = now; const r = claim(g, me, body, now); tick(g, now); return r; }
  tick(g, now);
  g.touched = now;

  switch (body.type) {
    case 'settings': {
      host(); lobby();
      const { key, value } = body;
      if (!Object.hasOwn(OPTIONS, key) || !OPTIONS[key].includes(value)) throw new GameError("That setting isn't available.");
      g.settings[key] = value;
      return {};
    }
    case 'debug': host(); lobby(); g.debug = !!body.on; if (!g.debug) g.players = g.players.filter((p) => !p.bot); return {};
    case 'addBot': {
      debug();
      const n = ['Ash', 'Birch', 'Cedar', 'Elm', 'Fern', 'Hazel', 'Ivy', 'Juniper', 'Moss', 'Reed', 'Sage', 'Thorn']
        .find((x) => !g.players.some((p) => p.name === x)) || `Bot ${g.players.length}`;
      addPlayer(g, n, now, true);
      return {};
    }
    case 'botKill': {
      debug();
      if (g.phase !== 'playing') throw new GameError("The game isn't running.");
      const k = other();
      if (!k.alive) throw new GameError("They're out.");
      takeOut(g, byId(g, k.target), k, now, now, 'kill');
      return {};
    }
    case 'skip': {
      debug();
      if (g.phase !== 'playing') throw new GameError("The game isn't running.");
      if (![1, 5, 30].includes(body.minutes)) throw new GameError('Bad request.');
      skipTime(g, body.minutes * MIN);
      tick(g, now);
      return {};
    }
    case 'setPin': host(); setPin(me, body.pin); g.pinWrong = []; return { message: 'Host PIN saved.' };
    case 'debugReshuffle': debug(); if (g.phase !== 'playing' || living(g).length < 4) throw new GameError('Needs 4 or more alive.'); reshuffle(g, now); return {};
    case 'start': host(); start(g, now); return {};
    case 'swap': {
      if (g.phase !== 'playing' || !me.alive) throw new GameError("You can't swap right now.");
      if (body.seq !== me.seq) throw new GameError('Your assignment just changed. Look at it first.');
      const w = swapWindow(g, now);
      if (me.freeSwap) me.freeSwap = false;
      else if (w > me.swapWindow) me.swapWindow = w;
      else throw new GameError("You don't have a swap yet.");
      assign(me, me.target, newTask(g, me), now, 'swap');
      return { message: 'New task ready.' };
    }
    case 'dispute': if (me.out !== 'kill') throw new GameError("There's nothing to dispute."); me.dispute = true; return { message: 'The host has been asked.' };
    case 'resolve': {
      host();
      const p = other();
      if (!p.dispute) throw new GameError('That was already sorted out.');
      if (body.undo) undoKill(g, p, now); else p.dispute = false;
      return {};
    }
    case 'leave': leave(g, me, now); return { left: true };
    case 'remove': { host(); const p = other(); if (p === me) throw new GameError('Use Leave game instead.'); leave(g, p, now); return {}; }
    case 'makeHost': { host(); const p = other(); if (p.bot || p.gone) throw new GameError("They can't host."); g.hostId = p.id; return {}; }
    case 'reissue': { // new way in for someone who lost their phone; signs the old one out
      host();
      const p = other();
      if (p === me || p.gone) throw new GameError("That isn't needed.");
      p.secret = token(); p.rejoin = rejoinCode();
      return { rejoin: `${g.code}-${p.rejoin}` };
    }
    case 'end': host(); if (g.phase !== 'playing') throw new GameError("The game isn't running."); finish(g, now, 'host'); return {};
    case 'again': {
      host();
      if (g.phase !== 'finished') throw new GameError("The game isn't over.");
      g.players = g.players.filter((p) => !p.gone);
      g.players.forEach(resetPlayer);
      Object.assign(g, { phase: 'lobby', round: g.round + 1, claims: {}, log: [], winners: null, endedAt: null, endReason: null });
      return {};
    }
    default: throw new GameError('Unknown action.');
  }
}

function rejoin(g, code) {
  const p = g.players.find((q) => q.rejoin === code && !q.gone);
  if (!p) throw new GameError("That rejoin code doesn't match anyone in the game.");
  return p.secret;
}

// The host's way back in from any phone: the game code and a PIN they chose.
// Stored scrambled, since people reuse PINs.
const scramble = (pin, salt) => crypto.scryptSync(pin, salt, 24).toString('hex');
function setPin(p, pin) {
  if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) throw new GameError('The host PIN needs to be 4 digits.');
  const salt = crypto.randomBytes(8).toString('hex');
  p.pin = `${salt}:${scramble(pin, salt)}`;
}
// Returns { fail } instead of throwing, so wrong guesses are saved and counted.
function hostRejoin(g, pin, now) {
  const p = byId(g, g.hostId);
  if (!p || p.gone || !p.pin) return { fail: "This game's host hasn't set a PIN. Use a rejoin code instead." };
  g.pinWrong = (g.pinWrong || []).filter((t) => now - t < 10 * MIN);
  if (g.pinWrong.length >= 5) return { fail: 'Too many wrong PINs. Wait 10 minutes, or use a rejoin code.' };
  const [salt, want] = p.pin.split(':');
  if (scramble(String(pin || ''), salt) !== want) { g.pinWrong.push(now); return { fail: "That PIN isn't right." }; }
  g.pinWrong = [];
  return { secret: p.secret };
}

// ---------- what one phone is allowed to know ----------

function viewFor(g, secret, now, as) {
  const real = g.players.find((p) => p.secret === secret);
  if (!real || real.gone) return null;
  const seat = botSeat(g, real, as);
  const me = seat && !seat.gone ? seat : real; // exactly what that player's phone would show
  const isHost = g.hostId === me.id;
  const over = g.phase === 'finished';
  const showDeaths = over || (g.phase === 'playing' && g.settings.deaths === 'names');
  const nm = (id) => (byId(g, id) || {}).name || null;
  const v = {
    now, game: g.code, round: g.round, phase: g.phase, settings: g.settings, debug: g.debug,
    startedAt: g.startedAt || null, endsAt: g.endsAt || null, stallAt: stallAt(g), warnMs: WARN_MS,
    alive: living(g).length, total: g.players.length,
    players: g.players.map((p) => ({
      id: p.id, name: p.name, host: p.id === g.hostId, bot: p.bot || undefined,
      ...(showDeaths ? { alive: p.alive } : {}),
    })),
    me: { id: me.id, name: me.name, host: isHost, alive: me.alive, rejoin: `${g.code}-${me.rejoin}`, kills: killsOf(g, me.id) },
  };
  if (g.phase === 'playing' && me.alive) {
    Object.assign(v.me, {
      code: me.code, seq: me.seq, why: me.why, target: { id: me.target, name: nm(me.target) }, task: me.task,
      freeSwap: me.freeSwap, swapWindow: me.swapWindow, swapMs: g.settings.swapMin * MIN,
      nextSwapAt: nextSwapAt(g, now),
    });
  }
  if (!me.alive) v.me.death = { by: nm(me.killedBy), task: me.deathTask, at: me.deadAt, out: me.out, dispute: me.dispute };
  if (isHost) v.me.hasPin = !!me.pin;
  if (isHost && g.phase !== 'lobby') v.disputes = g.players.filter((p) => p.dispute).map((p) => ({ id: p.id, name: p.name }));
  if (g.debug && g.hostId === real.id) { // the debug bar, on top of whichever phone is showing
    v.dbg = {
      as: me === real ? null : me.id, disputes: g.players.filter((p) => p.dispute).length,
      seats: g.players.filter((p) => !p.gone && (p.bot || p === real)).map((p) => ({ id: p.id, name: p.name, you: p === real, alive: p.alive })),
      ring: g.phase === 'playing' ? living(g).map((p) => ({ id: p.id, name: p.name, target: nm(p.target), task: p.task, code: p.code })) : null,
    };
  }
  if (over) {
    v.end = {
      reason: g.endReason, at: g.endedAt, winners: g.winners.map(nm),
      scores: g.players.map((p) => ({ name: p.name, kills: killsOf(g, p.id), alive: p.alive })).sort((a, b) => b.kills - a.kills || b.alive - a.alive),
      log: g.log.filter((e) => !e.undone && e.type !== 'start').sort((a, b) => a.at - b.at)
        .map((e) => ({ type: e.type, at: e.at, killer: nm(e.killer), victim: nm(e.victim), task: e.task })),
      ring: g.log[0].ring.map(nm),
    };
  }
  return v;
}

// A lobby ready for one person to test with.
function setUpTest(g, now) {
  g.debug = true;
  for (let i = 0; i < 5; i++) handle(g, g.players[0].secret, { type: 'addBot' }, now);
}

module.exports = { setPin, hostRejoin, setUpTest, GameError, MIN, TASKS, OPTIONS, createGame, addPlayer, handle, rejoin, tick, nextEvent, viewFor, living, stallAt };
