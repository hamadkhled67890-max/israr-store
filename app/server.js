// ISRĀR Caps — store server
// Express + SQLite. Orders, server-side pricing, Moyasar payments, admin dashboard.
'use strict';
require('./lib/env');
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const db = require('./lib/db');
const { CATALOG, SHIPPING, PROMOS, COD_FEE, quote } = require('./lib/catalog');
const moyasar = require('./lib/moyasar');

const PORT = +process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
// The site's own address: BASE_URL if set, otherwise taken from the request (works on Render without setting it)
const site = req => process.env.BASE_URL ? BASE_URL : `${req.protocol}://${req.get('host')}`;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) console.warn('WARNING: SESSION_SECRET is not set. Customers get signed out on every restart.');
if (ADMIN_PASSWORD && ADMIN_PASSWORD.length < 12) console.warn('WARNING: ADMIN_PASSWORD is short. Use 12+ characters.');
const DEMO = !moyasar.enabled && process.env.DEMO_PAYMENTS === '1';
const ONLINE = moyasar.enabled || DEMO;
// Manual wallet transfers (customer sends money to your number, you confirm in /admin)
const WALLETS = { barq: (process.env.BARQ_NUMBER || '').trim(), stcbank: (process.env.STCBANK_NUMBER || '').trim() };
const PAY_METHODS = [
  ...(ONLINE ? ['mada', 'apple', 'card', 'stcpay'] : []),
  ...(WALLETS.barq ? ['barq'] : []),
  ...(WALLETS.stcbank && !ONLINE ? ['stcbank'] : []),
  'cod'
];
const isWallet = p => p === 'barq' || p === 'stcbank';

