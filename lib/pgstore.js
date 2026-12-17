'use strict';
/**
 * Bazani Render'ning bepul rejasida (diskisiz) ham saqlab qolish. Ilova avvalgidek SQLite bilan ishlaydi, bazaning to'liq
 * nusxasi esa tashqi Postgres'da turadi (masalan Neon: bepul, muddatsiz). Faqat DATABASE_URL berilganda yoqiladi.
 *
 *  start    — navbatni (lease) oladi: avvalgi server (deploy yoki uxlashdan oldingi) bo'lsa, u oxirgi nusxani yozib
 *             navbatni bo'shatishini kutadi; keyin oxirgi nusxani DB_PATH ga tiklaydi. Ilova shundan keyin ochiladi.
 *  attach   — baza o'zgarsa (SQLite total_changes), o'zgarishlar tingach (2 s), lekin birinchi o'zgarishdan eng kechi
 *             15 s da, baza `VACUUM INTO` bilan izchil nusxalanadi, gzip qilinadi va Postgres'ga yoziladi.
 *             Har 10 s "tirikman" belgisi; kuniga bitta nusxa manzil_backups'da ham qoladi (oxirgi 7 kun).
 *  shutdown — SIGTERM (Render uxlatganda yoki deployda): oxirgi nusxa yoziladi va navbat bo'shatiladi.
 *
 * Bir vaqtda faqat navbat egasi yozadi. Egasi 45 s jim bo'lsa (qulagan), yangi server navbatni o'zi oladi; eski server
 * buni sezsa, boshqa yozmaydi. Qattiq qulash (elektr, OOM) bo'lsa, oxirgi bir necha soniyalik o'zgarish yo'qolishi mumkin.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const ME = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;
const num = (k, d) => (Number(process.env[k]) > 0 ? Number(process.env[k]) : d);
const STALE_S = num('PGSTORE_STALE_S', 45); // navbat egasi shuncha soniya jim bo'lsa — qulagan
const BEAT_MS = num('PGSTORE_BEAT_MS', 10000);
const QUIET_MS = num('PGSTORE_QUIET_MS', 2000); // o'zgarishlar shuncha tinsa — yozamiz
const MAX_DELAY_MS = num('PGSTORE_MAX_DELAY_MS', 15000); // birinchi yozilmagan o'zgarishdan buncha vaqtdan kechikmay
const MAX_WAIT_MS = num('PGSTORE_MAX_WAIT_MS', 120000); // tirik egasi navbatni bermasa ham, shuncha kutib olamiz
const KEEP_DAYS = 7;

const url = () => String(process.env.DATABASE_URL || '').trim();
const enabled = () => /^postgres(ql)?:\/\//i.test(url()) && String(process.env.DB_PATH || '') !== ':memory:';
/** lib/db.js bilan bir xil yo'l */
const dbPath = () => process.env.DB_PATH || path.join(process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data'), 'manzil.db');
const tashkentDay = () => new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** node-postgres sozlamasi: sslmode/channel_binding kabi libpq parametrlari o'rniga aniq ssl qiymati. */
function pgConfig() {
  const u = new URL(url());
  const mode = String(u.searchParams.get('sslmode') || '').toLowerCase();
  for (const k of ['sslmode', 'channel_binding', 'sslrootcert', 'sslcert', 'sslkey']) u.searchParams.delete(k);
  // Render'ning ichki manzili (nuqtasiz host) va localhost shifrlashsiz; Neon va boshqa tashqi bazalar — TLS, sertifikat tekshiriladi
  const plain = mode === 'disable' || (!mode && (!u.hostname.includes('.') || ['127.0.0.1', '::1', '[::1]'].includes(u.hostname)));
  return {
    connectionString: u.toString(),
    ssl: plain ? false : { rejectUnauthorized: mode !== 'no-verify' },
    max: 3,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 20000,
  };
}

let pool = null;
function pg() {
  if (!pool) {
    const { Pool } = require('pg');
    pool = new Pool(pgConfig());
    pool.on('error', e => console.error('[store] Postgres ulanishi:', e.message));
  }
  return pool;
}
const q = (sql, params) => pg().query(sql, params);

async function withRetry(what, fn, totalMs = 60000) {
  const t0 = Date.now();
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (Date.now() - t0 > totalMs) throw e;
      console.error(`[store] ${what}: ${e.message} — qayta urinaman`);
      await sleep(Math.min(1000 * 2 ** i, 8000));
    }
  }
}

