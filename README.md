# Manzil v3.5

Node.js 22+ (`node:sqlite`). Yagona npm paketi — `pg` (faqat `DATABASE_URL` berilganda ishlatiladi). Ommaviy sayt `/`,
xodimlar paneli `/admin`, tasdiqlangan gidlar platformasi `/guide`.

```bash
npm install
node server.js          # lokal; baza data/manzil.db
npm test                # 271 ta integratsion tekshiruv + Postgres nusxasi testlari (TEST_DATABASE_URL bo'lsa)
```

## Ma'lumotlar qayerda saqlanadi (v3.5)
Ilova SQLite bilan ishlaydi, bazaning to'liq nusxasi esa **Postgres'da (Neon, bepul va muddatsiz)** turadi — `lib/pgstore.js`.
Shuning uchun Render'ning **bepul** rejasida ham qayta ishga tushish, uxlash yoki deploy ma'lumotni o'chirmaydi:
- `DATABASE_URL` = Neon ulanish satri (Neon → project → Connect, region **AWS US East 2 (Ohio)**, servis bilan bir joyda).
- Ishga tushishda oxirgi nusxa tiklanadi; har o'zgarishdan keyin 2–15 soniyada yangi nusxa yoziladi (gzip, ~30 KB).
- Deployda yangi server eskisi oxirgi nusxani yozib "navbat"ni bo'shatishini kutadi (bu paytda so'rovlar bir necha soniya
  kutib turadi). Server qulab tushsa, 45 soniyadan keyin yangisi navbatni o'zi oladi.
- Kuniga bir nusxa `manzil_backups` jadvalida (oxirgi 7 kun). Tiklash: servisni to'xtating, so'ng Neon SQL Editor'da
  `UPDATE manzil_store SET snapshot = (SELECT snapshot FROM manzil_backups WHERE day = 'YYYY-MM-DD') WHERE id = 1;`