const app = express();
// Express 4 does not catch errors thrown inside async handlers: route them to the error handler
for (const m of ['get', 'post', 'put', 'patch', 'delete', 'use']) {
  const orig = app[m].bind(app);
  app[m] = (...args) => orig(...args.map(h => typeof h === 'function' && h.length < 4 && h.constructor.name === 'AsyncFunction'
    ? (req, res, next) => h(req, res, next).catch(next) : h));
}
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '50kb' }));
const PROD = process.env.NODE_ENV === 'production';
const HTTPS = BASE_URL.startsWith('https') || PROD;
// CSP: only our own inline scripts may run (hashed at startup), so injected scripts are blocked
const fs = require('fs');
const scriptHashes = ['index.html', 'admin.html'].flatMap(f => {
  const html = fs.readFileSync(path.join(__dirname, 'public', f), 'utf8');
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`);
});
const CSP = ["default-src 'self'", `script-src 'self' ${scriptHashes.join(' ')}`, "script-src-attr 'none'",
  "style-src 'self' 'unsafe-inline'", "font-src 'self' data:",
  "img-src 'self' data: blob:", "media-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'self'",
  "object-src 'none'", "form-action 'self' https://*.moyasar.com", ...(HTTPS ? ['upgrade-insecure-requests'] : [])].join('; ');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Content-Security-Policy': CSP
  });
  if (HTTPS) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});
// Always HTTPS in production (Render passes the original scheme in x-forwarded-proto)
app.use((req, res, next) => {
  if (PROD && req.headers['x-forwarded-proto'] === 'http') return res.redirect(301, 'https://' + req.headers.host + req.originalUrl);
  if (req.path.startsWith('/api') || req.path.startsWith('/admin')) res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
});
app.get('/robots.txt', (req, res) => res.type('text/plain').send(`User-agent: *\nDisallow: /admin\nDisallow: /api/\nDisallow: /pay-demo\n`));
// Block cross-site form/API posts (CSRF): a write must come from our own pages.
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.path === '/moyasar/webhook') return next();
  const o = req.headers.origin, site = req.headers['sec-fetch-site'];
  if (o && o !== BASE_URL && o.replace(/^https?:\/\//, '') !== req.headers.host) return res.status(403).json({ error: 'bad_origin' });
  if (site && site !== 'same-origin' && site !== 'none') return res.status(403).json({ error: 'bad_origin' });
  if (!req.is('application/json') && req.method !== 'DELETE') return res.status(415).json({ error: 'json_only' });
  next();
});

/* ---------- tiny rate limiter ---------- */
const hits = new Map();
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (!h.length || now - h[h.length - 1] > 3600_000) hits.delete(k); }, 600_000).unref();
function limit(max, windowMs) {
  return (req, res, next) => {
    const k = req.ip + req.path, now = Date.now();
    const h = (hits.get(k) || []).filter(t => now - t < windowMs);
    h.push(now); hits.set(k, h);
    if (h.length > max) return res.status(429).json({ error: 'too_many_requests' });
    next();
  };
}

/* ---------- validation ---------- */
const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const phoneOk = p => /^5\d{8}$/.test(p);
const emailOk = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
const orderNo = () => 'ISR-' + crypto.randomInt(100000, 999999);

/* ---------- signed cookies ---------- */
const sign = v => v + '.' + crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('hex');
const unsign = s => {
  const i = (s || '').lastIndexOf('.'); if (i < 0) return null;
  const v = s.slice(0, i), a = Buffer.from(sign(v)), b = Buffer.from(s);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? v : null;
};
const cookie = (req, k) => (req.headers.cookie || '').split(';').map(x => x.trim().split('=')).find(([a]) => a === k)?.[1];
const setCookie = (res, k, v, maxAge, same = 'Lax') => res.append('Set-Cookie',
  `${k}=${encodeURIComponent(v)}; HttpOnly; SameSite=${same}; Path=/; Max-Age=${maxAge}${HTTPS ? '; Secure' : ''}`);

/* ---------- customer accounts ---------- */
const hashPass = p => new Promise((ok, no) => { const salt = crypto.randomBytes(16);
  crypto.scrypt(p, salt, 64, { N: 16384 }, (e, k) => e ? no(e) : ok(`scrypt$${salt.toString('hex')}$${k.toString('hex')}`)); });
const checkPass = (p, stored) => new Promise(ok => { const [, salt, hash] = String(stored || '').split('$');
  if (!salt) return ok(false);
  const want = Buffer.from(hash || '', 'hex');
  crypto.scrypt(p, Buffer.from(salt, 'hex'), 64, { N: 16384 }, (e, k) => ok(!e && want.length === k.length && crypto.timingSafeEqual(k, want))); });
const DUMMY_HASH = 'scrypt$' + '0'.repeat(32) + '$' + '0'.repeat(128); // same work for unknown emails (no timing leak)
const SESSION_DAYS = 60;
async function currentCustomer(req) {
  const v = unsign(decodeURIComponent(cookie(req, 'israr_c') || ''));
  if (!v) return null;
  const [id, tv, ts] = v.split(':').map(Number);
  if (!id || Date.now() - ts > SESSION_DAYS * 864e5) return null;
  const c = await db.customerById(id);
  return c && c.token_v === tv ? c : null;
}
const startSession = (res, c) => setCookie(res, 'israr_c', sign(`${c.id}:${c.token_v}:${Date.now()}`), SESSION_DAYS * 86400);
const pub = c => ({ name: c.name, email: c.email, phone: c.phone || '', marketing: !!c.marketing, since: c.created_at });
const wishClean = a => (Array.isArray(a) ? a : []).map(x => str(x, 40)).filter(x => /^[a-z0-9-]+$/.test(x)).slice(0, 100);
async function needCustomer(req, res, next) { const c = await currentCustomer(req); if (!c) return res.status(401).json({ error: 'not_signed_in' }); req.me = c; next(); }

app.post('/api/account/register', limit(5, 15 * 60_000), async (req, res) => {
  const b = req.body || {};
  const email = str(b.email, 120).toLowerCase(), name = str(b.name, 80), pass = typeof b.password === 'string' ? b.password : '';
  const phone = str(b.phone, 20).replace(/\D/g, '').replace(/^(966|0)/, '');
  if (!name || !emailOk(email)) return res.status(400).json({ error: 'invalid_fields' });
  if (pass.length < 8 || pass.length > 200) return res.status(400).json({ error: 'weak_password' });
  if (phone && !phoneOk(phone)) return res.status(400).json({ error: 'invalid_phone' });
  if (await db.customerByEmail(email)) return res.status(409).json({ error: 'email_taken' });
  const id = await db.createCustomer({ email, name, phone, pass: await hashPass(pass), marketing: b.marketing ? 1 : 0 });
  const c = await db.customerById(id);
  if (Array.isArray(b.wishlist)) await db.wishSet(id, wishClean(b.wishlist));
  startSession(res, c);
  res.json({ ok: true, me: pub(c) });
});
const fails = new Map(); // email -> [timestamps] of wrong passwords
const locked = k => (fails.get(k) || []).filter(t => Date.now() - t < 15 * 60_000).length >= 10;
const failed = k => { const a = (fails.get(k) || []).filter(t => Date.now() - t < 15 * 60_000); a.push(Date.now()); fails.set(k, a); };
setInterval(() => { for (const [k, a] of fails) if (!a.some(t => Date.now() - t < 15 * 60_000)) fails.delete(k); }, 600_000).unref();
app.post('/api/account/login', limit(8, 15 * 60_000), async (req, res) => {
  const email = str(req.body?.email, 120), pass = typeof req.body?.password === 'string' ? req.body.password.slice(0, 200) : '';
  if (locked('c:' + email.toLowerCase())) return res.status(429).json({ error: 'too_many_requests' });
  const c = await db.customerByEmail(email);
  const ok = await checkPass(pass, c ? c.pass : DUMMY_HASH);
  if (!c || !ok) { failed('c:' + email.toLowerCase()); return res.status(401).json({ error: 'wrong_login' }); }
  await db.touchLogin(c.id);
  const local = wishClean(req.body?.wishlist);
  if (local.length) await db.wishSet(c.id, [...new Set([...db.wishGet(c.id), ...local])]);
  startSession(res, c);
  res.json({ ok: true, me: pub(c) });
});
app.post('/api/account/logout', async (req, res) => { setCookie(res, 'israr_c', '', 0); res.json({ ok: true }); });
app.get('/api/account/me', async (req, res) => {
  const c = await currentCustomer(req);
  if (!c) return res.json({ me: null });
  res.set('Cache-Control', 'no-store');
  res.json({ me: pub(c), wishlist: await db.wishGet(c.id),
    orders: (await db.ordersOfCustomer(c.id)).map(o => ({ no: o.no, status: o.status, total: o.total, created_at: o.created_at, tracking: o.tracking || '', items: o.items.map(i => ({ name: i.name, color: i.color, q: i.q, price: i.price })) })) });
});
app.patch('/api/account', needCustomer, async (req, res) => {
  const b = req.body || {};
  const f = {};
  if (b.name !== undefined) { f.name = str(b.name, 80); if (!f.name) return res.status(400).json({ error: 'invalid_fields' }); }
  if (b.phone !== undefined) { f.phone = str(b.phone, 20).replace(/\D/g, '').replace(/^(966|0)/, ''); if (f.phone && !phoneOk(f.phone)) return res.status(400).json({ error: 'invalid_phone' }); }
  if (b.marketing !== undefined) { f.marketing = b.marketing ? 1 : 0; if (!b.marketing) await db.removeSubscriber(req.me.email); }
  await db.updateCustomer(req.me.id, f);
  res.json({ ok: true, me: pub(await db.customerById(req.me.id)) });
});
app.put('/api/account/wishlist', needCustomer, async (req, res) => { await db.wishSet(req.me.id, wishClean(req.body?.items)); res.json({ ok: true }); });
app.post('/api/account/password', needCustomer, limit(5, 15 * 60_000), async (req, res) => {
  const cur = String(req.body?.current || ''), nw = String(req.body?.password || '');
  if (!(await checkPass(cur, req.me.pass))) return res.status(401).json({ error: 'wrong_password' });
  if (nw.length < 8 || nw.length > 200) return res.status(400).json({ error: 'weak_password' });
  await db.updateCustomer(req.me.id, { pass: await hashPass(nw), bump: 1 }); // signs out every other device
  startSession(res, await db.customerById(req.me.id)); res.json({ ok: true });
});
app.delete('/api/account', needCustomer, limit(5, 15 * 60_000), async (req, res) => {
  if (!(await checkPass(String(req.body?.password || ''), req.me.pass))) return res.status(401).json({ error: 'wrong_password' });
  await db.removeSubscriber(req.me.email); await db.deleteCustomer(req.me.id);
  setCookie(res, 'israr_c', '', 0); res.json({ ok: true });
});

/* ---------- visitor statistics (anonymous: no IP, no cookies, hashed id) ---------- */
const BOT = /bot|crawl|spider|slurp|preview|headless|lighthouse|monitor|curl|wget|python|node-fetch/i;
app.post('/api/hit', limit(60, 60_000), async (req, res) => {
  const ua = String(req.headers['user-agent'] || '');
  if (BOT.test(ua) || req.headers.dnt === '1') return res.status(204).end();
  const b = req.body || {};
  const raw = str(b.vid, 64); if (!raw) return res.status(204).end();
  const path = str(b.path, 40).replace(/[^a-z0-9#\/-]/gi, '') || '#home';
  let ref = '';
  try { const h = new URL(str(b.ref, 300)).hostname.replace(/^www\./, ''); if (h && h !== req.headers.host && !BASE_URL.includes(h)) ref = h.slice(0, 60); } catch {}
  const device = /iPad|Tablet/i.test(ua) ? 'tablet' : /Mobi|Android|iPhone/i.test(ua) ? 'mobile' : 'desktop';
  const vid = crypto.createHmac('sha256', SESSION_SECRET).update(raw).digest('hex').slice(0, 16);
  await db.addVisit({ day: new Date().toISOString().slice(0, 10), path, vid, ref, device });
  res.status(204).end();
});
setInterval(() => db.pruneVisits().catch(() => {}), 24 * 3600_000).unref();

/* ---------- unsubscribe (link for marketing emails) ---------- */
const unsubToken = e => crypto.createHmac('sha256', SESSION_SECRET).update('unsub:' + e.toLowerCase()).digest('hex').slice(0, 24);
app.get('/unsubscribe', async (req, res) => {
  const e = str(req.query.e, 120), t = str(req.query.t, 40);
  const ok = e && t === unsubToken(e);
  if (ok) { await db.removeSubscriber(e); const c = await db.customerByEmail(e); if (c) await db.updateCustomer(c.id, { marketing: 0 }); }
  res.type('html').send(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><body style="font-family:system-ui;background:#F5F5F3;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center"><div><h2>${ok ? 'تم إلغاء اشتراكك' : 'الرابط غير صحيح'}</h2><p style="color:#666">${ok ? 'ما راح توصلك رسائل تسويقية من إصرار.' : ''}</p><a href="/">الرجوع للمتجر</a></div>`);
});