async function ensureTables() {
  await q(`CREATE TABLE IF NOT EXISTS manzil_store (
    id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    owner TEXT, heartbeat TIMESTAMPTZ, released BOOLEAN NOT NULL DEFAULT TRUE,
    snapshot BYTEA, snapshot_at TIMESTAMPTZ, snapshot_bytes INT, generation BIGINT NOT NULL DEFAULT 0)`);
  await q(`CREATE TABLE IF NOT EXISTS manzil_backups (
    day TEXT PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now(), snapshot BYTEA NOT NULL, snapshot_bytes INT NOT NULL)`);
  await q('INSERT INTO manzil_store (id) VALUES (1) ON CONFLICT (id) DO NOTHING');
}

// ---------------------------------------------------------------- holat
let owner = false;
let sqlite = null;
let lastFlushed = -1;
let seen = -1, lastChangeAt = 0, firstPendingAt = 0;
let flushing = null;
let retryAt = 0; // xatodan keyin Postgres'ni har yarim soniyada urmaslik uchun
let tickTimer = null, beatTimer = null;
const stats = { lastSavedAt: null, lastSavedBytes: 0, saves: 0, generation: 0, restoredFrom: null, lastError: null };

/** Navbatni oladi. Avvalgi tirik ega bo'lsa — u bo'shatguncha (yoki jim qolguncha) kutadi. */
async function acquire() {
  const t0 = Date.now();
  let announced = false;
  for (;;) {
    const c = await pg().connect();
    try {
      await c.query('BEGIN');
      const { rows: [row] } = await c.query(
        `SELECT owner, released, (heartbeat IS NULL OR heartbeat < now() - make_interval(secs => $1)) AS stale
           FROM manzil_store WHERE id = 1 FOR UPDATE`, [STALE_S]);
      const how = row.released || !row.owner ? 'bo\'sh' : row.owner === ME ? 'o\'zimniki' : row.stale ? 'avvalgi server javob bermadi' : null;
      if (how || Date.now() - t0 > MAX_WAIT_MS) {
        await c.query('UPDATE manzil_store SET owner = $1, released = FALSE, heartbeat = now() WHERE id = 1', [ME]);
        await c.query('COMMIT');
        owner = true;
        return { how: how || 'kutish muddati tugadi', previous: row.owner, waitedMs: Date.now() - t0 };
      }
      await c.query('COMMIT');
      if (!announced) { announced = true; console.log(`[store] avvalgi server (${row.owner}) bazani topshirishini kutyapman…`); }
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    await sleep(1000);
  }
}

/** Oxirgi nusxani `file` ga yozadi. Postgres'da nusxa yo'q bo'lsa, mahalliy fayl (bo'lsa) o'zgarmaydi — u birinchi nusxa bo'ladi. */
async function restore(file) {
  const { rows: [row] } = await q('SELECT snapshot, snapshot_at, generation FROM manzil_store WHERE id = 1');
  if (!row || !row.snapshot) return { restored: false };
  const raw = zlib.gunzipSync(row.snapshot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const f of [file, file + '-wal', file + '-shm', file + '-journal']) { try { fs.unlinkSync(f); } catch (_) {} }
  fs.writeFileSync(file, raw);
  stats.generation = Number(row.generation);
  stats.restoredFrom = row.snapshot_at;
  return { restored: true, at: row.snapshot_at, bytes: raw.length, generation: stats.generation };
}

/** Kirish nuqtasi (server.js) uchun: jadvallar → navbat → tiklash. Ilova (lib/db.js) shundan keyin yuklanadi. */
async function start(file = dbPath()) {
  await withRetry('Postgres', ensureTables);
  const lease = await withRetry('navbat', acquire);
  const info = await withRetry('tiklash', () => restore(file));
  return { ...info, lease };
}

const changes = () => sqlite.prepare('SELECT total_changes() AS c').get().c;

function snapshotBytes() {
  const tmp = path.join(os.tmpdir(), `manzil-snap-${process.pid}-${crypto.randomBytes(4).toString('hex')}.db`);
  sqlite.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
  try { return fs.readFileSync(tmp); } finally { try { fs.unlinkSync(tmp); } catch (_) {} }
}

function lost() {
  if (!owner) return;
  owner = false;
  console.error('[store] DIQQAT: bazani boshqa server oldi — bu server endi nusxa yozmaydi.');
}

/** Bazaning hozirgi holatini Postgres'ga yozadi (faqat navbat egasi). */
function flush() {
  if (flushing) return flushing;
  flushing = (async () => {
    if (!owner || !sqlite) return false;
    const c = changes(); // VACUUM INTO bilan bir sinxron qadamda: orada boshqa yozuv bo'lishi mumkin emas
    const gz = zlib.gzipSync(snapshotBytes(), { level: 6 });
    const client = await pg().connect();
    try {
      await client.query('BEGIN');
      const { rows: [row] } = await client.query('SELECT owner FROM manzil_store WHERE id = 1 FOR UPDATE');
      if (!row || row.owner !== ME) { await client.query('ROLLBACK'); lost(); return false; }
      const { rows: [g] } = await client.query(
        `UPDATE manzil_store SET snapshot = $1, snapshot_at = now(), snapshot_bytes = $2, generation = generation + 1, heartbeat = now()
          WHERE id = 1 RETURNING generation, snapshot_at`, [gz, gz.length]);
      await client.query('COMMIT');
      lastFlushed = c;
      firstPendingAt = 0;
      Object.assign(stats, { lastSavedAt: g.snapshot_at, lastSavedBytes: gz.length, generation: Number(g.generation), lastError: null });
      stats.saves++;
      return true;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      stats.lastError = e.message;
      throw e;
    } finally {
      client.release();
    }
  })().finally(() => { flushing = null; });
  return flushing;
}

function tick() {
  if (!owner || !sqlite || flushing) return;
  const c = changes();
  if (c === lastFlushed) { firstPendingAt = 0; return; }
  const t = Date.now();
  if (c !== seen) { seen = c; lastChangeAt = t; if (!firstPendingAt) firstPendingAt = t; }
  if (t < retryAt) return;
  if (t - lastChangeAt >= QUIET_MS || t - firstPendingAt >= MAX_DELAY_MS) {
    flush().catch(e => { retryAt = Date.now() + 5000; console.error('[store] nusxa yozilmadi:', e.message); });
  }
}

async function beat() {
  if (!owner) return;
  const r = await q('UPDATE manzil_store SET heartbeat = now() WHERE id = 1 AND owner = $1', [ME]);
  if (!r.rowCount) lost();
}

/** Bugungi kunlik nusxa (Toshkent sanasi) bo'lmasa — yozadi; 7 kundan eskilari o'chadi. */
async function saveDaily(bytes) {
  if (!owner) return false;
  const day = tashkentDay();
  const gz = zlib.gzipSync(bytes || snapshotBytes(), { level: 6 });
  await q(`INSERT INTO manzil_backups (day, at, snapshot, snapshot_bytes) VALUES ($1, now(), $2, $3)
           ON CONFLICT (day) DO UPDATE SET at = now(), snapshot = excluded.snapshot, snapshot_bytes = excluded.snapshot_bytes`, [day, gz, gz.length]);
  await q(`DELETE FROM manzil_backups WHERE day NOT IN (SELECT day FROM manzil_backups ORDER BY day DESC LIMIT ${KEEP_DAYS})`);
  return true;
}

async function dailyIfMissing() {
  const { rowCount } = await q('SELECT 1 FROM manzil_backups WHERE day = $1', [tashkentDay()]);
  if (!rowCount) await saveDaily();
}

/** Ilova bazasi (lib/db.js `raw`) ochilgach chaqiriladi. */
function attach(raw, info = {}) {
  sqlite = raw;
  lastFlushed = info.restored ? changes() : -1; // yangi baza: birinchi nusxa darhol yoziladi
  seen = -1;
  tickTimer = setInterval(tick, 500);
  tickTimer.unref();
  beatTimer = setInterval(() => beat().catch(e => console.error('[store] tirik belgisi:', e.message)), BEAT_MS);
  beatTimer.unref();
  dailyIfMissing().catch(e => console.error('[store] kunlik nusxa:', e.message));
}

/** SIGTERM: oxirgi o'zgarishlarni yozadi va navbatni bo'shatadi. */
async function shutdown() {
  clearInterval(tickTimer);
  clearInterval(beatTimer);
  if (owner) {
    try {
      if (flushing) await flushing.catch(() => {});
      if (sqlite && changes() !== lastFlushed) await flush();
    } catch (e) {
      console.error('[store] oxirgi nusxa yozilmadi:', e.message);
    }
    try { await q('UPDATE manzil_store SET released = TRUE, heartbeat = now() WHERE id = 1 AND owner = $1', [ME]); } catch (e) {
      console.error('[store] navbat bo\'shatilmadi:', e.message);
    }
  }
  owner = false;
  if (pool) { const p = pool; pool = null; await p.end().catch(() => {}); }
}

/** /api/health uchun (maxfiy ma'lumotsiz). */
function status() {
  if (!enabled()) return { enabled: false };
  return {
    enabled: true,
    owner,
    lastSavedAt: stats.lastSavedAt,
    lastSavedKb: Math.round(stats.lastSavedBytes / 1024),
    saves: stats.saves,
    generation: stats.generation,
    pending: !!(sqlite && owner && changes() !== lastFlushed),
    lastError: stats.lastError,
  };
}

module.exports = { enabled, dbPath, start, attach, flush, shutdown, saveDaily, status, ME };
