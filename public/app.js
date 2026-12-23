'use strict';
// Assassin — phone app. Keeps the last known game on the phone so your target,
// task and death code are readable with no signal, and saves kills to send later.

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const load = (k) => { try { return JSON.parse(localStorage.getItem('assassin-' + k)); } catch { return null; } };
const save = (k, v) => { try { v == null ? localStorage.removeItem('assassin-' + k) : localStorage.setItem('assassin-' + k, JSON.stringify(v)); } catch {} };

const S = { sess: load('sess'), st: null, es: null, online: false, offset: load('offset') || 0, lost: false, holding: false, dirty: false, tab: 'join', sending: false, retry: null, since: Date.now() };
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
  if (r.status >= 500) throw new Offline(j.error);
  if (!r.ok) throw new Error(j.error || 'Something went wrong.');
  return j;
}
async function act(type, extra = {}) {
  try {
    const j = await post('/api/action', { ...S.sess, type, ...extra });
    if (j.message) toast(j.message);
    return j;
  } catch (e) { toast(e.message, true); return null; }
}

function connect() {
  clearTimeout(S.retry);
  if (S.es) S.es.close();
  S.es = null;
  if (!S.sess || S.lost) return;
  const es = S.es = new EventSource(`/api/stream?${new URLSearchParams(S.sess)}`);
  es.onmessage = (e) => { if (S.es === es) receive(JSON.parse(e.data)); };
  // Never forget the seat automatically: only the player can do that.
  es.addEventListener('gone', () => { if (S.es !== es) return; es.close(); setOnline(true); S.lost = true; flush(); render(); });
  es.onerror = () => { if (S.es !== es) return; es.close(); setOnline(false); S.retry = setTimeout(connect, 4000); };
}
function setOnline(on) { if (S.online !== on) { S.online = on; S.since = Date.now(); } banner(); }

function receive(v) {
  S.offset = v.now - Date.now(); save('offset', S.offset);
  const old = S.st;
  S.st = v; S.lost = false; save('view', v); save('savedAt', Date.now());
  setOnline(true);
  if (v.version !== $('meta[name=app-version]').content && !$('#sheet').open && !S.holding) {
    let tried; try { tried = sessionStorage.getItem('v'); sessionStorage.setItem('v', v.version); } catch { tried = v.version; }
    if (tried !== v.version) return location.reload();
  }
  if (old && old.phase !== v.phase && $('#sheet').open) $('#sheet').close();
  flush(); render();
}

function banner() {
  const el = $('#net'), q = (load('claims') || []).length;
  const show = S.sess && !S.online && Date.now() - S.since > 1500;
  el.hidden = !show && !q;
  el.textContent = q ? `${plural(q, 'kill')} saved. ${S.online ? 'Sending…' : 'Will send when you have signal.'}`
    : S.st ? `Offline. Showing the game as of ${new Date(load('savedAt') || Date.now()).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.` : 'Connecting. This can take a minute.';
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
      save('claims', (load('claims') || []).filter((x) => x.id !== c.id));
      toast(j.fail ? `${c.name}: ${j.fail}` : 'Confirmed. Check your new assignment.', !!j.fail);
    }
  } finally { S.sending = false; banner(); }
}
setInterval(() => { if ((load('claims') || []).length) flush(); banner(); }, 5000);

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
  return `<h1>Assassin</h1><p class="muted">Everyone has a target. Someone has you.</p>
  ${tab === 'join' ? `<form data-form="join"><label for="gc">Game code</label><input id="gc" name="game" class="code" inputmode="numeric" maxlength="4" pattern="[0-9]{4}" autocomplete="off" required value="${code}">
    <label for="nm">Your name</label><input id="nm" name="name" maxlength="16" autocomplete="given-name" required>
    <p></p><button class="go">Join game</button></form>
    <div class="stack"><button class="link" data-act="tab" data-v="create">Host a new game</button><button class="link" data-act="tab" data-v="rejoin">I was already in a game</button></div>`
  : tab === 'create' ? `<form data-form="create"><label for="nm">Your name</label><input id="nm" name="name" maxlength="16" autocomplete="given-name" required>
    <p></p><button class="go">Create game</button></form><button class="link" data-act="tab" data-v="join">Back</button>`
  : `<form data-form="rejoin"><label for="rc">Rejoin code</label><input id="rc" name="code" placeholder="1234-ABCDEFGH" autocapitalize="characters" autocomplete="off" required>
    <p class="muted small">It's in your menu on the phone you joined with. If you've lost that phone, the host can give you a new code.</p>
    <button class="go">Get back in</button></form><button class="link" data-act="tab" data-v="join">Back</button>`}`;
}