/* ---------- public API ---------- */
app.get('/api/health', async (req, res) => { await db.ready; res.json({ ok: true, storage: db.kind === 'postgres' ? 'permanent' : 'temporary', sessions: process.env.SESSION_SECRET ? 'kept' : 'reset_on_restart' }); });
app.get('/api/config', async (req, res) => {
  res.json({ demo: DEMO, pays: PAY_METHODS, catalog: CATALOG, shipping: SHIPPING, codFee: COD_FEE });
});

app.post('/api/quote', limit(60, 60_000), async (req, res) => {
  const q = quote(req.body || {});
  if (q.error) return res.status(400).json(q);
  res.json(q);
});

app.post('/api/orders', limit(10, 60_000), async (req, res) => {
  const b = req.body || {};
  const c = b.customer || {};
  const customer = {
    name: str(c.name, 80), phone: str(c.phone, 20).replace(/\D/g, '').replace(/^(966|0)/, ''),
    email: str(c.email, 120), city: str(c.city, 60), dist: str(c.dist, 80),
    street: str(c.street, 160), short: str(c.short, 20), notes: str(c.notes, 300)
  };
  const errs = [];
  if (!customer.name) errs.push('name');
  if (!phoneOk(customer.phone)) errs.push('phone');
  if (!emailOk(customer.email)) errs.push('email');
  if (!customer.city) errs.push('city');
  if (!customer.dist) errs.push('dist');
  if (!customer.street) errs.push('street');
  if (errs.length) return res.status(400).json({ error: 'invalid_fields', fields: errs });

  const q = quote(b);
  if (q.error) return res.status(400).json(q);

  let no; do { no = orderNo(); } while (await db.getOrder(no));
  if (!PAY_METHODS.includes(q.pay)) return res.status(400).json({ error: 'pay_method_unavailable' });
  const online = q.pay !== 'cod' && !isWallet(q.pay);
  const me = await currentCustomer(req);
  if (b.marketing === true && emailOk(customer.email)) await db.addSubscriber(customer.email, 'checkout');
  await db.createOrder({
    customer_id: me ? me.id : null,
    no, status: isWallet(q.pay) ? 'awaiting_transfer' : online ? 'pending_payment' : 'received', customer, items: q.items,
    ship: q.ship, pay: q.pay, promo: q.promo, subtotal: q.subtotal, discount: q.discount,
    shipping: q.shipping, cod_fee: q.codFee, total: q.total
  });

  if (!online) return res.json({ no, next: `${site(req)}/?order=${no}#done` });

  if (DEMO) return res.json({ no, next: `${site(req)}/pay-demo?no=${no}`, demo: true });

  try {
    const inv = await moyasar.createInvoice({
      amount: Math.round(q.total * 100),
      description: `ISRĀR Caps — ${no}`,
      success_url: `${site(req)}/api/pay/return?no=${no}`,
      back_url: `${site(req)}/#checkout`,
      callback_url: `${site(req)}/api/moyasar/webhook`,
      metadata: { order_no: no }
    });
    await db.setInvoice(no, inv.id);
    res.json({ no, next: inv.url });
  } catch (e) {
    console.error('moyasar create failed', e.message);
    await db.setStatus(no, 'payment_failed');
    res.status(502).json({ error: 'payment_unavailable' });
  }
});

