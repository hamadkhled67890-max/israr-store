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
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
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
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '50kb' }));
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'SAMEORIGIN',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
  });
  next();
});

/* ---------- tiny rate limiter ---------- */
const hits = new Map();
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

/* ---------- public API ---------- */
app.get('/api/config', (req, res) => {
  res.json({ demo: DEMO, pays: PAY_METHODS, catalog: CATALOG, shipping: SHIPPING, codFee: COD_FEE });
});

app.post('/api/quote', (req, res) => {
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

  let no; do { no = orderNo(); } while (db.getOrder(no));
  if (!PAY_METHODS.includes(q.pay)) return res.status(400).json({ error: 'pay_method_unavailable' });
  const online = q.pay !== 'cod' && !isWallet(q.pay);
  db.createOrder({
    no, status: isWallet(q.pay) ? 'awaiting_transfer' : online ? 'pending_payment' : 'received', customer, items: q.items,
    ship: q.ship, pay: q.pay, promo: q.promo, subtotal: q.subtotal, discount: q.discount,
    shipping: q.shipping, cod_fee: q.codFee, total: q.total
  });

  if (!online) return res.json({ no, next: `${BASE_URL}/?order=${no}#done` });

  if (DEMO) return res.json({ no, next: `${BASE_URL}/pay-demo?no=${no}`, demo: true });

  try {
    const inv = await moyasar.createInvoice({
      amount: Math.round(q.total * 100),
      description: `ISRĀR Caps — ${no}`,
      success_url: `${BASE_URL}/api/pay/return?no=${no}`,
      back_url: `${BASE_URL}/#checkout`,
      callback_url: `${BASE_URL}/api/moyasar/webhook`,
      metadata: { order_no: no }
    });
    db.setInvoice(no, inv.id);
    res.json({ no, next: inv.url });
  } catch (e) {
    console.error('moyasar create failed', e.message);
    db.setStatus(no, 'payment_failed');
    res.status(502).json({ error: 'payment_unavailable' });
  }
});

async function syncPayment(no) {
  const o = db.getOrder(no);
  if (!o || !o.invoice_id || o.status !== 'pending_payment') return o;
  const inv = await moyasar.getInvoice(o.invoice_id);
  if (inv.status === 'paid' && inv.amount === Math.round(o.total * 100) && inv.currency === 'SAR') {
    db.setStatus(no, 'received', { paid_at: new Date().toISOString() });
  } else if (['failed', 'expired', 'canceled', 'voided'].includes(inv.status)) {
    db.setStatus(no, 'payment_failed');
  }
  return db.getOrder(no);
}

app.get('/api/pay/return', async (req, res) => {
  const no = str(req.query.no, 20);
  try { await syncPayment(no); } catch (e) { console.error(e.message); }
  const o = db.getOrder(no);
  if (o && o.status === 'received') return res.redirect(`/?order=${no}#done`);
  res.redirect('/?payment=failed#checkout');
});

// Moyasar notifies here; we never trust the body, we re-fetch the invoice.
app.post('/api/moyasar/webhook', async (req, res) => {
  const no = req.body?.data?.metadata?.order_no || req.body?.metadata?.order_no;
  const id = req.body?.data?.id || req.body?.id;
  try {
    const o = no ? db.getOrder(str(no, 20)) : db.getOrderByInvoice(str(id, 60));
    if (o) await syncPayment(o.no);
  } catch (e) { console.error('webhook', e.message); }
  res.json({ ok: true });
});

// Demo payment page (only when no Moyasar keys are set)
app.get('/pay-demo', (req, res) => {
  if (!DEMO) return res.status(404).end();
  const o = db.getOrder(str(req.query.no, 20));
  if (!o) return res.status(404).end();
  res.type('html').send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Demo payment</title>
<body style="font-family:system-ui;background:#F5F5F3;display:grid;place-items:center;min-height:100vh;margin:0">
<form method=post action="/pay-demo" style="background:#fff;padding:32px;max-width:380px;width:90%;display:grid;gap:14px;text-align:center">
<b>صفحة دفع تجريبية</b><p style="color:#666;margin:0">لما تضيف مفاتيح Moyasar تنقلب لصفحة الدفع الحقيقية.</p>
<div style="font-size:28px">${o.total.toFixed(2)} SAR</div><input type=hidden name=no value="${o.no}">
<button name=r value=ok style="padding:14px;background:#0a0a0a;color:#fff;border:0">ادفع (تجريبي)</button>
<button name=r value=fail style="padding:14px;background:#fff;border:1px solid #0a0a0a">فشل الدفع</button></form>`);
});
app.post('/pay-demo', express.urlencoded({ extended: false }), (req, res) => {
  if (!DEMO) return res.status(404).end();
  const no = str(req.body.no, 20);
  const o = db.getOrder(no);
  if (!o || o.status !== 'pending_payment') return res.redirect('/');
  if (req.body.r === 'ok') { db.setStatus(no, 'received', { paid_at: new Date().toISOString() }); return res.redirect(`/?order=${no}#done`); }
  db.setStatus(no, 'payment_failed'); res.redirect('/?payment=failed#checkout');
});

