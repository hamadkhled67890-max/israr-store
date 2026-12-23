// Single source of truth for prices. The browser never decides the amount.
const CATALOG = [
  { id: 'realm', name: 'Israr Realm', name_ar: 'Israr Realm', price: 109, active: true,
    colors: [{ k: 'cream', code: 'IR-CP001', en: 'Cream', ar: 'كريمي' }] }
];
const SHIPPING = {
  std: { fee: 25, freeOver: 218, en: 'Standard', ar: 'شحن عادي' },
  exp: { fee: 39, freeOver: null, en: 'Express', ar: 'شحن سريع' }
};
const PROMOS = { ISRAR10: 0.10 };          // code -> discount rate
const COD_FEE = 15;
const PAYS = ['mada', 'apple', 'card', 'stcpay', 'barq', 'stcbank', 'cod'];

function quote(b) {
  const raw = Array.isArray(b.items) ? b.items.slice(0, 20) : [];
  const items = [];
  for (const it of raw) {
    const p = CATALOG.find(x => x.id === it.id && x.active);
    const q = Math.max(1, Math.min(10, parseInt(it.q, 10) || 0));
    if (!p) return { error: 'unknown_product' };
    const c = p.colors.find(x => x.k === it.c) || p.colors[0];
    const ex = items.find(x => x.id === p.id && x.c === c.k);
    if (ex) ex.q = Math.min(10, ex.q + q);
    else items.push({ id: p.id, c: c.k, code: c.code, name: p.name, name_ar: p.name_ar, color: c.en, price: p.price, q });
  }
  if (!items.length) return { error: 'empty_cart' };
  const ship = SHIPPING[b.ship] ? b.ship : 'std';
  const pay = PAYS.includes(b.pay) ? b.pay : 'mada';
  const code = String(b.promo || '').trim().toUpperCase();
  const rate = PROMOS[code] || 0;
  const subtotal = items.reduce((a, i) => a + i.price * i.q, 0);
  const discount = Math.round(subtotal * rate * 100) / 100;
  const s = SHIPPING[ship];
  const shipping = s.freeOver != null && subtotal >= s.freeOver ? 0 : s.fee;
  const codFee = pay === 'cod' ? COD_FEE : 0;
  const total = Math.round((subtotal - discount + shipping + codFee) * 100) / 100;
  const vat = Math.round((total - total / 1.15) * 100) / 100;
  return { items, ship, pay, promo: rate ? code : '', subtotal, discount, shipping, codFee, total, vat };
}
module.exports = { CATALOG, SHIPPING, PROMOS, COD_FEE, quote };