async function syncPayment(no) {
  const o = await db.getOrder(no);
  if (!o || !o.invoice_id || o.status !== 'pending_payment') return o;
  const inv = await moyasar.getInvoice(o.invoice_id);
  if (inv.status === 'paid' && inv.amount === Math.round(o.total * 100) && inv.currency === 'SAR') {
    await db.setStatus(no, 'received', { paid_at: new Date().toISOString() });
  } else if (['failed', 'expired', 'canceled', 'voided'].includes(inv.status)) {
    await db.setStatus(no, 'payment_failed');
  }
  return await db.getOrder(no);
}

app.get('/api/pay/return', async (req, res) => {
  const no = str(req.query.no, 20);
  try { await syncPayment(no); } catch (e) { console.error(e.message); }
  const o = await db.getOrder(no);
  if (o && o.status === 'received') return res.redirect(`/?order=${no}#done`);
  res.redirect('/?payment=failed#checkout');
});

// Moyasar notifies here; we never trust the body, we re-fetch the invoice.
app.post('/api/moyasar/webhook', async (req, res) => {
  const no = req.body?.data?.metadata?.order_no || req.body?.metadata?.order_no;
  const id = req.body?.data?.id || req.body?.id;
  try {
    const o = no ? await db.getOrder(str(no, 20)) : await db.getOrderByInvoice(str(id, 60));
    if (o) await syncPayment(o.no);
  } catch (e) { console.error('webhook', e.message); }
  res.json({ ok: true });
});

