// Postgres store (Neon, Supabase, Render Postgres...). Data survives restarts and redeploys.
const { Pool } = require('pg');
// Remove sslmode/channel_binding from the link (Neon adds them): TLS is set below with full certificate checks,
// which avoids the pg warning about sslmode changing meaning in a future version.
const url = (() => { try { const u = new URL(process.env.DATABASE_URL); ['sslmode', 'channel_binding', 'uselibpqcompat'].forEach(k => u.searchParams.delete(k)); return u.toString(); } catch { return process.env.DATABASE_URL; } })();
const wantsNoSsl = /sslmode=disable/.test(process.env.DATABASE_URL);
const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url) || wantsNoSsl;
const pool = new Pool({ connectionString: url, max: 5, idleTimeoutMillis: 30_000, ssl: local ? false : { rejectUnauthorized: true } });
pool.on('error', e => console.error('db pool', e.message));
const NOW = "to_char(now() at time zone 'utc','YYYY-MM-DD HH24:MI:SS')";
const ready = pool.query(`
CREATE TABLE IF NOT EXISTS orders(no TEXT PRIMARY KEY, status TEXT, customer JSONB, items JSONB, ship TEXT, pay TEXT, promo TEXT,
  subtotal DOUBLE PRECISION, discount DOUBLE PRECISION, shipping DOUBLE PRECISION, cod_fee DOUBLE PRECISION, total DOUBLE PRECISION,
  invoice_id TEXT, tracking TEXT, paid_at TEXT, customer_id INTEGER,
  created_at TEXT DEFAULT ${NOW}, updated_at TEXT DEFAULT ${NOW});
CREATE INDEX IF NOT EXISTS orders_invoice ON orders(invoice_id);
CREATE INDEX IF NOT EXISTS orders_customer ON orders(customer_id);
CREATE TABLE IF NOT EXISTS order_log(no TEXT, status TEXT, at TEXT DEFAULT ${NOW});
CREATE TABLE IF NOT EXISTS subscribers(email TEXT PRIMARY KEY, source TEXT DEFAULT 'newsletter', at TEXT DEFAULT ${NOW});
CREATE UNIQUE INDEX IF NOT EXISTS subscribers_lower ON subscribers(lower(email));
CREATE TABLE IF NOT EXISTS messages(id SERIAL PRIMARY KEY, name TEXT, email TEXT, topic TEXT, message TEXT, at TEXT DEFAULT ${NOW});
CREATE TABLE IF NOT EXISTS customers(id SERIAL PRIMARY KEY, email TEXT NOT NULL, name TEXT, phone TEXT, pass TEXT,
  marketing INTEGER DEFAULT 0, token_v INTEGER DEFAULT 1, created_at TEXT DEFAULT ${NOW}, last_login TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS customers_email ON customers(lower(email));
CREATE TABLE IF NOT EXISTS wishlist(customer_id INTEGER, item TEXT, at TEXT DEFAULT ${NOW}, PRIMARY KEY(customer_id, item));
CREATE TABLE IF NOT EXISTS visits(day TEXT, path TEXT, vid TEXT, ref TEXT, device TEXT, at TEXT DEFAULT ${NOW});
CREATE INDEX IF NOT EXISTS visits_day ON visits(day);
`);
ready.catch(e => { console.error('Database setup failed:', e.message); process.exit(1); });
async function q(sql, args = []) { await ready; return (await pool.query(sql, args)).rows; }
const one = async (sql, args) => (await q(sql, args))[0];
const OK = "status NOT IN ('pending_payment','payment_failed','cancelled','refunded')";

