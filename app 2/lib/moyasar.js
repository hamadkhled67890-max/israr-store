// Moyasar invoices API (hosted payment page: mada, Visa/Mastercard, Apple Pay, STC Pay)
// Auth: HTTP Basic with the SECRET key as username and empty password.
const KEY = process.env.MOYASAR_SECRET_KEY || '';
const API = 'https://api.moyasar.com/v1';
const auth = () => 'Basic ' + Buffer.from(KEY + ':').toString('base64');
async function call(method, path, body) {
  const r = await fetch(API + path, { method, headers: { Authorization: auth(), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`moyasar ${r.status} ${j.message || ''}`);
  return j;
}
module.exports = {
  enabled: !!KEY,
  createInvoice: d => call('POST', '/invoices', { currency: 'SAR', ...d }),
  getInvoice: id => call('GET', '/invoices/' + encodeURIComponent(id))
};
