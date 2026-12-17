'use strict';
// Postgres'dagi nusxa (lib/pgstore.js): qayta ishga tushish, deploydagi navbat topshirish va qulagan serverdan olish.
// Haqiqiy Postgres kerak: TEST_DATABASE_URL=postgresql://... (jadvallar shu bazada yaratiladi va o'chiriladi).
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PG = process.env.TEST_DATABASE_URL;
if (!PG) { console.log('[pgstore] TEST_DATABASE_URL yo\'q — o\'tkazib yuborildi'); process.exit(0); }

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗ FAIL:', m); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const procs = [];

function boot(name, extra = {}) {
  const port = 4300 + Math.floor(Math.random() * 600);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `manzil-${name}-`));
  const log = [];
  const p = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dir, DB_PATH: '', DATABASE_URL: PG, NODE_ENV: 'test',
      ADMIN_EMAIL: 'boss@manzil.test', ADMIN_PASSWORD: 'Str0ng-Admin-Pass!', TELEGRAM_BOT_TOKEN: '',
      PGSTORE_QUIET_MS: '200', PGSTORE_MAX_DELAY_MS: '800', PGSTORE_BEAT_MS: '500', ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stdout.on('data', d => log.push(String(d)));
  p.stderr.on('data', d => log.push(String(d)));
  const exited = new Promise(r => p.on('exit', code => r(code)));
  const srv = { name, port, dir, p, log, exited, url: `http://127.0.0.1:${port}` };
  procs.push(srv);
  return srv;
}

async function call(srv, method, p, body) {
  const r = await fetch(srv.url + p, { method, headers: body ? { 'Content-Type': 'application/json', Origin: srv.url } : { Origin: srv.url }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch (_) { j = { raw: t }; }
  return { s: r.status, ...j };
}

async function until(fn, ms = 20000, step = 150) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const v = await fn(); if (v) return v; } catch (_) {} await sleep(step); }
  return null;
}
const health = srv => call(srv, 'GET', '/api/health');
const ready = srv => until(async () => { const h = await health(srv); return h.s === 200 && h.store && h.store.owner && h; });
const saved = srv => until(async () => { const h = await health(srv); return h.store && h.store.owner && !h.store.pending && h.store.saves > 0 && h; });

async function sql(text) {
  const { Client } = require('pg');
  const c = new Client({ connectionString: PG });
  await c.connect();
  try { return (await c.query(text)).rows; } finally { await c.end(); }
}

(async () => {
  await sql('DROP TABLE IF EXISTS manzil_store, manzil_backups');
  try {
    console.log('\n[Postgres nusxasi: qayta ishga tushish]');
    const a = boot('a');
    let h = await ready(a);
    ok(h && h.persistent === true, 'DATABASE_URL bilan baza "doimiy" (2FA va boshqa himoyalar yoqiladi)');
    let r = await call(a, 'POST', '/api/auth/register', { name: 'Ali Valiyev', email: 'ali@test.uz', password: 'Tourist-pass-1' });
    ok(r.s === 200, 'A serverda mijoz ro\'yxatdan o\'tdi');
    h = await saved(a);
    ok(h && h.store.lastSavedKb > 0, `o'zgarish Postgres'ga yozildi (${h && h.store.lastSavedKb} KB, gzip)`);
    a.p.kill('SIGTERM');
    ok(await a.exited === 0, 'A SIGTERM bilan toza to\'xtadi');
    let [row] = await sql('SELECT released, snapshot_bytes FROM manzil_store WHERE id = 1');
    ok(row.released === true && row.snapshot_bytes > 0, 'navbat bo\'shatildi, nusxa joyida');

    const b = boot('b');
    ok(!!await ready(b), 'B (bo\'sh disk bilan) ishga tushdi');
    r = await call(b, 'POST', '/api/auth/login', { email: 'ali@test.uz', password: 'Tourist-pass-1' });
    ok(r.s === 200, 'A da ro\'yxatdan o\'tgan mijoz B da kira oldi — baza qayta ishga tushishdan omon qoldi');
    r = await call(b, 'POST', '/api/staff/login', { email: 'boss@manzil.test', password: 'Str0ng-Admin-Pass!' });
    ok(r.s === 200, 'admin ham o\'sha (qayta yaratilmadi)');
    const backups = await sql('SELECT day, snapshot_bytes FROM manzil_backups');
    ok(backups.length === 1 && backups[0].snapshot_bytes > 0, `kunlik nusxa Postgres'da (${backups[0] && backups[0].day})`);

    console.log('\n[Deploy: yangi server eskisi navbatni topshirishini kutadi]');
    const c = boot('c');
    h = await until(async () => { const x = await health(c); return x.s === 200 && x.starting && x; });
    ok(!!h, 'C porti darhol ochiq, /api/health "starting" deb javob beradi (deploy sog\'lom deb hisoblanadi)');
    const held = call(c, 'POST', '/api/auth/login', { email: 'vali@test.uz', password: 'Tourist-pass-2' }); // B navbatni bermaguncha kutadi
    r = await call(b, 'POST', '/api/auth/register', { name: 'Vali', email: 'vali@test.uz', password: 'Tourist-pass-2' });
    ok(r.s === 200, 'B hali ishlayapti: yangi mijoz yozildi');
    await sleep(400);
    b.p.kill('SIGTERM');
    ok(await b.exited === 0, 'B SIGTERM oldi: oxirgi o\'zgarishni yozib, navbatni bo\'shatdi');
    r = await held;
    ok(r.s === 200, 'C da kutib turgan so\'rov bajarildi: B ning eng oxirgi yozuvi ham bor');
    ok(c.log.join('').includes('kutyapman'), 'C avvalgi server topshirishini kutgani logda');

    console.log('\n[Qulash: javob bermayotgan serverdan navbatni olish]');
    r = await call(c, 'POST', '/api/auth/register', { name: 'Gul', email: 'gul@test.uz', password: 'Tourist-pass-3' });
    await saved(c);
    c.p.kill('SIGKILL');
    await c.exited;
    [row] = await sql('SELECT released FROM manzil_store WHERE id = 1');
    ok(row.released === false, 'C qulab tushdi: navbat bo\'shatilmagan');
    const t0 = Date.now();
    const d = boot('d', { PGSTORE_STALE_S: '3' });
    ok(!!await ready(d), `D navbatni ${Math.round((Date.now() - t0) / 1000)} s da oldi (C 3 s jim qoldi)`);
    r = await call(d, 'POST', '/api/auth/login', { email: 'gul@test.uz', password: 'Tourist-pass-3' });
    ok(r.s === 200, 'C qulashdan oldin yozib ulgurgan ma\'lumot D da bor');
    d.p.kill('SIGTERM');
    await d.exited;
  } catch (e) {
    fail++;
    console.log('  ✗ FAIL: kutilmagan xato', e && e.stack || e);
    for (const s of procs) console.log(`--- ${s.name} log ---\n` + s.log.join('').slice(-3000));
  } finally {
    for (const s of procs) { try { s.p.kill('SIGKILL'); } catch (_) {} try { fs.rmSync(s.dir, { recursive: true, force: true }); } catch (_) {} }
    await sql('DROP TABLE IF EXISTS manzil_store, manzil_backups').catch(() => {});
  }
  console.log(`\nNatija: ${pass} o'tdi, ${fail} muvaffaqiyatsiz`);
  process.exit(fail ? 1 : 0);
})();
