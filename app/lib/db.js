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
`);
const row = r => r && { ...r, customer: JSON.parse(r.customer), items: JSON.parse(r.items) };
module.exports = {
  createOrder(o) {
    db.prepare(`INSERT INTO orders(no,status,customer,items,ship,pay,promo,subtotal,discount,shipping,cod_fee,total)
      VALUES(@no,@status,@customer,@items,@ship,@pay,@promo,@subtotal,@discount,@shipping,@cod_fee,@total)`)
      .run({ ...o, customer: JSON.stringify(o.customer), items: JSON.stringify(o.items) });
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
  addSubscriber: e => db.prepare('INSERT OR IGNORE INTO subscribers(email) VALUES(?)').run(e),
  listSubscribers: () => db.prepare('SELECT * FROM subscribers ORDER BY at DESC').all(),
  addMessage: m => db.prepare('INSERT INTO messages(name,email,topic,message) VALUES(@name,@email,@topic,@message)').run(m),
  listMessages: () => db.prepare('SELECT * FROM messages ORDER BY at DESC LIMIT 500').all()
};
