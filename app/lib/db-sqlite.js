const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const dir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(dir, { recursive: true });
const db = new Database(path.join(dir, 'israr.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS orders(no TEXT PRIMARY KEY, status TEXT, customer TEXT, items TEXT, ship TEXT, pay TEXT, promo TEXT,
  subtotal REAL, discount REAL, shipping REAL, cod_fee REAL, total REAL, invoice_id TEXT, tracking TEXT, paid_at TEXT,
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS orders_invoice ON orders(invoice_id);
CREATE TABLE IF NOT EXISTS order_log(no TEXT, status TEXT, at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS subscribers(email TEXT PRIMARY KEY, at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, name TEXT, email TEXT, topic TEXT, message TEXT, at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS customers(id INTEGER PRIMARY KEY, email TEXT UNIQUE COLLATE NOCASE, name TEXT, phone TEXT, pass TEXT,
  marketing INTEGER DEFAULT 0, token_v INTEGER DEFAULT 1, created_at TEXT DEFAULT (datetime('now')), last_login TEXT);
CREATE TABLE IF NOT EXISTS wishlist(customer_id INTEGER, item TEXT, at TEXT DEFAULT (datetime('now')), PRIMARY KEY(customer_id, item));
CREATE TABLE IF NOT EXISTS visits(day TEXT, path TEXT, vid TEXT, ref TEXT, device TEXT, at TEXT DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS visits_day ON visits(day);
`);
// migrations for databases created by older versions
const cols = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
if (!cols.includes('customer_id')) db.exec('ALTER TABLE orders ADD COLUMN customer_id INTEGER');
const scols = db.prepare('PRAGMA table_info(subscribers)').all().map(c => c.name);
if (!scols.includes('source')) db.exec("ALTER TABLE subscribers ADD COLUMN source TEXT DEFAULT 'newsletter'");
const row = r => r && { ...r, customer: JSON.parse(r.customer), items: JSON.parse(r.items) };
module.exports = {
  ready: Promise.resolve(),
  createOrder(o) {
    db.prepare(`INSERT INTO orders(no,status,customer,items,ship,pay,promo,subtotal,discount,shipping,cod_fee,total,customer_id)
      VALUES(@no,@status,@customer,@items,@ship,@pay,@promo,@subtotal,@discount,@shipping,@cod_fee,@total,@customer_id)`)
      .run({ customer_id: null, ...o, customer: JSON.stringify(o.customer), items: JSON.stringify(o.items) });
    db.prepare('INSERT INTO order_log(no,status) VALUES(?,?)').run(o.no, o.status);
  },
  getOrder: no => row(db.prepare('SELECT * FROM orders WHERE no=?').get(no)),
  getOrderByInvoice: id => row(db.prepare('SELECT * FROM orders WHERE invoice_id=?').get(id)),
  setInvoice: (no, id) => db.prepare('UPDATE orders SET invoice_id=? WHERE no=?').run(id, no),
  setStatus(no, status, extra = {}) {
    db.prepare(`UPDATE orders SET status=?, tracking=COALESCE(?,tracking), paid_at=COALESCE(?,paid_at), updated_at=datetime('now') WHERE no=?`)
      .run(status, extra.tracking ?? null, extra.paid_at ?? null, no);
    db.prepare('INSERT INTO order_log(no,status) VALUES(?,?)').run(no, status);
  },
  listOrders: () => db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 1000').all().map(row),
  stats: () => db.prepare(`SELECT COUNT(*) orders, COALESCE(SUM(total),0) revenue,
      SUM(status='received') new, SUM(status='preparing') preparing, SUM(status='shipped') shipped
      FROM orders WHERE status NOT IN ('pending_payment','payment_failed','cancelled','refunded')`).get(),
  addSubscriber: (e, source = 'newsletter') => db.prepare('INSERT OR IGNORE INTO subscribers(email,source) VALUES(?,?)').run(e, source),
  removeSubscriber: e => db.prepare('DELETE FROM subscribers WHERE email=? COLLATE NOCASE').run(e),
  /* customers */
  createCustomer: c => db.prepare('INSERT INTO customers(email,name,phone,pass,marketing) VALUES(@email,@name,@phone,@pass,@marketing)').run(c).lastInsertRowid,
  customerByEmail: e => db.prepare('SELECT * FROM customers WHERE email=? COLLATE NOCASE').get(e),
  customerById: id => db.prepare('SELECT * FROM customers WHERE id=?').get(id),
  updateCustomer: (id, f) => db.prepare('UPDATE customers SET name=COALESCE(@name,name), phone=COALESCE(@phone,phone), marketing=COALESCE(@marketing,marketing), pass=COALESCE(@pass,pass), token_v=token_v+COALESCE(@bump,0) WHERE id=@id')
    .run({ name: null, phone: null, marketing: null, pass: null, bump: 0, ...f, id }),
  touchLogin: id => db.prepare("UPDATE customers SET last_login=datetime('now') WHERE id=?").run(id),
  deleteCustomer(id) {
    db.prepare('DELETE FROM wishlist WHERE customer_id=?').run(id);
    db.prepare('UPDATE orders SET customer_id=NULL WHERE customer_id=?').run(id);
    db.prepare('DELETE FROM customers WHERE id=?').run(id);
  },
  listCustomers: () => db.prepare(`SELECT c.id,c.email,c.name,c.phone,c.marketing,c.created_at,c.last_login,
      (SELECT COUNT(*) FROM orders o WHERE o.customer_id=c.id) orders,
      (SELECT COUNT(*) FROM wishlist w WHERE w.customer_id=c.id) likes
      FROM customers c ORDER BY c.created_at DESC`).all(),
  ordersOfCustomer: id => db.prepare("SELECT * FROM orders WHERE customer_id=? AND status NOT IN ('pending_payment','payment_failed') ORDER BY created_at DESC").all(id).map(row),
  wishGet: id => db.prepare('SELECT item FROM wishlist WHERE customer_id=? ORDER BY at').all(id).map(r => r.item),
  wishSet(id, items) {
    const tx = db.transaction(list => {
      db.prepare('DELETE FROM wishlist WHERE customer_id=?').run(id);
      const ins = db.prepare('INSERT OR IGNORE INTO wishlist(customer_id,item) VALUES(?,?)');
      for (const it of list) ins.run(id, it);
    });
    tx(items);
  },
  /* marketing audience: everyone who opted in */
  audience: () => db.prepare(`SELECT email, MIN(source) source, MIN(at) at FROM (
      SELECT email, source, at FROM subscribers
      UNION ALL SELECT email, 'account' source, created_at at FROM customers WHERE marketing=1)
      GROUP BY lower(email) ORDER BY at DESC`).all(),
  /* analytics */
  addVisit: v => db.prepare('INSERT INTO visits(day,path,vid,ref,device) VALUES(@day,@path,@vid,@ref,@device)').run(v),
  analytics(days) {
    const since = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);
    const q = (sql, ...a) => db.prepare(sql).all(since, ...a);
    const one = (sql, ...a) => db.prepare(sql).get(since, ...a);
    return {
      since,
      totals: one('SELECT COUNT(*) views, COUNT(DISTINCT vid) visitors FROM visits WHERE day>=?'),
      today: db.prepare('SELECT COUNT(*) views, COUNT(DISTINCT vid) visitors FROM visits WHERE day=?').get(new Date().toISOString().slice(0, 10)),
      daily: q('SELECT day, COUNT(*) views, COUNT(DISTINCT vid) visitors FROM visits WHERE day>=? GROUP BY day ORDER BY day'),
      pages: q('SELECT path, COUNT(*) views FROM visits WHERE day>=? GROUP BY path ORDER BY views DESC LIMIT 10'),
      refs: q("SELECT ref, COUNT(DISTINCT vid) visitors FROM visits WHERE day>=? AND ref<>'' GROUP BY ref ORDER BY visitors DESC LIMIT 10"),
      devices: q('SELECT device, COUNT(DISTINCT vid) visitors FROM visits WHERE day>=? GROUP BY device ORDER BY visitors DESC'),
      orders: one("SELECT COUNT(*) n, COALESCE(SUM(total),0) revenue FROM orders WHERE date(created_at)>=? AND status NOT IN ('pending_payment','payment_failed','cancelled','refunded')"),
      ordersDaily: q("SELECT date(created_at) day, COUNT(*) n, COALESCE(SUM(total),0) revenue FROM orders WHERE date(created_at)>=? AND status NOT IN ('pending_payment','payment_failed','cancelled','refunded') GROUP BY day"),
      accounts: one('SELECT COUNT(*) n FROM customers WHERE date(created_at)>=?').n,
      accountsAll: db.prepare('SELECT COUNT(*) n FROM customers').get().n,
      audience: db.prepare(`SELECT COUNT(*) n FROM (SELECT lower(email) e FROM subscribers UNION SELECT lower(email) FROM customers WHERE marketing=1)`).get().n,
      topLiked: db.prepare('SELECT item, COUNT(*) n FROM wishlist GROUP BY item ORDER BY n DESC LIMIT 5').all()
    };
  },
  pruneVisits: () => db.prepare("DELETE FROM visits WHERE day < date('now','-400 days')").run(),
  exportAll() {
    const out = {};
    for (const t of ['orders', 'order_log', 'customers', 'wishlist', 'subscribers', 'messages']) out[t] = db.prepare(`SELECT * FROM ${t}`).all();
    out.orders = out.orders.map(row);
    for (const c of out.customers) delete c.pass; // never export password hashes
    return out;
  },
  listSubscribers: () => db.prepare('SELECT * FROM subscribers ORDER BY at DESC').all(),
  addMessage: m => db.prepare('INSERT INTO messages(name,email,topic,message) VALUES(@name,@email,@topic,@message)').run(m),
  listMessages: () => db.prepare('SELECT * FROM messages ORDER BY at DESC LIMIT 500').all()
};
