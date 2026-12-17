'use strict';
/**
 * MANZIL — kirish nuqtasi: `node server.js`.
 *
 * Oddiy holat: ilova (app.js) yuklanadi va port ochiladi.
 *
 * DATABASE_URL (Postgres, masalan Neon) berilgan bo'lsa, baza Render'ning bepul rejasida ham saqlanadi (lib/pgstore.js):
 *   1) port darhol ochiladi: /api/health javob beradi, boshqa so'rovlar baza tayyor bo'lguncha kutib turadi;
 *   2) avvalgi server (deploy yoki uxlashdan oldingi) bazaning oxirgi nusxasini yozib, navbatni bo'shatishi kutiladi;
 *   3) nusxa DB_PATH ga tiklanadi, ilova yuklanadi va kutib turgan so'rovlar bajariladi.
 * To'xtatilganda (SIGTERM) bajarilayotgan so'rovlar tugashi kutiladi, oxirgi o'zgarishlar yoziladi va navbat bo'shatiladi.
 */
const http = require('http');
require('./lib/env').load();
const store = require('./lib/pgstore');

const PORT = Number(process.env.PORT) || 3000;
const HOLD_MS = 25000; // baza tayyorlanayotganda so'rov shuncha kutadi, keyin 503
const MAX_WAITING = 200;

let active = 0; // bajarilayotgan so'rovlar (to'xtashdan oldin tugashi kutiladi)
function track(req, res) {
  active++;
  let done = false;
  const end = () => { if (!done) { done = true; active--; } };
  res.on('finish', end);
  res.on('close', end);
}

function busy(res) {
  if (res.headersSent) return;
  res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '10' });
  res.end("Manzil ishga tushmoqda, bir necha soniyadan keyin qayta urinib ko'ring.");
}

if (!store.enabled()) {
  const app = require('./app');
  const server = http.createServer(app.handler);
  server.requestTimeout = 30000; server.headersTimeout = 15000;
  app.bootstrapAdmin().then(() => server.listen(PORT, app.afterListen));
  process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
} else {
  // Baza Postgres'dagi nusxadan tiklanadi va har o'zgarishdan keyin u yerga yoziladi: qayta ishga tushish ma'lumotni o'chirmaydi.
  // Shuning uchun lib/db.js "doimiy baza" himoyalarini yoqadi (production'da admin va moliya xodimlariga 2FA majburiy).
  process.env.PERSISTENT_DB = 'true';
  let appHandler = null;
  const waiting = [];

  const server = http.createServer((req, res) => {
    track(req, res);
    if (appHandler) return appHandler(req, res);
    if (req.url === '/api/health' || req.url.startsWith('/api/health?')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ ok: true, starting: true }));
    }
    if (waiting.length >= MAX_WAITING) return busy(res);
    const entry = { req, res, timer: setTimeout(() => { const i = waiting.indexOf(entry); if (i >= 0) waiting.splice(i, 1); busy(res); }, HOLD_MS) };
    waiting.push(entry);
  });
  server.requestTimeout = 30000; server.headersTimeout = 15000;
  server.listen(PORT, () => console.log(`[server] port ${PORT} ochiq; baza Postgres'dan tayyorlanmoqda…`));

  (async () => {
    const info = await store.start(store.dbPath());
    console.log(`[store] navbat: ${info.lease.how}${info.lease.waitedMs > 1500 ? ` (${Math.round(info.lease.waitedMs / 1000)} s kutildi)` : ''}; `
      + (info.restored ? `baza tiklandi: ${Math.round(info.bytes / 1024)} KB, ${new Date(info.at).toISOString()} holati` : 'Postgres\'da nusxa yo\'q — yangi baza'));
    const app = require('./app'); // lib/db.js tiklangan faylni shu yerda ochadi
    store.attach(require('./lib/db').raw, info);
    await app.bootstrapAdmin();
    appHandler = app.handler;
    for (const w of waiting.splice(0)) { clearTimeout(w.timer); if (!w.res.headersSent) app.handler(w.req, w.res); }
    app.afterListen();
  })().catch(e => {
    console.error('[store] FATAL: baza tayyorlanmadi —', e && e.stack || e);
    // Postgres'siz ishlash ma'lumotni jimgina yo'qotardi; Render jarayonni qayta ishga tushiradi va yana urinadi.
    process.exit(1);
  });

  let stopping = false;
  const stop = async signal => {
    if (stopping) return;
    stopping = true;
    console.log(`[server] ${signal}: to'xtayapman — oxirgi o'zgarishlar Postgres'ga yoziladi`);
    server.close();
    for (const w of waiting.splice(0)) { clearTimeout(w.timer); busy(w.res); }
    for (let i = 0; i < 100 && active > 0; i++) await new Promise(r => setTimeout(r, 100)); // 10 s gacha
    await store.shutdown();
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}
