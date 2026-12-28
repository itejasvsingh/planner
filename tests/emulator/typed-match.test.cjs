// A payment you typed and the bank's messages about it, against the local emulators: `npm run test:emulator`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

process.env.FIREBASE_PROJECT_ID = 'demo-align';
process.env.GCLOUD_PROJECT = 'demo-align';
const jiti = require('jiti')(__filename);
const { db } = jiti(path.join(__dirname, '../../lib/firebase.ts'));
const { recordTransaction, recordStatement, transactionDocId } = jiti(path.join(__dirname, '../../lib/recordTransaction.ts'));
const { separatePatches } = jiti(path.join(__dirname, '../../lib/typedMatch.ts'));

const ME = '919876500933';
const col = db.collection('planner_items');
const ist = (ms) => new Date(ms + 5.5 * 3600e3).toISOString();
const NOW = Date.now(), TODAY = ist(NOW).slice(0, 10), TIME = ist(NOW).slice(11, 16);
const all = async () => (await col.where('ownerId', '==', ME).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
const listed = async () => (await all()).filter((x) => x.type !== 'deleted').sort((a, b) => a.title.localeCompare(b.title));
const type = (title, amount, x = {}) => col.add({ ownerId: ME, type: 'expense', title, amount, category: 'Food & Dining', tags: ['Food & Dining'], date: TODAY, createdAt: new Date(NOW), ...x });
const tx = (merchant, amount, x = {}) => ({ type: 'expense', amount, merchant, category: 'Other', ref: null, date: TODAY, time: TIME, ...x });
const sms = (t, x = {}) => recordTransaction(ME, t, { source: 'sms', dedupText: `sms ${t.merchant} ${t.amount} ${t.ref}`, date: TODAY, time: TIME, account: '1234', bank: { id: 'hdfc', name: 'HDFC Bank' }, ...x });
const rules = { merchants: {}, transfers: {} };
const row = (merchant, amount, ref) => ({ tx: tx(merchant, amount, { ref, time: null }), date: TODAY, docId: transactionDocId(ME, { ref }, `row ${merchant} ${amount}`), text: merchant });
test.beforeEach(async () => { for (const x of await all()) await col.doc(x.id).delete(); });

test('typed first: the SMS, the SMS again, its Gmail copy and its statement row all count as the one you typed', async () => {
  const mine = await type('Chai', 20, { note: 'with Ravi', time: null });
  const t = tx('RAMESH KUMAR', 20, { ref: '634800000011' });
  assert.equal(await sms(t), 'matched');
  assert.equal(await sms(t), 'duplicate');
  assert.equal(await recordTransaction(ME, { ...t, ref: null }, { source: 'gmail', dedupText: 'gmail:1', date: TODAY, time: TIME, account: '1234' }), 'duplicate');
  assert.equal(await recordStatement(ME, [row('RAMESH KUMAR', 20, '634800000011')], { rules, card: null, account: '1234' }), 0);
  const [x, ...rest] = await listed();
  assert.equal(rest.length, 0);
  assert.deepEqual([x.id, x.title, x.category, x.note, x.accountLast4, x.bankName, x.time, x.bankMatch.title, x.source], [mine.id, 'Chai', 'Food & Dining', 'with Ravi', '1234', 'HDFC Bank', TIME, 'RAMESH KUMAR', undefined]);
});

test('a statement read later matches what you typed; other rows are added', async () => {
  await type('Uber', 212, { category: 'Transport' });
  const rows = [row('UBER INDIA', 212, '634800000021'), row('BLUE RIVER', 999, '634800000022')];
  assert.equal(await recordStatement(ME, rows, { rules, card: null, account: '1234' }), 1);
  assert.equal(await recordStatement(ME, rows, { rules, card: null, account: '1234' }), 0, 'read again');
  assert.deepEqual((await listed()).map((x) => [x.title, x.amount, x.accountLast4]), [['BLUE RIVER', 999, '1234'], ['Uber', 212, '1234']]);
});

test('lookalikes stay two', async () => {
  await type('Petrol', 500, { category: 'Transport' });
  assert.equal(await sms(tx('ATM withdrawal', 500)), 'added');
  assert.equal(await sms(tx('ZOMATO', 500, { category: 'Food & Dining' }), { time: '03:00' }), 'added');
  assert.equal((await listed()).length, 3);
});

test('one typed and two payments are two; two typed and one payment are two', async () => {
  await type('Chai', 20);
  assert.equal(await sms(tx('RAMESH KUMAR', 20, { ref: '634800000031' })), 'matched');
  assert.equal(await sms(tx('RAMESH KUMAR', 20, { ref: '634800000032' })), 'added');
  assert.equal((await listed()).length, 2);
  await type('Samosa', 35);
  await type('Samosa', 35);
  assert.equal(await sms(tx('RAMESH KUMAR', 35, { ref: '634800000033' })), 'matched');
  assert.equal((await listed()).filter((x) => x.amount === 35).length, 2);
});

test('two messages at the same moment take one typed entry only once', async () => {
  await type('Chai', 20);
  const out = await Promise.all(['634800000041', '634800000042'].map((ref) => sms(tx('RAMESH KUMAR', 20, { ref }))));
  assert.deepEqual(out.sort(), ['added', 'matched']);
});

test('deleting a matched entry keeps it gone; saying "not the same" brings the bank’s back for good', async () => {
  const mine = await type('Chai', 20);
  const t = tx('RAMESH KUMAR', 20, { ref: '634800000051' });
  await sms(t);
  await mine.delete();
  assert.equal(await sms(t), 'duplicate');
  assert.equal((await listed()).length, 0);

  const again = await type('Lunch', 180);
  await sms(tx('RAMESH KUMAR', 180, { ref: '634800000052' }));
  const joined = { id: again.id, ...(await again.get()).data() };
  const back = separatePatches(joined);
  await again.update(back.typed);
  await col.doc(joined.bankMatch.id).update(back.bank);
  assert.deepEqual((await listed()).map((x) => [x.title, x.type, x.accountLast4]), [['Lunch', 'expense', null], ['RAMESH KUMAR', 'expense', '1234']]);
  assert.equal(await sms(tx('RAMESH KUMAR', 180, { ref: '634800000052' })), 'duplicate');
  assert.equal((await listed()).length, 2);
});

test('a bill you paid for friends matches by the whole amount', async () => {
  await type('Dinner', 300, { split: { total: 900, paidBy: 'you', yourShare: 300, method: 'equal', people: [] } });
  assert.equal(await sms(tx('SRI CAFE', 900)), 'matched');
  assert.deepEqual((await listed()).map((x) => [x.title, x.amount]), [['Dinner', 300]]);
});

test('typed, then both sides of a move between your own accounts: one transfer', async () => {
  await type('Savings', 5000, { category: 'Other' });
  const ref = '634800000061';
  assert.equal(await sms(tx('MY NAME', 5000, { ref })), 'matched');
  await sms(tx('MY NAME', 5000, { ref, type: 'income' }), { account: '6610', bank: { id: 'sbi', name: 'SBI' } });
  assert.deepEqual((await listed()).map((x) => [x.title, x.type, x.category]), [['Savings', 'transfer', 'Self Transfer']]);
});