// Demo payment page (only when no Moyasar keys are set)
app.get('/pay-demo', async (req, res) => {
  if (!DEMO) return res.status(404).end();
  const o = await db.getOrder(str(req.query.no, 20));
  if (!o) return res.status(404).end();
  res.type('html').send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Demo payment</title>
<body style="font-family:system-ui;background:#F5F5F3;display:grid;place-items:center;min-height:100vh;margin:0">
<form method=post action="/pay-demo" style="background:#fff;padding:32px;max-width:380px;width:90%;display:grid;gap:14px;text-align:center">
<b>صفحة دفع تجريبية</b><p style="color:#666;margin:0">لما تضيف مفاتيح Moyasar تنقلب لصفحة الدفع الحقيقية.</p>
<div style="font-size:28px">${o.total.toFixed(2)} SAR</div><input type=hidden name=no value="${o.no}">
<button name=r value=ok style="padding:14px;background:#0a0a0a;color:#fff;border:0">ادفع (تجريبي)</button>
<button name=r value=fail style="padding:14px;background:#fff;border:1px solid #0a0a0a">فشل الدفع</button></form>`);
});
app.post('/pay-demo', express.urlencoded({ extended: false, limit: '2kb' }), async (req, res) => {
  if (!DEMO) return res.status(404).end();
  const no = str(req.body.no, 20);
  const o = await db.getOrder(no);
  if (!o || o.status !== 'pending_payment') return res.redirect('/');
  if (req.body.r === 'ok') { await db.setStatus(no, 'received', { paid_at: new Date().toISOString() }); return res.redirect(`/?order=${no}#done`); }
  await db.setStatus(no, 'payment_failed'); res.redirect('/?payment=failed#checkout');
});