function lobby(v) {
  const h = v.me.host, link = `${location.origin}/join/${v.game}`;
  const q = qrcode(0, 'M'); q.addData(link); q.make();
  return `<div class="center"><p class="muted">Game code</p><div class="gamecode">${v.game}</div><div class="qr" aria-label="QR code to join">${q.createSvgTag({ scalable: true, margin: 1 })}</div></div>
  <button data-act="share">Share join link</button>
  ${h && !v.durable ? '<div class="note warn">No database is connected, so this game could be lost if the server restarts. See the README to add one.</div>' : ''}
  <h2>${plural(v.players.length, 'player')}</h2>
  <div>${v.players.map((p) => `<div class="row"><span>${esc(p.name)}${p.id === v.me.id ? ' <span class="tag">you</span>' : ''}${p.host ? ' <span class="tag">host</span>' : ''}</span>${h && p.id !== v.me.id ? `<button data-act="player" data-id="${p.id}">Manage</button>` : ''}</div>`).join('')}</div>
  <h2>Rules</h2>
  <div>${Object.entries(OPT).map(([k, [label, fmt, vals]]) => {
    const list = v.debug && k === 'swapMin' ? [0, 1, ...vals.slice(1)] : v.debug && k === 'stallMin' ? [0, 2, ...vals.slice(1)] : vals;
    return `<div class="row"><span id="l-${k}">${label}</span>${h ? `<select data-set="${k}" aria-labelledby="l-${k}">${list.map((x) => `<option value="${x}"${x === v.settings[k] ? ' selected' : ''}>${fmt(x)}</option>`).join('')}</select>` : `<span class="muted">${fmt(v.settings[k])}</span>`}</div>`;
  }).join('')}</div>
  ${h ? `${v.debug ? '<p></p><button data-act="do" data-type="addBot">Add a bot</button>' : ''}<p></p><button class="go" data-act="do" data-type="start" ${v.players.length < 3 ? 'disabled' : ''}>${v.players.length < 3 ? 'Need at least 3 players' : 'Deal targets'}</button>
    <button class="link" data-act="debug">${v.debug ? 'Turn off debug mode' : 'Debug mode (test on your own)'}</button>` : '<p class="center muted">Waiting for the host to start. You can close this and come back.</p>'}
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
  const isNew = seen.k !== `${v.game}.${v.round}.${m.seq}`;
  const pending = (load('claims') || []).some((c) => c.target === m.target.id && c.game === v.game);
  const warn = v.stallAt && v.stallAt - now() <= v.warnMs;
  return `<div class="bar"><span class="alive"><b>${v.alive}</b>still alive</span><button data-act="menu">Menu${v.disputes && v.disputes.length ? ` (${v.disputes.length})` : ''}</button></div>
  ${warn ? `<div class="note warn">Everyone's target reshuffles in <b>${cd(v.stallAt)}</b> unless someone dies.</div>` : ''}
  <button class="card" data-hold="target" aria-label="Hold to see your target and task"><div class="back"><span>Hold to see your target</span>${isNew ? `<div class="dot">${WHY[m.why] || 'Your first assignment'}</div>` : ''}</div>
    <div class="face"><div class="big">${esc(m.target.name)}</div><div class="task">Get them to ${esc(m.task)}</div></div></button>
  <p></p><div class="stack"><button class="go" data-act="kill" ${pending ? 'disabled' : ''}>${pending ? 'Kill waiting to send' : 'I got them'}</button>
  <button data-act="swap" ${sw.can ? '' : 'disabled'}>${sw.free ? 'Swap this task (free after a change)' : sw.can ? 'Swap this task' : m.swapMs ? `Next task swap in ${cd(sw.next)}` : 'Task swaps are off'}</button></div>
  <h2>If someone gets you</h2><p class="muted small">Quietly show them this code. Don't tell anyone else you're out.</p>
  <button class="card mini" data-hold="code" aria-label="Hold to see your death code"><div class="back"><span>Hold to see your death code</span></div><div class="face"><div class="big">${m.code}</div></div></button>
  ${v.endsAt ? `<p class="center muted small">Game ends in ${cd(v.endsAt)}</p>` : ''}
  ${v.settings.deaths === 'names' && v.alive < v.total ? `<h2>Out</h2><p class="muted">${v.players.filter((p) => !p.alive).map((p) => esc(p.name)).join(', ')}</p>` : ''}
  ${v.ring ? `<h2>Debug</h2>${v.ring.map((r) => `<div class="row"><span><b>${esc(r.name)}</b> hunts ${esc(r.target)}<br><span class="tag">${esc(r.task)}. Code ${r.code}</span></span><button data-act="do" data-type="botKill" data-id="${r.id}">Kill</button></div>`).join('')}<p></p><button data-act="do" data-type="debugReshuffle">Reshuffle now</button>` : ''}`;
}

function dead(v) {
  const d = v.me.death;
  return `<div class="bar"><span class="alive"><b>${v.alive}</b>still alive</span><button data-act="menu">Menu${v.disputes && v.disputes.length ? ` (${v.disputes.length})` : ''}</button></div>
  <h1>You're out</h1>
  <p>${d.by ? `${esc(d.by)} got you${d.task ? '. Their task:' : '.'}` : 'You left the ring.'}</p>${d.task ? `<div class="note">Get them to ${esc(d.task)}</div>` : ''}
  <p class="muted">Keep it quiet. The rest of the party shouldn't know. You got ${plural(v.me.kills, 'kill')}, and the whole story is revealed here at the end.</p>
  ${d.out === 'kill' ? (d.dispute ? '<div class="note">Waiting for the host to decide.</div>' : '<button class="link" data-act="dispute">That was a mistake</button>') : ''}
  ${v.ring ? `<h2>Debug</h2>${v.ring.map((r) => `<div class="row"><span><b>${esc(r.name)}</b> hunts ${esc(r.target)}</span><button data-act="do" data-type="botKill" data-id="${r.id}">Kill</button></div>`).join('')}` : ''}`;
}

function finished(v) {
  const e = v.end;
  return `<div class="bar"><span class="muted">${{ survivor: 'Last one standing', time: 'Time ran out', host: 'The host ended the game' }[e.reason]}</span><button data-act="menu">Menu${v.disputes && v.disputes.length ? ` (${v.disputes.length})` : ''}</button></div>
  <h1>${esc(e.winners.join(' and '))} ${e.winners.length > 1 ? 'win' : 'wins'}</h1>
  <h2>How it happened</h2><ol class="chain">${e.log.map((x) => `<li><time>${time(x.at)}</time><br>${x.type === 'kill' ? `<b>${esc(x.killer)}</b> got <b>${esc(x.victim)}</b>${x.task ? `<br><span class="muted small">Get them to ${esc(x.task)}</span>` : ''}` : x.type === 'left' ? `${esc(x.victim)} left` : 'Everyone was reshuffled'}</li>`).join('') || '<li class="muted">Nobody died.</li>'}</ol>
  <h2>Kills</h2>${e.scores.map((s) => `<div class="row"><span>${esc(s.name)}${s.alive ? ' <span class="tag">survived</span>' : ''}</span><b>${s.kills}</b></div>`).join('')}
  <h2>The first ring</h2><p class="muted">${e.ring.map(esc).join(' → ')} → ${esc(e.ring[0])}</p>
  ${v.me.host ? '<p></p><button class="go" data-act="do" data-type="again">Play again with everyone</button>' : ''}`;
}

const lostScreen = () => `<h1>Seat not found</h1><p>The host removed you, moved your seat to another phone, or the game was cleared.</p>
  <div class="stack"><button class="go" data-act="retry">Try again</button><button data-act="forget">Go to the start screen</button></div>`;

function render() {
  // Don't redraw under someone's finger or an open menu.
  const a = document.activeElement;
  if (S.holding || (a && a.tagName === 'SELECT' && $('#app').contains(a) && S.st && S.st.phase === 'lobby')) { S.dirty = true; return; }
  S.dirty = false;
  const v = S.st;
  $('#app').innerHTML = !S.sess ? home() : S.lost ? lostScreen() : !v ? '<h1>Assassin</h1><p class="muted">Finding your seat…</p><button class="link" data-act="forget">Go to the start screen</button>'
    : v.phase === 'lobby' ? lobby(v) : v.phase === 'finished' ? finished(v) : v.me.alive ? playing(v) : dead(v);
  banner();
}
const settle = () => { if (S.dirty) render(); };

setInterval(() => {
  let again = false;
  for (const el of document.querySelectorAll('[data-cd]')) { const left = +el.dataset.cd - now(); el.textContent = clock(left); if (left <= 0) again = true; }
  const v = S.st;
  if (v && v.stallAt && v.phase === 'playing') { const w = v.stallAt - now() <= v.warnMs; if (w !== S.warned) { S.warned = w; again = true; } }
  if (again && !$('#sheet').open) render();
}, 1000);

// ---------- hold to reveal ----------

function show(el) {
  S.holding = true; el.classList.add('show');
  if (el.dataset.hold === 'target') { save('seen', { k: `${S.st.game}.${S.st.round}.${S.st.me.seq}` }); const d = $('.dot', el); if (d) d.remove(); }
}
function hide() { if (!S.holding) return; S.holding = false; document.querySelectorAll('.card.show').forEach((c) => c.classList.remove('show')); settle(); }
document.addEventListener('pointerdown', (e) => { const c = e.target.closest('[data-hold]'); if (c) show(c); });
for (const t of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(t, hide);
document.addEventListener('contextmenu', (e) => { if (e.target.closest('[data-hold]')) e.preventDefault(); });
document.addEventListener('keydown', (e) => { const c = e.target.closest && e.target.closest('[data-hold]'); if (c && (e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); if (!S.holding) show(c); } });
document.addEventListener('keyup', hide);
document.addEventListener('visibilitychange', () => { if (document.hidden) hide(); else connect(); });
window.addEventListener('online', connect);
document.addEventListener('focusout', () => setTimeout(settle, 50));

// ---------- sheets ----------

function sheet(html) { const d = $('#sheet'); d.innerHTML = html; if (!d.open) d.showModal(); }
const closeSheet = () => $('#sheet').close();
$('#sheet').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeSheet(); });
const CANCEL = '<button class="link" data-act="close">Cancel</button>';
let onYes = null;
function confirmSheet(title, text, yes, fn) { onYes = fn; sheet(`<h2>${esc(title)}</h2><p>${esc(text)}</p><div class="stack"><button class="go" data-act="yes">${esc(yes)}</button>${CANCEL}</div>`); }

function menu() {
  const v = S.st, m = v.me, on = v.phase === 'playing';
  sheet(`<h2>Menu</h2>
  ${(v.disputes || []).map((d) => `<div class="note"><p><b>${esc(d.name)}</b> says their elimination was a mistake.</p><div class="pair"><button data-act="resolve" data-id="${d.id}" data-undo="1">Undo it</button><button data-act="resolve" data-id="${d.id}">Let it stand</button></div></div>`).join('')}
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
  <input type="hidden" name="target" value="${m.target.id}"><p></p><div class="stack"><button class="go">Confirm kill</button>${CANCEL}</div></form>`);
  $('#dc').focus();
}

async function copy(text, done) { try { await navigator.clipboard.writeText(text); toast(done); } catch { sheet(`<h2>Copy this</h2><p class="mono" style="font-size:16px;white-space:normal;overflow-wrap:anywhere">${esc(text)}</p><button data-act="close">Close</button>`); } }
function enter(sess) { S.sess = sess; S.st = null; S.lost = false; save('sess', sess); save('view', null); history.replaceState(null, '', '/'); render(); connect(); }
function forget() { if (S.es) S.es.close(); S.es = null; clearTimeout(S.retry); S.sess = null; S.st = null; S.lost = false; save('sess', null); save('view', null); S.tab = 'join'; render(); }

const ACTS = {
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
  leave: () => confirmSheet('Leave for good?', S.st.phase === 'playing' ? "You can't come back into this round. Whoever is hunting you takes over your target. To just stop looking, close the app instead." : "You'll need to join again to play.", 'Leave game', async () => { if (await act('leave')) forget(); }),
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
  if (kind === 'claim') {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => x.toString(16).padStart(2, '0')).join('');
    save('claims', [...(load('claims') || []), { ...S.sess, id, round: S.st.round, target: d.target, code: d.code, at: Math.round(now()), name: S.st.me.target.name }]);
    closeSheet(); await flush();
    if ((load('claims') || []).some((c) => c.id === id)) toast("Kill saved. It'll send when you're back online.");
    return render();
  }
  const btn = $('button.go', f), label = btn.textContent;
  btn.disabled = true; btn.textContent = 'One moment…';
  try { enter(await post(`/api/${kind}`, d)); } catch (err) { toast(err.message, true); btn.disabled = false; btn.textContent = label; }
});

// ---------- go ----------

(async () => {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  render(); connect();
  const r = new URLSearchParams(location.search).get('r');
  if (r) {
    try { enter(await post('/api/rejoin', { code: r })); }
    catch (e) { toast(e.message, true); if (!(e instanceof Offline)) history.replaceState(null, '', '/'); }
  }
})();