app.get('/api/track', limit(20, 60_000), (req, res) => {
  const no = str(req.query.no, 20).toUpperCase();
  const phone = str(req.query.phone, 20).replace(/\D/g, '').slice(-4);
  const o = db.getOrder(no);
  if (!o || phone.length < 4 || !o.customer.phone.endsWith(phone)) return res.status(404).json({ error: 'not_found' });
  res.json({ no: o.no, status: o.status, tracking: o.tracking || '', created_at: o.created_at, items: o.items, total: o.total });
});

app.get('/api/order-summary', (req, res) => {
  // minimal, non-sensitive summary for the thank-you page
  const o = db.getOrder(str(req.query.no, 20));
  if (!o || o.status === 'pending_payment' || o.status === 'payment_failed') return res.status(404).json({ error: 'not_found' });
  res.json({ no: o.no, status: o.status, total: o.total, pay: o.pay, transfer: o.status === 'awaiting_transfer' ? WALLETS[o.pay] || '' : '' });
});

app.post('/api/subscribe', limit(5, 60_000), (req, res) => {
  const email = str(req.body?.email, 120);
  if (!emailOk(email)) return res.status(400).json({ error: 'invalid_email' });
  db.addSubscriber(email); res.json({ ok: true });
});

app.post('/api/contact', limit(5, 60_000), (req, res) => {
  const b = req.body || {};
  const m = { name: str(b.name, 80), email: str(b.email, 120), topic: str(b.topic, 60), message: str(b.message, 3000) };
  if (!m.name || !emailOk(m.email) || !m.message) return res.status(400).json({ error: 'invalid_fields' });
  db.addMessage(m); res.json({ ok: true });
});

/* ---------- admin ---------- */
const sign = v => v + '.' + crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('hex');
const unsign = s => { const i = (s || '').lastIndexOf('.'); if (i < 0) return null; const v = s.slice(0, i); return sign(v) === s ? v : null; };
const cookie = (req, k) => (req.headers.cookie || '').split(';').map(x => x.trim().split('=')).find(([a]) => a === k)?.[1];
function admin(req, res, next) {
  const v = unsign(decodeURIComponent(cookie(req, 'israr_admin') || ''));
  if (v && Date.now() - +v < 7 * 864e5) return next();
  res.status(401).json({ error: 'unauthorized' });
}
app.post('/api/admin/login', limit(5, 15 * 60_000), (req, res) => {
  const p = str(req.body?.password, 200);
  if (!ADMIN_PASSWORD) return res.status(503).json({ error: 'admin_password_not_set' });
  const a = Buffer.from(p), b = Buffer.from(ADMIN_PASSWORD);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'wrong_password' });
  const secure = BASE_URL.startsWith('https') ? '; Secure' : '';
  res.set('Set-Cookie', `israr_admin=${encodeURIComponent(sign(String(Date.now())))}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${secure}`);
  res.json({ ok: true });
});
app.post('/api/admin/logout', (req, res) => { res.set('Set-Cookie', 'israr_admin=; Path=/; Max-Age=0'); res.json({ ok: true }); });
app.get('/api/admin/orders', admin, (req, res) => res.json(db.listOrders()));
app.get('/api/admin/stats', admin, (req, res) => res.json(db.stats()));
app.patch('/api/admin/orders/:no', admin, (req, res) => {
  const st = str(req.body?.status, 30);
  const allowed = ['awaiting_transfer', 'received', 'preparing', 'shipped', 'delivered', 'cancelled', 'refunded'];
  if (!allowed.includes(st)) return res.status(400).json({ error: 'bad_status' });
  const o = db.getOrder(req.params.no);
  if (!o) return res.status(404).json({ error: 'not_found' });
  db.setStatus(o.no, st, { tracking: str(req.body?.tracking, 80) || o.tracking || '' });
  res.json(db.getOrder(o.no));
});
app.get('/api/admin/messages', admin, (req, res) => res.json(db.listMessages()));
app.get('/api/admin/subscribers', admin, (req, res) => res.json(db.listSubscribers()));
app.get('/api/admin/orders.csv', admin, (req, res) => {
  const rows = db.listOrders();
  const q = v => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const csv = ['no,date,status,name,phone,email,city,district,street,items,total,pay']
    .concat(rows.map(o => [o.no, o.created_at, o.status, o.customer.name, '+966' + o.customer.phone, o.customer.email, o.customer.city, o.customer.dist, o.customer.street,
      o.items.map(i => `${i.name} x${i.q}`).join(' | '), o.total, o.pay].map(q).join(','))).join('\n');
  res.type('text/csv').set('Content-Disposition', 'attachment; filename="israr-orders.csv"').send('\ufeff' + csv);
});
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

/* ---------- static site ---------- */
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '7d', setHeaders: (r, p) => { if (p.endsWith('.html')) r.set('Cache-Control', 'no-cache'); } }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => console.log(`ISRĀR store on ${BASE_URL}${moyasar.enabled ? '  (Moyasar payments ON)' : DEMO ? '  (DEMO payments)' : '  (cash on delivery only until MOYASAR_SECRET_KEY is set)'}`));