app.get('/api/track', limit(20, 60_000), async (req, res) => {
  const no = str(req.query.no, 20).toUpperCase();
  const phone = str(req.query.phone, 20).replace(/\D/g, '').slice(-4);
  const o = await db.getOrder(no);
  if (!o || phone.length < 4 || !o.customer.phone.endsWith(phone)) return res.status(404).json({ error: 'not_found' });
  res.json({ no: o.no, status: o.status, tracking: o.tracking || '', created_at: o.created_at, items: o.items, total: o.total });
});

app.get('/api/order-summary', limit(30, 60_000), async (req, res) => {
  // minimal, non-sensitive summary for the thank-you page
  const o = await db.getOrder(str(req.query.no, 20));
  if (!o || o.status === 'pending_payment' || o.status === 'payment_failed') return res.status(404).json({ error: 'not_found' });
  res.json({ no: o.no, status: o.status, total: o.total, pay: o.pay, transfer: o.status === 'awaiting_transfer' ? WALLETS[o.pay] || '' : '' });
});

app.post('/api/subscribe', limit(5, 60_000), async (req, res) => {
  const email = str(req.body?.email, 120);
  if (!emailOk(email)) return res.status(400).json({ error: 'invalid_email' });
  await db.addSubscriber(email); res.json({ ok: true });
});

app.post('/api/contact', limit(5, 60_000), async (req, res) => {
  const b = req.body || {};
  const m = { name: str(b.name, 80), email: str(b.email, 120), topic: str(b.topic, 60), message: str(b.message, 3000) };
  if (!m.name || !emailOk(m.email) || !m.message) return res.status(400).json({ error: 'invalid_fields' });
  await db.addMessage(m); res.json({ ok: true });
});

