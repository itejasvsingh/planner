// What bank SMS become once saved, against the local emulators: `npm run test:emulator`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createHash } = require('node:crypto');

process.env.FIREBASE_PROJECT_ID = 'demo-align';
process.env.GCLOUD_PROJECT = 'demo-align';
delete process.env.GEMINI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;

const jiti = require('jiti')(__filename);
const { db } = jiti(path.join(__dirname, '../../lib/firebase.ts'));
const { recordCardPayment } = jiti(path.join(__dirname, '../../lib/moneyAccounts.ts'));
const { recordTransaction, transactionDocId, plausibleDate } = jiti(path.join(__dirname, '../../lib/recordTransaction.ts'));
const { POST } = jiti(path.join(__dirname, '../../app/api/ingest/sms/route.ts'));

const ME = '919876500911';
const TOKEN = 'bank-messages-test-token-01';
const send = async (text, more = {}) => (await POST(new Request('http://localhost/api/ingest/sms', { method: 'POST', body: JSON.stringify({ token: TOKEN, text, ...more }) }))).json();
const items = async () => (await db.collection('planner_items').where('ownerId', '==', ME).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
const clear = async () => { for (const x of await items()) await db.collection('planner_items').doc(x.id).delete(); };

test.before(() => db.collection('planner_settings').doc(`ingest_${createHash('sha256').update(TOKEN).digest('hex')}`).set({ phone: ME }));

// ICICI's "UPI:634…" wasn't read as a reference before, so these were saved under their text
const ICICI = 'ICICI Bank Acct XX733 debited for Rs 240.00 on 12-Dec-26; SUNRISE MESS credited. UPI:634805532451. Call 18002662 for dispute.';

test('an SMS saved before its reference could be read is not added again when old SMS are re-sent', async () => {
  const id = transactionDocId(ME, { ref: null }, ICICI);
  await db.collection('planner_items').doc(id).set({ ownerId: ME, type: 'expense', amount: 240, title: 'Sunrise Mess', date: '2026-12-12', source: 'sms', ref: null });
  assert.equal((await send(ICICI, { date: '2026-12-12T10:00:00Z' })).status, 'duplicate');
  assert.equal((await items()).length, 1);
  // …nor brought back after it was deleted in the app
  await db.collection('planner_items').doc(id).set({ ownerId: ME, type: 'deleted', deletedType: 'expense', amount: 240, date: '2026-12-12', source: 'sms' });
  assert.equal((await send(ICICI, { date: '2026-12-12T10:00:00Z' })).status, 'duplicate');
  assert.deepEqual((await items()).map((x) => x.type), ['deleted']);
  await clear();
});

test('paying your card’s bill is not income, and lowers the card once however often it’s confirmed', async () => {
  const cred = 'Payment of Rs.8,450 has been successfully credited towards your ICICI Bank Credit Card. Your payment was settled in 3 seconds - CRED';
  const bank = 'Payment of Rs 8,450.00 has been received on your ICICI Bank Credit Card XX9006 through Bharat Bill Payment System on 06-DEC-26.';
  assert.equal((await send(cred, { date: '2026-12-05T10:00:00Z' })).status, 'card_payment');
  assert.equal((await send(bank, { date: '2026-12-06T10:00:00Z' })).status, 'card_payment');
  const paid = () => db.collection('money_accounts').doc(ME).collection('card_payments').get();
  assert.deepEqual((await paid()).docs.map((d) => [d.data().issuer, d.data().amount]), [['icici', 8450]]);
  await recordCardPayment(ME, 'icici', 8450, Date.parse('2027-01-06T10:00:00Z'));
  assert.equal((await paid()).size, 2, 'the same amount next month is another payment');
  assert.equal((await items()).length, 0);
});

test('both sides of a transfer between your own accounts become one transfer', async () => {
  await send('Sent Rs.5000.00 From HDFC Bank A/C *4417 To MY NAME On 14/12/26 Ref 634811220001', { date: '2026-12-14T10:00:00Z' });
  assert.equal((await items())[0].type, 'expense');
  await send('Dear Customer, Your a/c no. XXXXXXXX6610 is credited by Rs.5000.00 on 14-12-26 by a/c linked to mobile XXXXXXXXXX-MY NAME (IMPS Ref no 634811220001). -SBI', { date: '2026-12-14T10:00:00Z' });
  const all = await items();
  assert.deepEqual(all.map((x) => [x.type, x.category, x.amount, x.accountLast4]), [['transfer', 'Self Transfer', 5000, '4417']]);
  await clear();
});

test('a spend in another currency is never booked from the rupee limit: it’s listed as unread', async () => {
  const r = await send('Spent USD 100 Axis Bank Card no. XX8181 14-12-26 23:32:40 IST CLOUD HOST / Avl Limit: INR 57888.3 Not you? SMS BLOCK 8181 to 919951860002');
  assert.equal(r.status, 'unread');
  assert.equal((await items()).length, 0);
});

test('the bank comes from the SMS sender when the text doesn’t name it, and the day from when it came', async () => {
  await send('INR 5,000.00 debited from A/c XX1111 for EMI due on 05-01-27.', { sender: 'VM-HDFCBK-S', date: '2026-12-20T10:00:00Z' });
  const [x] = await items();
  assert.deepEqual([x.bankName, x.accountLast4, x.date], ['HDFC Bank', '1111', '2026-12-20']);
  await clear();
  assert.equal(plausibleDate('2062-12-20', '2026-12-20'), '2026-12-20');
  assert.equal(plausibleDate('2026-12-18', '2026-12-20'), '2026-12-18');
});

test('one payment with a bank reference in one place and an app’s own id in another is one; two bank references are two', async () => {
  const tx = (ref) => ({ type: 'expense', amount: 711, merchant: 'Quick Basket', category: 'Other', ref, date: null, time: null });
  assert.equal(await recordTransaction(ME, tx('634845678901'), { source: 'sms', dedupText: 'a', date: '2026-12-12' }), 'added');
  assert.equal(await recordTransaction(ME, tx('Ab3Xy7MnP5QrS9t246'), { source: 'gmail', dedupText: 'b', date: '2026-12-12' }), 'duplicate');
  assert.equal(await recordTransaction(ME, tx('634845678999'), { source: 'gmail', dedupText: 'c', date: '2026-12-12' }), 'added');
  await clear();
});

test('a balance kept before Align knew the bank or the digits is folded in, not counted twice', async () => {
  const { saveBalance, accountBalances } = jiti(path.join(__dirname, '../../lib/moneyAccounts.ts'));
  const P = '919876500912';
  const root = db.collection('money_accounts').doc(P);
  const at = Date.now() - 86400000;
  // As older versions filed SBI ("State Bank of India" was read as Bank of India), and with no digits at all
  for (const [id, bankId, last4] of [['boi_6610', 'boi', '6610'], ['bank_account', 'bank', null]]) {
    await root.collection('accounts').doc(id).set({ id, bankId, bankName: 'x', last4, balance: 900, at });
    await root.collection('accounts').doc(id).collection('history').doc('2026-12-01').set({ date: '2026-12-01', balance: 900, at });
  }
  await root.collection('account_edits').doc('boi_6610').set({ excluded: true, ifsc: 'SBIN0000001' });
  await saveBalance(P, { bankId: 'sbi', bankName: 'State Bank of India', last4: '6610', balance: 1000, at: Date.now() });
  let all = await accountBalances(P);
  assert.deepEqual(all.map((a) => [a.id, a.balance, a.excluded, a.ifsc]), [['sbi_6610', 1000, true, 'SBIN0000001']]);
  // A message that leaves out the digits, or the bank, is that account when only one fits
  await saveBalance(P, { bankId: 'sbi', bankName: 'State Bank of India', last4: null, balance: 1100, at: Date.now() + 1000 });
  await saveBalance(P, { bankId: 'bank', bankName: 'Bank account', last4: '6610', balance: 1200, at: Date.now() + 2000 });
  // The same small bank by its SMS name and by its email address; and a real second account stays separate
  await saveBalance(P, { bankId: 'in_southindianbank', bankName: 'Southindian Bank', last4: '7477', balance: 50, at });
  await saveBalance(P, { bankId: 'in_southindian', bankName: 'South Indian Bank', last4: '7477', balance: 60, at: at + 1000 });
  await saveBalance(P, { bankId: 'sbi', bankName: 'State Bank of India', last4: '9999', balance: 5, at });
  all = await accountBalances(P);
  assert.deepEqual(all.map((a) => [a.id, a.balance]).sort(), [['in_southindianbank_7477', 60], ['sbi_6610', 1200], ['sbi_9999', 5]]);
});
