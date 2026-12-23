'use strict';
// Where games live. Every change is read, applied and saved as one step, so a
// restart or a sleeping server never loses anything.
//   DATABASE_URL set: Postgres (use this when deployed).
//   Otherwise: one JSON file per game in ./data (fine on your own computer, but
//   Render wipes local files, so it is NOT safe there).
const fs = require('fs');
const path = require('path');

function fileStore(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = (code) => path.join(dir, `${code}.json`);
  const locks = new Map();
  const read = (code) => { try { return JSON.parse(fs.readFileSync(file(code), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
  const write = (code, g) => { const t = `${file(code)}.tmp`; fs.writeFileSync(t, JSON.stringify(g)); fs.renameSync(t, file(code)); };
  return {
    durable: false,
    async create(code, g) { if (fs.existsSync(file(code))) return false; write(code, g); return true; },
    async update(code, fn) {
      const run = (locks.get(code) || Promise.resolve()).then(() => {
        const g = read(code);
        const before = JSON.stringify(g);
        const out = fn(g);
        if (g && JSON.stringify(g) !== before) write(code, g);
        return out;
      });
      const settled = run.catch(() => {});
      locks.set(code, settled);
      settled.then(() => { if (locks.get(code) === settled) locks.delete(code); });
      return run;
    },
    async prune(before) {
      for (const f of fs.readdirSync(dir)) if (/^\d+\.json$/.test(f) && fs.statSync(path.join(dir, f)).mtimeMs < before) fs.unlinkSync(path.join(dir, f));
    },
    async close() {},
  };
}

function pgStore(url) {
  const { Pool } = require('pg');
  const external = /\.render\.com/.test(url); // Render's outside address needs TLS; the internal one doesn't
  const pool = new Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 10000, ...(external ? { ssl: { rejectUnauthorized: false } } : {}) });
  pool.on('error', (e) => console.error('Database connection dropped:', e.message));
  let ready = null;
  const init = () => (ready ||= pool.query(`CREATE TABLE IF NOT EXISTS assassin_games (
      code text PRIMARY KEY, state jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`)
    .catch((e) => { ready = null; throw e; }));
  return {
    durable: true,
    async create(code, g) {
      await init();
      const r = await pool.query('INSERT INTO assassin_games (code, state) VALUES ($1, $2) ON CONFLICT DO NOTHING', [code, JSON.stringify(g)]);
      return r.rowCount === 1;
    },
    async update(code, fn) {
      await init();
      const c = await pool.connect();
      let broken;
      try {
        await c.query('BEGIN');
        const r = await c.query('SELECT state FROM assassin_games WHERE code = $1 FOR UPDATE', [code]); // one change at a time per game
        const g = r.rows[0] ? r.rows[0].state : null;
        const before = JSON.stringify(g);
        const out = fn(g);
        if (g && JSON.stringify(g) !== before) await c.query('UPDATE assassin_games SET state = $2, updated_at = now() WHERE code = $1', [code, JSON.stringify(g)]);
        await c.query('COMMIT');
        return out;
      } catch (e) {
        await c.query('ROLLBACK').catch((x) => { broken = x; });
        throw e;
      } finally { c.release(broken); }
    },
    async prune(before) { await init(); await pool.query('DELETE FROM assassin_games WHERE updated_at < $1', [new Date(before)]); },
    async close() { await pool.end(); },
  };
}

module.exports = () => (process.env.DATABASE_URL ? pgStore(process.env.DATABASE_URL) : fileStore(process.env.DATA_DIR || path.join(__dirname, 'data')));