/* ---------- admin ---------- */
function admin(req, res, next) {
  const v = unsign(decodeURIComponent(cookie(req, 'israr_admin') || ''));
  const [ts, tag] = (v || '').split(':');
  if (v && ADMIN_PASSWORD && tag === adminTag() && Date.now() - +ts < 3 * 864e5) return next();
  res.status(401).json({ error: 'unauthorized' });
}
const adminTag = () => crypto.createHmac('sha256', SESSION_SECRET).update('admin:' + ADMIN_PASSWORD).digest('hex').slice(0, 16);
app.post('/api/admin/login', limit(5, 15 * 60_000), async (req, res) => {
  const p = typeof req.body?.password === 'string' ? req.body.password.slice(0, 200) : '';
  if (!ADMIN_PASSWORD) return res.status(503).json({ error: 'admin_password_not_set' });
  if (locked('admin')) return res.status(429).json({ error: 'too_many_requests' });
  const a = Buffer.from(p), b = Buffer.from(ADMIN_PASSWORD);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { failed('admin'); console.warn('admin login failed from', req.ip); return res.status(401).json({ error: 'wrong_password' }); }
  setCookie(res, 'israr_admin', sign(Date.now() + ':' + adminTag()), 3 * 86400, 'Strict');
  res.json({ ok: true });
});
app.post('/api/admin/logout', async (req, res) => { setCookie(res, 'israr_admin', '', 0, 'Strict'); res.json({ ok: true }); });
app.use('/api/admin', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
app.get('/api/admin/analytics', admin, async (req, res) => res.json(await db.analytics(Math.min(365, Math.max(1, +req.query.days || 30)))));
app.get('/api/admin/customers', admin, async (req, res) => res.json(await db.listCustomers()));
app.get('/api/admin/audience', admin, async (req, res) => res.json(await db.audience()));
const csvq = v => '"' + String(v ?? '').replace(/^[=+\-@]/, "'$&").replace(/"/g, '""') + '"';
app.get('/api/admin/audience.csv', admin, async (req, res) => {
  const rows = (await db.audience()).map(a => [a.email, a.source, a.at, `${site(req)}/unsubscribe?e=${encodeURIComponent(a.email)}&t=${unsubToken(a.email)}`].map(csvq).join(','));
  res.type('text/csv').set('Content-Disposition', 'attachment; filename="israr-emails.csv"').send('\ufeff' + ['email,source,date,unsubscribe_link'].concat(rows).join('\n'));
});
app.get('/api/admin/backup', admin, async (req, res) => {
  const data = await db.exportAll();
  res.set('Content-Disposition', `attachment; filename="israr-backup-${new Date().toISOString().slice(0, 10)}.json"`).type('application/json')
    .send(JSON.stringify({ exported_at: new Date().toISOString(), ...data }, null, 1));
});
app.get('/api/admin/orders', admin, async (req, res) => res.json(await db.listOrders()));
app.get('/api/admin/stats', admin, async (req, res) => res.json(await db.stats()));
app.patch('/api/admin/orders/:no', admin, async (req, res) => {
  const st = str(req.body?.status, 30);
  const allowed = ['awaiting_transfer', 'received', 'preparing', 'shipped', 'delivered', 'cancelled', 'refunded'];
  if (!allowed.includes(st)) return res.status(400).json({ error: 'bad_status' });
  const o = await db.getOrder(str(req.params.no, 20));
  if (!o) return res.status(404).json({ error: 'not_found' });
  await db.setStatus(o.no, st, { tracking: str(req.body?.tracking, 80) || o.tracking || '' });
  res.json(await db.getOrder(o.no));
});
app.get('/api/admin/messages', admin, async (req, res) => res.json(await db.listMessages()));
app.get('/api/admin/subscribers', admin, async (req, res) => res.json(await db.listSubscribers()));
app.get('/api/admin/orders.csv', admin, async (req, res) => {
  const rows = await db.listOrders();
  const q = csvq;
  const csv = ['no,date,status,name,phone,email,city,district,street,items,total,pay']
    .concat(rows.map(o => [o.no, o.created_at, o.status, o.customer.name, '+966' + o.customer.phone, o.customer.email, o.customer.city, o.customer.dist, o.customer.street,
      o.items.map(i => `${i.name} x${i.q}`).join(' | '), o.total, o.pay].map(q).join(','))).join('\n');
  res.type('text/csv').set('Content-Disposition', 'attachment; filename="israr-orders.csv"').send('\ufeff' + csv);
});
app.get('/admin', async (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

/* ---------- static site ---------- */
app.use('/fonts', express.static(path.join(__dirname, 'public', 'fonts'), { maxAge: '365d', immutable: true }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '7d', setHeaders: (r, p) => { if (/\.(html|webmanifest)$/.test(p) || p.endsWith('sw.js')) r.set('Cache-Control', 'no-cache'); } }));
app.get('/favicon.ico', async (req, res) => res.redirect(301, '/img/favicon-48.png'));
app.get('*', async (req, res) => /\.[a-z0-9]+$/i.test(req.path) ? res.status(404).end() : res.sendFile(path.join(__dirname, 'public', 'index.html')));

// Any unexpected error: log it, answer without details (never leak internals)
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'too_large' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'bad_json' });
  console.error('error', req.method, req.path, err.message);
  if (!res.headersSent) res.status(500).json({ error: 'server_error' });
});
process.on('unhandledRejection', e => console.error('unhandled', e && e.message));

db.ready.then(() => app.listen(PORT, () => console.log(`ISRĀR store on ${BASE_URL}${moyasar.enabled ? '  (Moyasar payments ON)' : DEMO ? '  (DEMO payments)' : '  (cash on delivery only until MOYASAR_SECRET_KEY is set)'}`)));
console.log("db:", db.kind);