- Holat: `/api/health` → `store` (oxirgi yozilgan vaqt, hajm, yozilmagan o'zgarish bormi).
- Baza endi doimiy bo'lgani uchun production'da super admin, admin va moliya xodimlariga **2FA majburiy**: birinchi kirishda
  Google Authenticator (yoki shunga o'xshash) ilovasi bilan QR kodni skanerlang. `ADMIN_PASSWORD` faqat birinchi adminni
  yaratadi; keyin parol admin paneldan almashtiriladi.

## Render'ga deploy
1. Render → **New → Blueprint** → `Axadxon01/manzil-app` repo. `render.yaml` hammasini sozlaydi (Node 22, bepul reja, health check).
2. So'ralgan maxfiy qiymatlarni kiriting: `DATABASE_URL` (Neon), `PUBLIC_URL`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` (12+ belgi), kerak bo'lsa Stripe/Telegram/OpenAI. Bank cheklarini AI bilan o'qish uchun `GEMINI_API_KEY` (Google AI Studio'da bepul).
3. Deploy tugagach `https://<domen>/admin` ga kiring → **2FA** ni yoqing → xodimlarni qo'shing.
4. Stripe: Dashboard → Webhooks → `https://<domen>/api/payments/webhook/stripe`, hodisalar `checkout.session.completed`, `checkout.session.expired`; signing secret → `STRIPE_WEBHOOK_SECRET`.

Mavjud servis: Environment'ga `DATABASE_URL` qo'shish kifoya (build command `npm install`, start command `node server.js`).
`DATABASE_URL`siz ilova avvalgidek faqat mahalliy faylda ishlaydi: bepul rejada u har qayta ishga tushishda o'chadi.
Pullik reja + disk (`DB_PATH=/data/manzil.db`) ham ishlaydi; u holda `DATABASE_URL` shart emas.
Birinchi ishga tushishda eski `data/*.json` (foydalanuvchilar, gidlar, fikrlar) bazaga bir marta import qilinadi.

## Qisqacha arxitektura
`lib/db.js` (SQLite sxema) · `lib/security.js` (scrypt, sessiya, RBAC, TOTP, audit zanjiri) · `lib/core.js` (buyurtma, to'lov, qaytarish, ledger, hisobotlar) · `lib/guides.js` (gid platformasi: login, Telegram kodi, qurilmalar) · `lib/receipts.js` (bank o'tkazmasi, chekni AI bilan o'qish, qoidalar) · `lib/pgstore.js` (bazaning Postgres'dagi nusxasi) · `server.js` (kirish nuqtasi) · `app.js` (marshrutlar) · `public/index.html`, `public/admin.html`, `public/guide.html`.

## Parollar va "ochiq baza"
Parollar **ochiq matnda saqlanmaydi** (scrypt xesh). Admin → *Ma'lumotlar bazasi* bo'limida (faqat super admin) barcha jadvallar ko'rinadi, xeshlar yashirilgan, har ko'rish auditga yoziladi.

## Pul qoidalari
Summalar sentlarda · ikki yoqlama ledger · sandbox to'lovlar hisobotga kirmaydi · "to'langan" faqat provayder webhooki (imzo tekshiriladi) yoki moliya xodimining asoslangan qo'lda tasdig'i bilan · qaytarish: so'rov → boshqa xodim tasdiqlaydi → bajariladi (ikki kishi nazorati) · gid ulushi tur yakunlanmaguncha ushlab turiladi.

## v3.2: nima qo'shildi
- **107 ta manzil** rasmlari bilan (`data/catalog.json`; rasm muallifi va litsenziyasi har biriga yozilgan). Qidiruv, mintaqa, oy filtri; har bir manzil uchun DIY vs gid kalkulyatori.
- **Namunaviy gid va paketlar** har manzilga biriktirilgan (arab/musulmon davlatlari va O'zbekistonda ayol va erkak gid). Ular aniq "namuna" deb belgilangan: **pul olinmaydi**, mijoz so'rov yuboradi → support murojaati. Haqiqiy hamkorlar yetarli bo'lgach Admin → Gidlar → "namunalarni yashirish".
- **Gid kabineti** (o'z bronlari, daromad, baho, profil) va **tur operator kabineti** (ariza → admin tasdiqlaydi → paket qo'shadi → har paket tekshiruvdan o'tadi → bronlar).
- **Mijoz**: bronni bekor qilish (siyosat bo'yicha qaytarish %), gidga baho, Telegram'ni ulash, support.
- **Telegram bot** (`TELEGRAM_BOT_TOKEN`): bron xabarlari, "Sayohatlarim" (bekor qilish, baho), support (shikoyat/taklif/savol), parolni tiklash kodi, 12 til. Support guruhi: botni guruhga qo'shing → admin paneldagi `/support_here KOD`; xabarga Reply = mijozga javob, `/close` = yopish.
- **Parolni tiklash**: saytda "Parolni unutdingizmi?" → kod faqat hisobga ulangan Telegram'ga keladi.
- **Click va Payme** merchant API (imzo/Basic auth, summa tekshiruvi, idempotent). URL'lar `.env.example` da.
- **SEO**: `/{til}/` sahifalar, `/{til}/destinations/{slug}` (107×12), jurnal maqolalari, huquqiy sahifa, hreflang, canonical, Open Graph, JSON-LD, `sitemap.xml`, `robots.txt`.
- **Huquqiy**: maxfiylik, foydalanish shartlari, bekor qilish/qaytarish (`/{til}/legal`) — yurist ko'rib chiqishi kerak.
- **Xavfsizlik**: birinchi kirishda admin parolini almashtirish majburiy; production'da admin/moliya uchun 2FA majburiy; kunlik zaxira nusxa (Admin → Zaxira nusxalar).

## v3.3: nima qo'shildi
- **Gidlar platformasi `/guide`** (soddalashtirilgan): bosh sahifa (yaqin turlar, daromad), turlar (bronni "qabul qildim" deb belgilash), manzillar — chapda 30% ro'yxat, o'ngda 70% batafsil ko'rinish (telefonda batafsil sahifa to'liq ekranda ochiladi), profil. 3 til: o'zbek, rus, ingliz.
- **Kirish xavfsizligi**: login va parol har bir gidga **alohida, faqat Telegram bot orqali** yuboriladi (admin ham parolni ko'rmaydi), xabar 30 daqiqadan keyin o'chiriladi. Yangi qurilmadan kirishda Telegram'ga 6 xonali kod keladi; xabardagi **"Bu men emasman"** tugmasi barcha sessiyalarni yopadi va parolni almashtiradi. 5 xato paroldan keyin 15 daqiqa blok, rate limit, audit. To'xtatilgan gid darhol platformadan chiqariladi.
- **Gidni ulash**: admin gidni tasdiqlaganda, arizadagi Telegram username botga yozgan bo'lsa, login/parol avtomatik yuboriladi. Aks holda Admin → Gidlar → **Kirish** → bir martalik havola (7 kun) yoki gid botga `/gid` yozadi.
- **Bank o'tkazmasi + chekni AI tekshirishi**: mijoz bron qilganda "Bank o'tkazmasi"ni tanlaydi → rekvizitlar va to'lov maqsadi (bron kodi) → pulni o'tkazib, chek (skrinshot yoki PDF) yuklaydi — saytda yoki Telegram botda. AI (Gemini → Claude → OpenAI zaxira) chekdan faqat **ma'lumotni o'qiydi**; summa, qabul qiluvchi karta/hisob, sana, tranzaksiya raqami takrorlanmasligi, fayl takrorlanishi va tahrir izlarini **server qoidalari** tekshiradi. Natija: "mos" / "tekshirish kerak" / "mos emas". **To'lovni AI hech qachon o'zi tasdiqlamaydi** — moliya xodimi Admin → Cheklar'da pul bank hisobiga tushganini ko'rib, bitta tugma bilan tasdiqlaydi ("mos emas" bo'lsa faqat izoh bilan). Chekdagi matn ko'rsatma sifatida bajarilmaydi (prompt-injection himoyasi).
- **Sozlash**: Admin → Sozlamalar → "Bank o'tkazmasi" kartasiga rekvizitlarni kiriting (hisob raqami, MFO, INN, karta, karta egasi). Ular kiritilmaguncha saytda bu usul ko'rinmaydi.

## v3.4: tur-paketlarni bron qilish
- **Har bir tur-paket endi bron qilinadi.** Manzilning o'z paketlari (narxi taxminiy) uchun: mijoz sana, kishilar soni va izoh bilan **bron so'rovi** yuboradi — hozir pul olinmaydi. Xodim Admin → Buyurtmalar → **Yangi so'rovlar**da sanani gid/hamkor bilan kelishadi, **yakuniy narx** va mijozga izoh bilan tasdiqlaydi (yoki sabab bilan rad etadi). Shundan keyin mijozga Telegram'da xabar boradi va "Sayohatlarim"da **To'lash** tugmasi ochiladi: karta yoki bank o'tkazmasi (chek AI tekshiruvi bilan). Hamkor operator paketlari avvalgidek darhol to'lanadi.
- Botda manzil kartasidagi har bir paketda "bron" tugmasi (saytdagi bron oynasini ochadi); tasdiqlangan narxni botning o'zida bank o'tkazmasi bilan to'lash mumkin.
- "Sayohatlarim"da to'lanmay qolgan har qanday bron uchun "To'lash" (karta sahifasi yopilib qolsa ham).
- **Bepul reja himoyasi**: diskisiz serverda gid parol xabari 10 daqiqada o'chiriladi (server uxlashidan oldin); Stripe'da to'lov bo'lib, bazada yozuvi yo'q bo'lsa (server qayta ishga tushgan), xodimlarga Telegram'da darhol ogohlantirish boradi. Ogohlantirish baza o'chganda ham yetib borishi uchun Render'da `TELEGRAM_ADMIN_CHAT_ID` o'rnatilgan bo'lsin.