module.exports = {
  ready,
  async createOrder(o) {
    await q(`INSERT INTO orders(no,status,customer,items,ship,pay,promo,subtotal,discount,shipping,cod_fee,total,customer_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [o.no, o.status, JSON.stringify(o.customer), JSON.stringify(o.items), o.ship, o.pay, o.promo, o.subtotal, o.discount, o.shipping, o.cod_fee, o.total, o.customer_id ?? null]);
    await q('INSERT INTO order_log(no,status) VALUES($1,$2)', [o.no, o.status]);
  },
  getOrder: no => one('SELECT * FROM orders WHERE no=$1', [no]),
  getOrderByInvoice: id => one('SELECT * FROM orders WHERE invoice_id=$1', [id]),
  setInvoice: (no, id) => q('UPDATE orders SET invoice_id=$1 WHERE no=$2', [id, no]),
  async setStatus(no, status, extra = {}) {
    await q(`UPDATE orders SET status=$1, tracking=COALESCE($2,tracking), paid_at=COALESCE($3,paid_at), updated_at=${NOW} WHERE no=$4`,
      [status, extra.tracking ?? null, extra.paid_at ?? null, no]);
    await q('INSERT INTO order_log(no,status) VALUES($1,$2)', [no, status]);
  },
  listOrders: () => q('SELECT * FROM orders ORDER BY created_at DESC LIMIT 1000'),
  stats: () => one(`SELECT COUNT(*)::int orders, COALESCE(SUM(total),0)::float revenue,
      COUNT(*) FILTER (WHERE status='received')::int new, COUNT(*) FILTER (WHERE status='preparing')::int preparing,
      COUNT(*) FILTER (WHERE status='shipped')::int shipped FROM orders WHERE ${OK}`),
  addSubscriber: (e, source = 'newsletter') => q('INSERT INTO subscribers(email,source) VALUES($1,$2) ON CONFLICT DO NOTHING', [e, source]),
  removeSubscriber: e => q('DELETE FROM subscribers WHERE lower(email)=lower($1)', [e]),
  async createCustomer(c) {
    return (await one('INSERT INTO customers(email,name,phone,pass,marketing) VALUES($1,$2,$3,$4,$5) RETURNING id', [c.email, c.name, c.phone, c.pass, c.marketing])).id;
  },
  customerByEmail: e => one('SELECT * FROM customers WHERE lower(email)=lower($1)', [e]),
  customerById: id => one('SELECT * FROM customers WHERE id=$1', [id]),
  updateCustomer: (id, f) => q(`UPDATE customers SET name=COALESCE($1,name), phone=COALESCE($2,phone), marketing=COALESCE($3,marketing),
      pass=COALESCE($4,pass), token_v=token_v+COALESCE($5,0) WHERE id=$6`, [f.name ?? null, f.phone ?? null, f.marketing ?? null, f.pass ?? null, f.bump ?? 0, id]),
  touchLogin: id => q(`UPDATE customers SET last_login=${NOW} WHERE id=$1`, [id]),
  async deleteCustomer(id) {
    await q('DELETE FROM wishlist WHERE customer_id=$1', [id]);
    await q('UPDATE orders SET customer_id=NULL WHERE customer_id=$1', [id]);
    await q('DELETE FROM customers WHERE id=$1', [id]);
  },
  listCustomers: () => q(`SELECT c.id,c.email,c.name,c.phone,c.marketing,c.created_at,c.last_login,
      (SELECT COUNT(*)::int FROM orders o WHERE o.customer_id=c.id) orders,
      (SELECT COUNT(*)::int FROM wishlist w WHERE w.customer_id=c.id) likes
      FROM customers c ORDER BY c.created_at DESC`),
  ordersOfCustomer: id => q("SELECT * FROM orders WHERE customer_id=$1 AND status NOT IN ('pending_payment','payment_failed') ORDER BY created_at DESC", [id]),
  wishGet: async id => (await q('SELECT item FROM wishlist WHERE customer_id=$1 ORDER BY at', [id])).map(r => r.item),
  async wishSet(id, items) {
    await ready; const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('DELETE FROM wishlist WHERE customer_id=$1', [id]);
      for (const it of items) await c.query('INSERT INTO wishlist(customer_id,item) VALUES($1,$2) ON CONFLICT DO NOTHING', [id, it]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  },
  audience: () => q(`SELECT MIN(email) email, MIN(source) source, MIN(at) at FROM (
      SELECT email, source, at FROM subscribers
      UNION ALL SELECT email, 'account', created_at FROM customers WHERE marketing=1) x
      GROUP BY lower(email) ORDER BY at DESC`),
  addVisit: v => q('INSERT INTO visits(day,path,vid,ref,device) VALUES($1,$2,$3,$4,$5)', [v.day, v.path, v.vid, v.ref, v.device]),
  async analytics(days) {
    const since = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    const [totals, td, daily, pages, refs, devices, orders, ordersDaily, acc, accAll, aud, topLiked] = await Promise.all([
      one('SELECT COUNT(*)::int views, COUNT(DISTINCT vid)::int visitors FROM visits WHERE day>=$1', [since]),
      one('SELECT COUNT(*)::int views, COUNT(DISTINCT vid)::int visitors FROM visits WHERE day=$1', [today]),
      q('SELECT day, COUNT(*)::int views, COUNT(DISTINCT vid)::int visitors FROM visits WHERE day>=$1 GROUP BY day ORDER BY day', [since]),
      q('SELECT path, COUNT(*)::int views FROM visits WHERE day>=$1 GROUP BY path ORDER BY views DESC LIMIT 10', [since]),
      q("SELECT ref, COUNT(DISTINCT vid)::int visitors FROM visits WHERE day>=$1 AND ref<>'' GROUP BY ref ORDER BY visitors DESC LIMIT 10", [since]),
      q('SELECT device, COUNT(DISTINCT vid)::int visitors FROM visits WHERE day>=$1 GROUP BY device ORDER BY visitors DESC', [since]),
      one(`SELECT COUNT(*)::int n, COALESCE(SUM(total),0)::float revenue FROM orders WHERE left(created_at,10)>=$1 AND ${OK}`, [since]),
      q(`SELECT left(created_at,10) AS day, COUNT(*)::int n, COALESCE(SUM(total),0)::float revenue FROM orders WHERE left(created_at,10)>=$1 AND ${OK} GROUP BY 1`, [since]),
      one('SELECT COUNT(*)::int n FROM customers WHERE left(created_at,10)>=$1', [since]),
      one('SELECT COUNT(*)::int n FROM customers'),
      one('SELECT COUNT(*)::int n FROM (SELECT lower(email) FROM subscribers UNION SELECT lower(email) FROM customers WHERE marketing=1) x'),
      q('SELECT item, COUNT(*)::int n FROM wishlist GROUP BY item ORDER BY n DESC LIMIT 5')
    ]);
    return { since, totals, today: td, daily, pages, refs, devices, orders, ordersDaily, accounts: acc.n, accountsAll: accAll.n, audience: aud.n, topLiked };
  },
  pruneVisits: () => q("DELETE FROM visits WHERE day < to_char(now() - interval '400 days','YYYY-MM-DD')"),
  async exportAll() {
    const out = {};
    for (const t of ['orders', 'order_log', 'customers', 'wishlist', 'subscribers', 'messages']) out[t] = await q(`SELECT * FROM ${t}`);
    for (const c of out.customers) delete c.pass; // never export password hashes
    return out;
  },
  listSubscribers: () => q('SELECT * FROM subscribers ORDER BY at DESC'),
  addMessage: m => q('INSERT INTO messages(name,email,topic,message) VALUES($1,$2,$3,$4)', [m.name, m.email, m.topic, m.message]),
  listMessages: () => q('SELECT * FROM messages ORDER BY at DESC LIMIT 500')
};
