'use strict';
// Assassin — phone app. Keeps the last known game on the phone so your target,
// task and death code are readable with no signal, and saves kills to send later.

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const load = (k) => { try { return JSON.parse(localStorage.getItem('assassin-' + k)); } catch { return null; } };
const save = (k, v) => { try { v == null ? localStorage.removeItem('assassin-' + k) : localStorage.setItem('assassin-' + k, JSON.stringify(v)); } catch {} };

const S = { sess: load('sess'), st: null, es: null, online: false, offset: load('offset') || 0, lost: false, holding: false, dirty: false, tab: 'join', sending: false, retry: null, since: Date.now(), as: load('as'), tools: false, wake: null, waiting: 0, heard: 0, pressing: false, expired: new Set(), invite: null, dbFails: 0 };
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => x.toString(16).padStart(2, '0')).join('');
if (S.sess) { S.st = load('view'); if (S.st && S.st.game !== S.sess.game) S.st = null; }

const now = () => Date.now() + S.offset;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
function clock(ms) {
  const t = Math.max(0, Math.ceil(ms / 1000)), h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}:${String(t % 60).padStart(2, '0')}`;
}
const cd = (at) => `<span data-cd="${at}">${clock(at - now())}</span>`;
const time = (t) => new Date(t - S.offset).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function toast(msg, bad) {
  const d = document.createElement('div');
  d.className = 'toast' + (bad ? ' bad' : ''); d.textContent = msg;
  const sheet = $('#sheet'); (sheet.open ? sheet : $('#toasts')).append(d);
  setTimeout(() => d.remove(), 4200);
}

// ---------- network ----------

class Offline extends Error {}
async function post(path, body) {
  let r, j;
  try {
    r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined });
    if (!r.headers.get('X-Assassin')) throw 0; // Render's waking-up page, not the game
    j = await r.json();
  } catch { throw new Offline("Can't reach the game right now. Try again in a moment."); }
  S.heard = Date.now();
  if (r.status >= 500) throw new Offline(j.error);
  if (!r.ok) throw new Error(j.error || 'Something went wrong.');
  return j;
}
async function act(type, extra = {}) {
  try {
    const j = await post('/api/action', { ...S.sess, ...(S.as ? { as: S.as } : {}), type, ...extra });
    if (j.message) toast(j.message);
    return j;
  } catch (e) { toast(e.message, true); return null; }
}

function connect() {
  clearTimeout(S.retry);
  if (S.es) S.es.close();
  S.es = null;
  if (!S.sess || S.lost) return;
  const es = S.es = new EventSource(`/api/stream?${new URLSearchParams({ ...S.sess, ...(S.as ? { as: S.as } : {}) })}`);
  // A sleeping server can leave us hanging without ever reporting an error.
  setTimeout(() => { if (S.es === es && es.readyState === 0 && !document.hidden) { setOnline(false); S.since = Math.min(S.since, Date.now() - WAKE_AFTER); checkWake(); } }, 2500);
  es.onmessage = (e) => { if (S.es === es) receive(JSON.parse(e.data)); };
  // Never forget the seat automatically: only the player can do that.
  es.addEventListener('gone', () => { if (S.es !== es) return; es.close(); setOnline(true); S.lost = true; flush(); render(); });
  es.onerror = () => { if (S.es !== es) return; es.close(); setOnline(false); S.retry = setTimeout(connect, 4000);
    // If the server itself is up but the game won't load, the database is the problem.
    fetch('/healthz', { cache: 'no-store' }).then((r) => { S.dbFails = r.ok && r.headers.get('X-Assassin') ? S.dbFails + 1 : 0; }).catch(() => { S.dbFails = 0; });
  };
}
function setOnline(on) { if (S.online !== on) { S.online = on; S.since = Date.now(); } if (on) { S.heard = Date.now(); S.dbFails = 0; } banner(); checkWake(); }

function receive(v) {
  S.offset = v.now - Date.now(); save('offset', S.offset);
  const old = S.st;
  S.st = v; S.lost = false; save('view', v); save('savedAt', Date.now());
  const as = v.dbg ? v.dbg.as : null;
  if (as !== S.as) { S.as = as; save('as', as); }
  setOnline(true);
  if (v.version !== $('meta[name=app-version]').content && !$('#sheet').open && !S.holding) {
    let tried; try { tried = sessionStorage.getItem('v'); sessionStorage.setItem('v', v.version); } catch { tried = v.version; }
    if (tried !== v.version) return location.reload();
  }
  if (old && old.phase !== v.phase && $('#sheet').open) $('#sheet').close();
  if (S.tools && $('#sheet').open) tools();
  flush(); render();
}

function banner() {
  const el = $('#net'), q = (load('claims') || []).length;
  const show = S.sess && !S.online && Date.now() - S.since > 1500;
  el.hidden = !!S.wake || (!show && !q);
  if (el.hidden) return;
  const waking = !S.online && navigator.onLine !== false;
  const kills = `${plural(q, 'kill')} saved.`;
  el.innerHTML = (waking ? '<i class="spin"></i>' : '') + (q ? `${kills} ${S.online ? 'Sending…' : waking ? 'Sending once the server wakes.' : 'Will send when you have signal.'}`
    : S.dbFails > 2 ? 'The database isn\'t answering. Keep playing.' : waking ? 'Waking the server. Keep playing.' : `No signal. Showing the game as of ${new Date(load('savedAt') || Date.now()).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`);
}

// Kills wait here until the server has definitely heard about them.
async function flush() {
  if (S.sending) return;
  S.sending = true;
  try {
    for (;;) {
      const c = (load('claims') || [])[0];
      if (!c) break;
      let j;
      try { j = await post('/api/action', { type: 'claim', ...c }); }
      catch (e) { if (e instanceof Offline) break; j = { fail: e.message }; }
      if (j.retry) { // too many wrong codes just now: keep this one and try again shortly
        if (S.cooling !== c.id) { S.cooling = c.id; toast(`${j.fail} This one is saved and will be tried again.`, true); }
        break;
      }
      save('claims', (load('claims') || []).filter((x) => x.id !== c.id));
      toast(j.fail ? `${c.name}: ${j.fail}` : 'Confirmed. Check your new assignment.', !!j.fail);
    }
  } finally { S.sending = false; banner(); }
}
setInterval(() => { if ((load('claims') || []).length) flush(); banner(); }, 5000);

// ---------- waking the server ----------

// Free servers go to sleep and take about a minute to wake. Anyone holding a
// target keeps playing from the copy on their phone; everyone else gets this.
const WAKE_AFTER = 2500; // shorter gaps than this aren't worth a screen
const needWake = () => S.waiting > 0 || (!!S.sess && !S.invite && !S.lost && !S.online && Date.now() - S.since >= WAKE_AFTER && (!S.st || S.st.phase === 'lobby'));

function checkWake() {
  const need = needWake();
  if (need && !S.wake) {
    // Reloading the page carries on from where the ring was.
    const was = load('wake'), t = Date.now();
    S.wake = { from: was && t - was < 120000 ? was : t, done: 0, p: 0 };
    save('wake', S.wake.from);
    if ($('#sheet').open) $('#sheet').close();
    render(); requestAnimationFrame(wakeFrame);
  } else if (!need && S.wake && !S.wake.done) {
    S.wake.done = performance.now(); S.wake.at = S.wake.p; save('wake', null);
  }
}
setInterval(checkWake, 500);

function wakeScreen() {
  return `<div class="wake"><canvas class="ring" aria-hidden="true"></canvas><h2 role="status"></h2><p class="muted"></p><button class="link" data-act="reload" hidden>Try again</button></div>`;
}
function wakeText() {
  const w = S.wake, long = Date.now() - w.from > 120000, off = navigator.onLine === false;
  const [t, m] = w.done ? [S.sess ? "You're back in" : 'Ready', '']
    : off ? ['No signal', 'Check your connection. This screen will clear by itself.']
      : S.dbFails > 2 ? ["The database isn't answering", 'The host should check it on Render. Free databases stop after 30 days.']
      : [long ? 'Still waking the server' : 'Waking the server', `${long ? 'This is taking longer than usual. Check your signal.' : 'This takes about a minute.'}${S.st && S.st.durable ? ' Your game is safe.' : ''}`];
  const h = $('.wake h2'), p = $('.wake p');
  if (h.textContent !== t) h.textContent = t;
  if (p.textContent !== m) p.textContent = m;
  $('.wake button').hidden = !(long && !w.done);
}
function wakeFrame(now) {
  const w = S.wake;
  if (!w) return;
  const c = $('.wake canvas');
  if (!c) { render(); return requestAnimationFrame(wakeFrame); }
  if (w.done) {
    const e = (now - w.done) / (CALM.matches ? 1 : 450);
    w.p = Math.min(1, w.at + (1 - w.at) * e);
    if (now - w.done > 950) { S.wake = null; render(); return; }
  } else {
    // Steady for the usual minute, then ever slower, so it never claims to be finished.
    const e = (Date.now() - w.from) / 1000;
    w.p = e < 50 ? e / 60 : 0.833 + 0.147 * (1 - Math.exp((50 - e) / 40));
  }
  wakeText();
  const box = c.getBoundingClientRect(), d = Math.min(3, window.devicePixelRatio || 1), W = Math.round(box.width * d);
  if (c.width !== W) { c.width = W; c.height = Math.round(W * 46 / 54); }
  const x = c.getContext('2d'), u = W / 54;
  const fill = (color, list) => { x.fillStyle = color; x.beginPath(); for (const [i, j, r] of list) { x.moveTo((i + 0.5) * u + r * u, (j + 0.5) * u); x.arc((i + 0.5) * u, (j + 0.5) * u, r * u, 0, 7); } x.fill(); };
  x.clearRect(0, 0, c.width, c.height);
  fill('#242424', GRID);
  // The same loose ring as the target screen, so it carries straight on into the game.
  const lit = [], dim = [];
  for (const [t, rad] of RING) {
    const dot = [Math.round(26.5 + Math.cos(t) * rad * 22.68), Math.round(22.5 + Math.sin(t) * rad * 22.68)];
    if (((t + Math.PI / 2) % 6.2832) / 6.2832 <= w.p) lit.push([...dot, 0.43]); else dim.push([...dot, 0.3]);
  }
  fill('#3d3d3d', dim); fill('#f4f4f2', lit);
  fill(w.done || CALM.matches || now % 1400 < 700 ? '#ff2b2b' : '#4a0d0d', [[26.5, 22.5, 0.75]]);
  requestAnimationFrame(wakeFrame);
}
const GRID = []; for (let j = 0; j < 46; j++) for (let i = 0; i < 54; i++) GRID.push([i, j, 0.2]);

// Resolves once the server has answered, showing the screen if it's slow.
async function awake(gentle) {
  if (Date.now() - S.heard < 60000) return;
  const typed = () => [...document.querySelectorAll('#app input')].some((i) => i.value && i.value !== i.defaultValue);
  let shown = false;
  const timer = setTimeout(() => { if (!gentle || !typed()) { shown = true; S.waiting++; checkWake(); } }, WAKE_AFTER);
  for (;;) {
    try {
      const r = await fetch('/healthz', { cache: 'no-store', signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined });
      if (r.ok && r.headers.get('X-Assassin')) break;
    } catch {}
    await new Promise((ok) => setTimeout(ok, 2500));
  }
  clearTimeout(timer);
  S.heard = Date.now();
  if (shown) { S.waiting--; checkWake(); while (S.wake && !S.sess) await new Promise((ok) => setTimeout(ok, 50)); }
}

// ---------- screens ----------

const OPT = {
  swapMin: ['Task swap', (n) => (n ? `Every ${n} min` : 'Off'), [0, 15, 20, 30, 45, 60]],
  stallMin: ['Reshuffle if nobody dies for', (n) => (n ? `${n} min` : 'Off'), [0, 30, 45, 60, 90]],
  limitMin: ['Time limit', (n) => (n ? `${n / 60} hour${n > 60 ? 's' : ''}` : 'None'), [0, 60, 120, 180, 240, 360, 480]],
  deaths: ['When someone dies', (v) => (v === 'names' ? 'Announce names' : 'Keep it secret'), ['count', 'names']],
};

function home() {
  const code = (/^\/join\/(\d{4})/.exec(location.pathname) || [])[1] || '';
  const tab = S.tab;
  return `<p class="muted"><span class="led"></span>Unregistered device</p><h1 class="logo">Assassin</h1><p>Everyone has a target.<br>Someone has you.</p>
  ${tab === 'join' ? `<form data-form="join"><label for="gc">Game code</label><input id="gc" name="game" class="code" inputmode="numeric" maxlength="4" pattern="[0-9]{4}" autocomplete="off" required value="${code}">
    <label for="nm">Your name</label><input id="nm" name="name" maxlength="16" autocomplete="given-name" required>
    <p></p><button class="go">Join game</button></form>
    <div class="stack"><button class="link" data-act="tab" data-v="create">Host a new game</button><button class="link" data-act="tab" data-v="rejoin">I was already in a game</button></div>`
  : tab === 'create' ? `<form data-form="create"><label for="nm">Your name</label><input id="nm" name="name" maxlength="16" autocomplete="given-name" required>
    <label for="pn">Host PIN</label><input id="pn" name="pin" class="code" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" required>
    <p class="muted small">Pick 4 digits you'll remember, but not your bank or phone PIN. If your phone dies, this gets you back in from another one.</p>
    <div class="stack"><button class="go">Create game</button><button name="test" value="1" formnovalidate>Test on my own with bots</button></div></form><button class="link" data-act="tab" data-v="join">Back</button>`
  : `<form data-form="rejoin"><label for="rc">Rejoin code</label><input id="rc" name="code" placeholder="1234-ABCDEFGH" autocapitalize="characters" autocomplete="off" required>
    <p class="muted small">It's in your menu on the phone you joined with. If you've lost that phone, the host can give you a new code.</p>
    <button class="go">Get back in</button></form>
    <form data-form="host"><h2>Are you the host?</h2><p class="muted small">You only need the game code and your host PIN. Anyone still playing can find the game code in their menu.</p>
    <label for="hg">Game code</label><input id="hg" name="game" class="code" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" required value="${code}">
    <label for="pn">Host PIN</label><input id="pn" name="pin" class="code" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" required><p></p><button class="go">Get back in as host</button></form><button class="link" data-act="tab" data-v="join">Back</button>`}`;
}

function lobby(v) {
  const h = v.me.host, link = `${location.origin}/join/${v.game}`;
  const q = qrcode(0, 'M'); q.addData(link); q.make();
  return `<div class="center"><p class="muted">Game code</p><div class="gamecode dot-type">${v.game}</div><div class="qr" aria-label="QR code to join">${q.createSvgTag({ scalable: true, margin: 1 })}</div></div>
  <button data-act="share">Share join link</button>
  ${pinNote(v)}
  ${h && !v.durable ? '<div class="note warn">No database is connected, so this game could be lost if the server restarts. See the README to add one.</div>' : ''}
  <h2>${plural(v.players.length, 'player')}</h2>
  <div>${v.players.map((p) => `<div class="row"><span>${esc(p.name)}${p.id === v.me.id ? ' <span class="tag">you</span>' : ''}${p.host ? ' <span class="tag">host</span>' : ''}</span>${h && p.id !== v.me.id ? `<button data-act="player" data-id="${p.id}">Manage</button>` : ''}</div>`).join('')}</div>
  ${v.debug && !v.dbg ? '<div class="note warn">The host has debug mode on, so they can see every target.</div>' : ''}
  <h2>Rules</h2>
  <div>${Object.entries(OPT).map(([k, [label, fmt, vals]]) => {
    const list = v.debug && k === 'swapMin' ? [0, 1, ...vals.slice(1)] : v.debug && k === 'stallMin' ? [0, 2, ...vals.slice(1)] : vals;
    return `<div class="row"><span id="l-${k}">${label}</span>${h ? `<select data-set="${k}" aria-labelledby="l-${k}">${list.map((x) => `<option value="${x}"${x === v.settings[k] ? ' selected' : ''}>${fmt(x)}</option>`).join('')}</select>` : `<span class="muted">${fmt(v.settings[k])}</span>`}</div>`;
  }).join('')}</div>
  ${h ? `${v.debug ? '<div class="note"><b>Debug mode</b><br>Once the game starts, tap a name at the bottom of the screen to use their phone.<p></p><button data-act="do" data-type="addBot">Add a bot</button></div>' : ''}<p></p><button class="go" data-act="do" data-type="start" ${v.players.length < 3 ? 'disabled' : ''}>${v.players.length < 3 ? 'Need at least 3 players' : 'Deal targets'}</button>
    <button class="link" data-act="debug">${v.debug ? 'Turn off debug mode' : 'Debug mode: test on your own with bots'}</button>` : '<p class="center muted">Waiting for the host to start. You can close this and come back.</p>'}
  <button class="link" data-act="menu">Menu</button>`;
}

function swapState(m) {
  if (!m.swapMs) return { can: m.freeSwap, free: m.freeSwap };
  const w = Math.floor((now() - S.st.startedAt) / m.swapMs);
  return { can: m.freeSwap || w > m.swapWindow, free: m.freeSwap, next: S.st.startedAt + (w + 1) * m.swapMs };
}
const WHY = { kill: 'New assignment', reshuffle: 'Targets were reshuffled', left: 'Your target left. New assignment', late: 'Your target was already dead. New assignment', undo: 'A kill was undone. Assignment changed', swap: 'New task' };

function playing(v) {
  const m = v.me, sw = swapState(m), seen = load('seen') || {};
  const isNew = seen.k !== `${v.game}.${v.round}.${m.id}.${m.seq}`;
  const pending = (load('claims') || []).some((c) => c.target === m.target.id && c.game === v.game && (c.as || null) === S.as);
  const warn = v.stallAt && v.stallAt - now() <= v.warnMs;
  return `<div class="bar"><span><span class="led${isNew ? ' new' : ''}"></span>${v.alive} still alive</span><button data-act="menu">Menu${v.disputes && v.disputes.length ? ` (${v.disputes.length})` : ''}</button></div>
  ${warn ? `<div class="note warn">Everyone's target reshuffles in <b>${cd(v.stallAt)}</b> unless someone dies.</div>` : ''}
  <button class="card" data-hold="target" aria-label="Hold to see your target and task"><canvas data-dots="${esc(m.target.name)}" data-rows="46"></canvas>
    <span class="under"><span class="back">Hold to see your target${isNew ? `<span class="new">${WHY[m.why] || 'Your first assignment'}</span>` : ''}</span><span class="face">Get ${esc(m.target.name)} to ${esc(m.task)}</span></span></button>
  <div class="stack"><button class="go" data-act="kill" ${pending ? 'disabled' : ''}>${pending ? 'Kill waiting to send' : 'I got them'}</button>
  <button data-act="swap" ${sw.can ? '' : 'disabled'}>${sw.free ? 'Swap this task (free after a change)' : sw.can ? 'Swap this task' : m.swapMs ? `Next task swap in ${cd(sw.next)}` : 'Task swaps are off'}</button></div>
  ${pinNote(v)}
  <h2>If someone gets you</h2><p class="muted small">Quietly show them this code. Don't tell anyone else you're out.</p>
  <button class="card mini" data-hold="code" aria-label="Hold to see your death code"><span class="back">Hold for your death code</span><span class="face dot-type">${m.code}</span></button>
  ${v.endsAt ? `<p class="center muted small">Game ends in ${cd(v.endsAt)}</p>` : ''}
  ${v.settings.deaths === 'names' && v.alive < v.total ? `<h2>Out</h2><p class="muted">${v.players.filter((p) => !p.alive).map((p) => esc(p.name)).join(', ')}</p>` : ''}`;
}

function dead(v) {
  const d = v.me.death;
  return `<div class="bar"><span><span class="led off"></span>${v.alive} still alive</span><button data-act="menu">Menu${v.disputes && v.disputes.length ? ` (${v.disputes.length})` : ''}</button></div>
  <h1>You're out</h1>
  ${pinNote(v)}
  <p>${d.by ? `${esc(d.by)} got you${d.task ? '. Their task:' : '.'}` : 'You left the ring.'}</p>${d.task ? `<div class="note">Get them to ${esc(d.task)}</div>` : ''}
  <p class="muted">Keep it quiet. The rest of the party shouldn't know. You got ${plural(v.me.kills, 'kill')}, and the whole story is revealed here at the end.</p>
  ${d.out === 'kill' ? (d.dispute ? '<div class="note">Waiting for the host to decide.</div>' : '<button class="link" data-act="dispute">That was a mistake</button>') : ''}`;
}

function finished(v) {
  const e = v.end;
  return `<div class="bar"><span class="muted">${{ survivor: 'Last one standing', time: 'Time ran out', host: 'The host ended the game' }[e.reason]}</span><button data-act="menu">Menu${v.disputes && v.disputes.length ? ` (${v.disputes.length})` : ''}</button></div>
  ${e.winners.length === 1 ? `<canvas class="winner" data-dots="${esc(e.winners[0])}" data-rows="30" data-win="${v.game}.${v.round}" aria-hidden="true"></canvas><h2 style="margin-top:0" class="center">${esc(e.winners[0])} wins</h2>` : `<h1>${esc(e.winners.join(' and '))} win</h1>`}
  <h2>How it happened</h2><ol class="chain">${e.log.map((x) => `<li><time>${time(x.at)}</time><br>${x.type === 'kill' ? `<b>${esc(x.killer)}</b> got <b>${esc(x.victim)}</b>${x.task ? `<br><span class="muted small">Get them to ${esc(x.task)}</span>` : ''}` : x.type === 'left' ? `${esc(x.victim)} left` : 'Everyone was reshuffled'}</li>`).join('') || '<li class="muted">Nobody died.</li>'}</ol>
  ${v.me.death && v.me.death.out === 'kill' ? (v.me.death.dispute ? '<div class="note">Waiting for the host to decide about your elimination.</div>' : '<button class="link" data-act="dispute">My elimination was a mistake</button>') : ''}
  <h2>Kills</h2>${e.scores.map((s) => `<div class="row"><span>${esc(s.name)}${s.alive ? ' <span class="tag">survived</span>' : ''}</span><b>${s.kills}</b></div>`).join('')}
  <h2>The first ring</h2><p class="muted">${e.ring.map(esc).join(' → ')} → ${esc(e.ring[0])}</p>
  ${v.me.host ? '<p></p><button class="go" data-act="do" data-type="again">Play again with everyone</button>' : ''}`;
}

// Scanned a new game's code while this phone still has a seat somewhere else.
function inviteScreen() {
  const v = S.st, live = v && v.phase === 'playing' && v.me.alive;
  return `<h1>Join ${S.invite}?</h1><p>This phone is still in game ${esc(S.sess.game)}${v ? ` as ${esc(v.me.name)}` : ''}.</p>
  ${live ? `<div class="note warn">You're still alive in that game. To get back to it later you'll need this code:<br><span class="mono">${esc(v.me.rejoin)}</span></div>` : ''}
  <div class="stack"><button class="go" data-act="switchGame">Join game ${S.invite}</button><button data-act="stay">Stay in game ${esc(S.sess.game)}</button></div>`;
}
// Shown to a host with no PIN, such as someone who was just handed the role.
const pinNote = (v) => (v.me.host && !v.me.hasPin && !v.debug ? '<div class="note"><b>You\'re the host.</b> Set a PIN so you can get back in if your phone dies.<p></p><button data-act="pin">Set a host PIN</button></div>' : '');
const lostScreen = () => `<h1>Seat not found</h1><p>The host removed you, moved your seat to another phone, or the game was cleared.</p>
  <div class="stack"><button class="go" data-act="retry">Try again</button><button data-act="forget">Go to the start screen</button></div>`;

function render() {
  // Don't redraw under someone's finger or an open menu.
  const a = document.activeElement;
  if (S.holding || S.pressing || (a && a.tagName === 'SELECT' && $('#app').contains(a) && S.st && S.st.phase === 'lobby')) { S.dirty = true; return; }
  S.dirty = false;
  if (S.invite) { $('#app').innerHTML = inviteScreen(); $('#debug').hidden = true; return banner(); }
  if (S.wake) { if (!$('.wake')) $('#app').innerHTML = wakeScreen(); $('#debug').hidden = true; banner(); return; }
  const v = S.st;
  $('#app').innerHTML = !S.sess ? home() : S.lost ? lostScreen() : !v ? '<h1 class="logo">Assassin</h1><p class="muted">Finding your seat…</p><button class="link" data-act="forget">Go to the start screen</button>'
    : v.phase === 'lobby' ? lobby(v) : v.phase === 'finished' ? finished(v) : v.me.alive ? playing(v) : dead(v);
  document.querySelectorAll('canvas[data-dots]').forEach(setDots);
  debugBar(); banner();
}
const settle = () => { if (S.dirty) render(); };

setInterval(() => {
  let again = false;
  for (const el of document.querySelectorAll('[data-cd]')) { const left = +el.dataset.cd - now(); el.textContent = clock(left); if (left <= 0 && !S.expired.has(el.dataset.cd)) { S.expired.add(el.dataset.cd); again = true; } } // redraw once, not every second
  const v = S.st;
  if (v && v.stallAt && v.phase === 'playing') { const w = v.stallAt - now() <= v.warnMs; if (w !== S.warned) { S.warned = w; again = true; } }
  if (again && !$('#sheet').open) render();
}, 1000);

// ---------- the dot display ----------

// The loose ring is the same for every name, so it gives nothing away.
const CALM = matchMedia('(prefers-reduced-motion: reduce)');
const RING = (() => { let s = 77; const r = () => (s = (s * 16807) % 2147483647) / 2147483647; return Array.from({ length: 440 }, () => [r() * 6.2832, 0.5 + Math.pow(r(), 0.7) * 0.5, r() * 0.35]); })();

// Draws a name from a true pixel font, one dot (or a whole block of dots) per
// pixel, so the letters stay crisp. Tries every way of splitting the words and
// keeps the biggest that fits; long names get a finer grid.
const PX = 56 / 3; // the size at which one Jersey 10 pixel is exactly one canvas pixel
function nameDots(name, rows) {
  const words = name.split(/(?<=-)|\s+/).filter(Boolean);
  const join = (w) => w.join(' ').replace(/- /g, '-');
  const splits = [[join(words)]];
  for (let i = 1; i < words.length; i++) splits.push([join(words.slice(0, i)), join(words.slice(i))]);
  if (words.length > 2) splits.push(words);
  const o = document.createElement('canvas'), q = o.getContext('2d', { willReadFrequently: true });
  const setup = () => { q.font = `${PX}px Dots, Arial, sans-serif`; q.fillStyle = '#fff'; if ('fontKerning' in q) q.fontKerning = 'none'; };
  setup();
  let best;
  for (const lines of splits) {
    const w = Math.max(...lines.map((l) => Math.ceil(q.measureText(l).width))), h = 14 * lines.length - 2;
    for (let k = 1; k <= 4; k++) {
      const cols = Math.max(54, k * w + 2, Math.ceil(k * h * 54 / (rows * 0.92)));
      const score = k / cols;
      if (!best || score > best.score * 1.02) best = { lines, k, w, h, cols, score };
    }
  }
  const { lines, k, w, h, cols } = best, H = Math.round(rows * cols / 54);
  o.width = w + 2; o.height = h + 8; setup();
  lines.forEach((l, i) => q.fillText(l, Math.round((w - q.measureText(l).width) / 2), 13 + i * 14));
  const a = q.getImageData(0, 0, o.width, o.height).data, on = [];
  const x0 = Math.floor((cols - k * w) / 2), y0 = Math.round((H - k * (14 * lines.length - 4)) / 2) - 3 * k;
  for (let j = 0; j < o.height; j++) for (let i = 0; i < o.width; i++) if (a[(j * o.width + i) * 4 + 3] > 127) {
    for (let v = 0; v < k; v++) for (let u = 0; u < k; u++) on.push([x0 + i * k + u, y0 + j * k + v]);
  }
  return { cols, on };
}

function setDots(c) {
  const box = c.getBoundingClientRect(), x = c.getContext('2d');
  const rows = Math.round(54 * box.height / box.width) || +c.dataset.rows;
  const { cols, on } = nameDots(c.dataset.dots, rows);
  const S2 = Math.min(3, window.devicePixelRatio || 1), W = c.width = Math.round(box.width * S2);
  c.height = Math.round(box.height * S2);
  const n = Math.max(on.length, RING.length), R = 54 * 0.42, k = rows / 46;
  const cell = (g) => W / g;
  c.t = c.t || 0;
  c.paint = () => {
    const u0 = cell(54), u1 = cell(cols);
    x.clearRect(0, 0, c.width, c.height);
    x.fillStyle = '#242424'; x.beginPath();
    for (let j = 0; j < rows; j++) for (let i = 0; i < 54; i++) { x.moveTo((i + 0.5) * u0 + u0 * 0.2, (j + 0.5) * u0); x.arc((i + 0.5) * u0, (j + 0.5) * u0, u0 * 0.2, 0, 7); }
    x.fill();
    x.fillStyle = '#f4f4f2'; x.beginPath();
    for (let i = 0; i < n; i++) {
      const [t, rad, d] = RING[i % RING.length];
      let u = Math.max(0, Math.min(1, (c.t - d) / 0.65)); u = u * u * (3 - 2 * u);
      const ax = (Math.round(26.5 + Math.cos(t) * rad * R) + 0.5) * u0, ay = (Math.round(rows / 2 - 0.5 + Math.sin(t) * rad * R * k) + 0.5) * u0;
      const p = i < on.length ? on[i] : null;
      const px = p ? ax + ((p[0] + 0.5) * u1 - ax) * u : ax, py = p ? ay + ((p[1] + 0.5) * u1 - ay) * u : ay;
      const r = p ? u0 * 0.43 + (u1 * 0.45 - u0 * 0.43) * u : u0 * 0.43 * (1 - u);
      if (r > 0.1) { x.moveTo(px + r, py); x.arc(px, py, r, 0, 7); }
    }
    x.fill();
    if (c.t < 0.3) { x.fillStyle = '#ff2b2b'; x.beginPath(); x.arc(27 * u0, rows / 2 * u0, u0 * 0.6, 0, 7); x.fill(); }
  };
  if (c.dataset.win) {
    if (S.won === c.dataset.win) c.t = 1; else { S.won = c.dataset.win; c.paint(); return runDots(c, 1); }
  }
  c.paint();
}
function runDots(c, to) {
  cancelAnimationFrame(c.raf);
  if (CALM.matches) { c.t = to; return c.paint(); }
  let last = performance.now();
  const step = (t) => { c.t = Math.min(to, c.t + Math.max(0, t - last) / 330); last = t; c.paint(); if (c.t < to) c.raf = requestAnimationFrame(step); };
  c.raf = requestAnimationFrame(step);
}
if (document.fonts) document.fonts.load('20px Dots').then(() => document.querySelectorAll('canvas[data-dots]').forEach(setDots)).catch(() => {});
window.addEventListener('resize', () => document.querySelectorAll('canvas[data-dots]').forEach(setDots));

// ---------- hold to reveal ----------

function show(el) {
  S.holding = true; el.classList.add('show');
  if (el.dataset.hold === 'target') { save('seen', { k: `${S.st.game}.${S.st.round}.${S.st.me.id}.${S.st.me.seq}` }); for (const d of document.querySelectorAll('.card .new')) d.remove(); const l = $('.led.new'); if (l) l.classList.remove('new'); }
  const c = $('canvas', el); if (c) runDots(c, 1);
}
function hide() { if (!S.holding) return; S.holding = false; document.querySelectorAll('.card.show').forEach((c) => { c.classList.remove('show'); const d = $('canvas', c); if (d) { d.t = 0; cancelAnimationFrame(d.raf); d.paint(); } }); settle(); }
// Never redraw between a finger going down and the tap landing.
let release;
document.addEventListener('pointerdown', () => { clearTimeout(release); S.pressing = true; }, true);
for (const t of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(t, () => { clearTimeout(release); release = setTimeout(() => { S.pressing = false; settle(); }, 60); }, true);
document.addEventListener('click', () => { S.pressing = false; }, true); // the tap landed, so redraw freely
document.addEventListener('pointerdown', (e) => { const c = e.target.closest('[data-hold]'); if (c) show(c); });
for (const t of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(t, hide);
document.addEventListener('contextmenu', (e) => { if (e.target.closest('[data-hold]')) e.preventDefault(); });
document.addEventListener('keydown', (e) => { const c = e.target.closest && e.target.closest('[data-hold]'); if (c && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); if (!S.holding) show(c); } });
document.addEventListener('keyup', hide);
document.addEventListener('visibilitychange', () => { if (document.hidden) hide(); else connect(); });
window.addEventListener('online', connect);
window.addEventListener('pageshow', (e) => { if (e.persisted) connect(); });
window.addEventListener('offline', () => setOnline(false));
document.addEventListener('focusout', () => setTimeout(settle, 50));

// ---------- sheets ----------

function sheet(html, isTools) { S.tools = !!isTools; const d = $('#sheet'); d.innerHTML = html; if (!d.open) d.showModal(); }
const closeSheet = () => $('#sheet').close();
$('#sheet').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeSheet(); });
const CANCEL = '<button class="link" data-act="close">Cancel</button>';
let onYes = null;
function confirmSheet(title, text, yes, fn) { onYes = fn; sheet(`<h2>${esc(title)}</h2><p>${esc(text)}</p><div class="stack"><button class="go" data-act="yes">${esc(yes)}</button>${CANCEL}</div>`); }

function menu() {
  const v = S.st, m = v.me, on = v.phase === 'playing';
  sheet(`<h2>Menu</h2>
  ${(v.disputes || []).map((d) => `<div class="note"><p><b>${esc(d.name)}</b> says their elimination was a mistake.</p><div class="pair"><button data-act="resolve" data-id="${d.id}" data-undo="1">Undo it</button><button data-act="resolve" data-id="${d.id}">Let it stand</button></div></div>`).join('')}
  <p>Game code<br><span class="mono">${esc(v.game)}</span></p>
  ${m.host ? `<button data-act="pin">${m.hasPin ? 'Change host PIN' : 'Set a host PIN'}</button><p class="muted small">${m.hasPin ? 'If your phone dies, open the game on another phone (use a private tab if its owner is playing), choose "I was already in a game", and enter the game code and your PIN.' : 'It gets you back in from another phone if yours dies.'}</p>` : ''}
  <p>Your rejoin code<br><span class="mono">${esc(m.rejoin)}</span></p>
  <p class="muted small">Closing the app never removes you. You only need this to switch phone or browser. Keep it private: it shows your target.</p>
  <button data-act="copyRejoin">Copy rejoin link</button>
  <details><summary>How to play</summary><ul class="small">
    <li>Get your target to do your task without them realising. They have to choose to do it.</li>
    <li>When they do, quietly tell them. They show you their death code and you enter it.</li>
    <li>You take over their target and their task. You can keep that task or swap it once for free.</li>
    ${v.settings.swapMin ? `<li>Every ${v.settings.swapMin} minutes everyone gets one task swap. Unused swaps don't add up.</li>` : ''}
    ${v.settings.stallMin ? `<li>If nobody dies for ${v.settings.stallMin} minutes, everyone gets a new target and task. This stops once 3 are left.</li>` : ''}
    <li>If your target catches on, nothing changes. Try again, or swap when you can.</li>
    <li>Last one alive wins. If time runs out, most kills wins.</li></ul></details>
  ${m.host && v.phase !== 'lobby' ? `<h2>Players</h2>${v.players.filter((p) => p.id !== m.id).map((p) => `<div class="row"><span>${esc(p.name)}</span><button data-act="player" data-id="${p.id}">Manage</button></div>`).join('')}` : ''}
  <p></p><div class="stack">${m.host && on ? '<button class="danger" data-act="end">End game now</button>' : ''}<button class="danger" data-act="leave">Leave game</button><button class="link" data-act="close">Close</button></div>`);
}

function killSheet() {
  const m = S.st.me;
  sheet(`<form data-form="claim"><h2>Enter their death code</h2><p class="muted small">Ask your target to show you the 4 digits on their phone.</p>
  <label for="dc" class="small">Death code</label><input id="dc" name="code" class="code" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" required>
  ${S.st.dbg ? `<button type="button" class="link" data-act="fill">Debug: fill in ${esc(m.target.name)}'s code</button>` : ''}<input type="hidden" name="target" value="${m.target.id}"><p></p><div class="stack"><button class="go">Confirm kill</button>${CANCEL}</div></form>`);
  $('#dc').focus();
}

async function copy(text, done) { try { await navigator.clipboard.writeText(text); toast(done); } catch { sheet(`<h2>Copy this</h2><p class="mono" style="font-size:16px;white-space:normal;overflow-wrap:anywhere">${esc(text)}</p><button data-act="close">Close</button>`); } }
function enter(sess) { S.as = null; save('as', null); S.sess = sess; S.st = null; S.lost = false; save('sess', sess); save('view', null); history.replaceState(null, '', '/'); render(); connect(); }
function forget() { S.as = null; save('as', null); if (S.es) S.es.close(); S.es = null; clearTimeout(S.retry); S.sess = null; S.st = null; S.lost = false; save('sess', null); save('view', null); S.tab = 'join'; render(); }

// ---------- debug: play every seat yourself ----------

function sit(id) { if ((id || null) === S.as) return; S.as = id || null; save('as', S.as); if ($('#sheet').open) closeSheet(); connect(); window.scrollTo(0, 0); }
function debugBar() {
  const el = $('#debug'), d = S.sess && !S.lost && S.st && S.st.dbg;
  el.hidden = !d; document.body.classList.toggle('debugging', !!d);
  if (!d) return;
  const x = $('.seats', el) ? $('.seats', el).scrollLeft : 0;
  el.innerHTML = `<div class="seats">${d.seats.map((p) => `<button data-act="sit" data-id="${p.you ? '' : p.id}" aria-pressed="${p.you ? !d.as : d.as === p.id}" class="${p.alive ? '' : 'dead'}">${esc(p.name)}${p.you ? ` (you)${d.disputes ? ` ${d.disputes}!` : ''}` : ''}${p.alive ? '' : '<span class="tag"> out</span>'}</button>`).join('')}</div>${d.ring ? '<button class="toolbtn" data-act="tools">Tools</button>' : ''}`;
  $('.seats', el).scrollLeft = x;
}
function tools() {
  const d = S.st.dbg, box = $('#sheet'), y = S.tools && box.open ? box.scrollTop : 0;
  if (!d || !d.ring) return;
  sheet(`<h2>Debug tools</h2><p class="muted small">Skip time to reach swaps, the reshuffle or the time limit.</p>
  <div class="trio">${[1, 5, 30].map((n) => `<button data-act="skip" data-n="${n}">+${n} min</button>`).join('')}</div>
  <p></p><button data-act="do" data-type="debugReshuffle" ${d.ring.length < 4 ? 'disabled' : ''}>Reshuffle everyone now</button>
  <h2>Who has whom</h2>${d.ring.map((r) => `<div class="row"><span><b>${esc(r.name)}</b> has <b>${esc(r.target)}</b><br><span class="tag">Get them to ${esc(r.task)}<br>${esc(r.name)}'s death code: ${r.code}</span></span><button data-act="do" data-type="botKill" data-id="${r.id}" aria-label="${esc(r.name)} kills ${esc(r.target)}">Kill</button></div>`).join('')}
  <p></p><button class="link" data-act="close">Close</button>`, true);
  box.scrollTop = y;
}

const ACTS = {
  reload: () => location.reload(),
  pin: () => { sheet(`<form data-form="setPin"><h2>Host PIN</h2><p class="muted small">Pick 4 digits you'll remember, but not your bank or phone PIN.</p><label for="sp">New PIN</label><input id="sp" name="pin" class="code" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" required><p></p><div class="stack"><button class="go">Save PIN</button>${CANCEL}</div></form>`); $('#sp').focus(); },
  stay: () => { S.invite = null; history.replaceState(null, '', '/'); render(); },
  switchGame: async () => { S.invite = null; if (S.st && S.st.phase === 'lobby' && S.online) await post('/api/action', { ...S.sess, type: 'leave' }).catch(() => {}); forget(); }, sit: (b) => sit(b.dataset.id), tools,
  skip: (b) => act('skip', { minutes: +b.dataset.n }),
  fill: () => { const t = S.st.dbg.ring.find((x) => x.id === S.st.me.target.id); if (t) $('#dc').value = t.code; },
  tab: (b) => { S.tab = b.dataset.v; render(); }, menu, close: closeSheet, forget,
  retry: () => { S.lost = false; render(); connect(); },
  yes: async () => { const f = onYes; closeSheet(); if (f) await f(); },
  do: (b) => act(b.dataset.type, { player: b.dataset.id }),
  debug: () => act('debug', { on: !S.st.debug }),
  share: async () => { const url = `${location.origin}/join/${S.st.game}`; if (navigator.share) { try { await navigator.share({ title: 'Assassin', text: `Join my game of Assassin: ${S.st.game}`, url }); } catch {} } else copy(url, 'Link copied.'); },
  copyRejoin: () => copy(`${location.origin}/?r=${S.st.me.rejoin}`, 'Copied. Keep it to yourself.'),
  kill: killSheet,
  swap: () => { const seq = S.st.me.seq; confirmSheet('Swap this task?', "You'll get a random new one and can't go back. Your target stays the same.", 'Swap task', () => act('swap', { seq })); },
  dispute: () => confirmSheet('Ask the host to undo it?', "The host will see that you've been eliminated.", 'Ask the host', () => act('dispute')),
  resolve: async (b) => { closeSheet(); await act('resolve', { player: b.dataset.id, undo: !!b.dataset.undo }); },
  end: () => confirmSheet('End the game now?', 'Whoever has the most kills wins, and everything is revealed.', 'End game', () => act('end')),
  leave: () => confirmSheet('Leave for good?', S.st.phase === 'playing' ? "You can't come back into this round. Whoever is hunting you takes over your target. To just stop looking, close the app instead." : "You'll need to join again to play.", 'Leave game', async () => { const bot = S.as; if (await act('leave')) { if (bot) sit(null); else forget(); } }),
  player: (b) => {
    const p = S.st.players.find((x) => x.id === b.dataset.id), lob = S.st.phase === 'lobby';
    sheet(`<h2>${esc(p.name)}</h2><div class="stack">${p.bot ? '' : `<button data-act="reissue" data-id="${p.id}">New rejoin code (lost their phone)</button><button data-act="makeHost" data-id="${p.id}">Make them host</button>`}<button class="danger" data-act="remove" data-id="${p.id}">Remove from game</button>${lob ? '' : '<p class="muted small">Being offline is fine. Only remove someone who has gone home.</p>'}${CANCEL}</div>`);
  },
  makeHost: (b) => { closeSheet(); act('makeHost', { player: b.dataset.id }); },
  remove: (b) => { const p = S.st.players.find((x) => x.id === b.dataset.id); confirmSheet(`Remove ${p.name}?`, "They won't be able to come back into this round.", 'Remove', () => act('remove', { player: p.id })); },
  reissue: (b) => { const p = S.st.players.find((x) => x.id === b.dataset.id); confirmSheet(`New code for ${p.name}?`, 'This signs out their old phone.', 'Make code', async () => { const j = await act('reissue', { player: p.id }); if (j) sheet(`<h2>Code for ${esc(p.name)}</h2><p>They choose "I was already in a game" and enter:</p><p class="mono">${esc(j.rejoin)}</p><button data-act="close">Done</button>`); }); },
};
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  b.disabled = true;
  try { await ACTS[b.dataset.act](b); } finally { b.disabled = false; }
});
document.addEventListener('change', async (e) => {
  const k = e.target.dataset && e.target.dataset.set;
  if (!k) return;
  const value = k === 'deaths' ? e.target.value : +e.target.value;
  e.target.blur(); await act('settings', { key: k, value }); render();
});
document.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target, d = Object.fromEntries(new FormData(f)), kind = f.dataset.form;
  if (kind === 'setPin') { closeSheet(); await act('setPin', { pin: d.pin }); return; }
  if (kind === 'claim') {
    const id = randomId();
    save('claims', [...(load('claims') || []), { ...S.sess, ...(S.as ? { as: S.as } : {}), id, round: S.st.round, target: d.target, code: d.code, at: Math.round(now()), name: S.st.me.target.name }]);
    closeSheet(); await flush();
    if ((load('claims') || []).some((c) => c.id === id)) toast("Kill saved. It'll send when you're back online.");
    return render();
  }
  const btn = $('button.go', f), label = btn.textContent;
  btn.disabled = true; btn.textContent = 'One moment…';
  if (e.submitter && e.submitter.name === 'test') { d.test = true; delete d.pin; }
  if (kind === 'join') { // same key if they have to press Join again, so they can't be locked out of their own name
    const same = S.joining && S.joining.game === d.game && S.joining.name === d.name;
    if (!same) S.joining = { game: d.game, name: d.name, key: randomId() };
    d.key = S.joining.key;
  }
  try { await awake(); enter(await post(`/api/${kind}`, d)); } catch (err) {
    toast(err.message, true);
    if (btn.isConnected) { btn.disabled = false; btn.textContent = label; } else for (const [k, val] of Object.entries(d)) { const i = $(`#app [name="${k}"]`); if (i && i.tagName === 'INPUT') i.value = val; }
  }
});

// ---------- go ----------

(async () => {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  const inv = (/^\/join\/(\d{4})/.exec(location.pathname) || [])[1];
  if (S.sess && inv) { if (inv === S.sess.game) history.replaceState(null, '', '/'); else S.invite = inv; }
  render(); connect();
  const r = new URLSearchParams(location.search).get('r');
  if (r) {
    try { await awake(); enter(await post('/api/rejoin', { code: r })); }
    catch (e) { toast(e.message, true); if (!(e instanceof Offline)) history.replaceState(null, '', '/'); }
  } else if (!S.sess) awake(true);
})();
