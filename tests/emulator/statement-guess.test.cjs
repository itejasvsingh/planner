// Opening a locked statement with a password worked out from the person's saved details: `npm run test:emulator`.
// Google is simulated; the PDF is made up (tests/fixtures/statement-name-dob.pdf, locked with "RAHU1405").
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.FIREBASE_PROJECT_ID = 'demo-align';
process.env.GCLOUD_PROJECT = 'demo-align';
process.env.GOOGLE_OAUTH_CLIENT_ID = '123456789012-testclient.apps.googleusercontent.com';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'client-secret';
process.env.GMAIL_TOKEN_KEY = Buffer.alloc(32, 7).toString('base64');

const b64 = (b) => Buffer.from(b).toString('base64url');
const pdf = fs.readFileSync(path.join(__dirname, '../fixtures/statement-name-dob.pdf'));
const openPdf = fs.readFileSync(path.join(__dirname, '../fixtures/statement-open.pdf'));
const mailbox = [{
  id: 's1', from: 'estatement@hdfcbank.net', internalDate: String(Date.now() - 2 * 86400000),
  payload: { mimeType: 'multipart/mixed', headers: [{ name: 'Subject', value: 'Your HDFC Bank account statement' }, { name: 'From', value: 'HDFC Bank <estatement@hdfcbank.net>' }], parts: [
    { mimeType: 'text/plain', body: { data: b64('Dear Customer, please find attached the statement for your account XXXXXX7788. The file is password protected.') } },
    { mimeType: 'application/pdf', filename: 'Statement_Sep2026.pdf', body: { attachmentId: 'att1', size: pdf.length } },
  ] },
}];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u === 'https://oauth2.googleapis.com/token') {
    const form = new URLSearchParams(opts.body);
    if (form.get('grant_type') === 'authorization_code') return json({ access_token: 'a', refresh_token: 'r', scope: 'openid email https://www.googleapis.com/auth/gmail.readonly', id_token: ['x', b64('{"email":"me@gmail.com"}'), 'y'].join('.') });
    return json({ access_token: 'a2' });
  }
  if (u.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages?')) {
    const q = new URL(u).searchParams.get('q');
    const senders = ((q.match(/from:\(([^)]*)\)/) || [])[1] || '').split(' OR ');
    // like Gmail, a domain also matches its subdomains (from:bank.in finds …@xyz.bank.in)
    return json({ messages: mailbox.filter((x) => senders.some((s) => x.from.endsWith(`@${s}`) || x.from.endsWith(`.${s}`))).map((x) => ({ id: x.id })) });
  }
  if (/\/attachments\/att[12]$/.test(u)) return json({ data: b64(pdf), size: pdf.length });
  if (/\/attachments\/att3$/.test(u)) return json({ data: b64(openPdf), size: openPdf.length });
  const meta = u.match(/\/messages\/(\w+)\?format=metadata/);
  if (meta) { const m = mailbox.find((x) => x.id === meta[1]); return json({ id: m.id, internalDate: m.internalDate, payload: { headers: m.payload.headers } }); }
  const mm = u.match(/\/messages\/(\w+)\?format=full$/);
  if (mm) return json(mailbox.find((x) => x.id === mm[1]));
  return realFetch(url, opts);
};

const jiti = require('jiti')(__filename);
const gmail = jiti(path.join(__dirname, '../../lib/gmail.ts'));
const { seal, open } = jiti(path.join(__dirname, '../../lib/secretBox.ts'));
const { db } = jiti(path.join(__dirname, '../../lib/firebase.ts'));

const PHONE = '919800000402';
const link = () => db.collection('gmail_links').doc(PHONE);
const sync = async () => { await link().update({ syncingSince: null }); return gmail.syncGmail(PHONE, Date.now() + 25000); };
const items = async () => (await db.collection('planner_items').where('ownerId', '==', PHONE).get()).docs.map((d) => d.data());

const save = (h) => link().set({ statementHints: Object.fromEntries(Object.entries(h).map(([k, v]) => [k, seal(v)])), statementTried: {} }, { merge: true });
const state = async () => (await link().get()).data();

test('without saved details nothing is guessed', async () => {
  await gmail.finishConnect('c1', new URL(await gmail.startConnect(PHONE, 'web')).searchParams.get('state'));
  await gmail.saveBankChoices(PHONE, ['hdfc'], []);
  await sync();
  const d = await state();
  assert.equal(d.statementStatus.hdfc.state, 'needs_password');
  assert.equal(d.statementGeneratorLast, undefined);
});

test('details that don’t fit leave it locked, and it isn’t tried again and again', async () => {
  await save({ fullName: 'Someone Else', dob: '01/01/1980' });
  await sync();
  const d = await state();
  assert.equal(d.statementGeneratorLast.result, 'missed');
  assert.equal(d.statementPasswords?.hdfc, undefined);
  await sync();
  assert.equal((await state()).statementGeneratorLast.at, d.statementGeneratorLast.at, 'no second round with the same details');
});

test('the right details open it, import it, and keep the password for next time', async () => {
  await save({ fullName: 'Rahul Sharma', dob: '14/05/1998' });
  await sync();
  const d = await state();
  assert.equal(d.statementStatus.hdfc.state, 'ok');
  assert.equal(d.statementGeneratorLast.result, 'unlocked');
  assert.equal(d.statementPasswords.hdfc.verified, true);
  assert.equal(open(d.statementPasswords.hdfc.sealed), 'RAHU1405');
  assert.ok(!/RAHU1405|Rahul|1998/.test(JSON.stringify(d)), 'nothing readable is stored');
  assert.ok((await items()).length > 0);
});

test('statements that stayed locked are tried again when the guesses improve', async () => {
  await link().set({ statementMsgIds: [], statementBillIds6: [], statementTried: { s1: { bank: 'hdfc', v: 0 } }, statementGuessVersion: 0 }, { merge: true });
  await link().update({ 'statementPasswords.hdfc': require('firebase-admin/firestore').FieldValue.delete() });
  await sync();
  assert.equal((await state()).statementStatus.hdfc.state, 'ok');
});

const { statementGroups } = jiti(path.join(__dirname, '../../lib/statementAuto.ts'));
const hdfc = async () => { const g = statementGroups(await state()); return [...g.accounts, ...g.cards].find((x) => x.bankId === 'hdfc'); };

test('Settings and Wallet say how it went: opened by Align, tried without luck, or being tried', async () => {
  const at = Date.now();
  await link().update({ statementIndex: [{ id: 's1', bankId: 'hdfc', bankName: 'HDFC Bank', kind: 'account', date: at, locked: true }] });
  assert.deepEqual([(await hdfc()).guess, (await hdfc()).hasPassword], ['opened', true]);

  const { FieldValue } = require('firebase-admin/firestore');
  await link().update({ 'statementPasswords.hdfc': FieldValue.delete(), 'statementStatus.hdfc': FieldValue.delete(), statementMsgIds: [], statementBillIds6: [] });
  await save({ fullName: 'Someone Else', dob: '01/01/1980' });
  await gmail.retryLockedStatements(PHONE);
  assert.equal((await hdfc()).guess, 'trying');
  await sync();
  const g = await hdfc();
  assert.deepEqual([g.guess, g.hasPassword, g.needs], ['missed', false, 'customer_id']);
});

test('details saved but not tried yet: no claim that Align tried them', () => {
  const at = Date.now();
  const g = statementGroups({ statementHints: { dob: 'x' }, statementIndex: [{ id: 'a', bankId: 'axis', bankName: 'Axis Bank', kind: 'card', date: at, locked: true }] }).cards[0];
  assert.deepEqual([g.guess, g.hasPassword], [null, false]);
});

test('a password found for a statement that turns out to be the other kind is kept for that kind too', async () => {
  // The email reads like a credit card statement; the PDF inside is the bank account's
  mailbox[0].payload.headers[0].value = 'Your HDFC Bank credit card statement';
  await save({ fullName: 'Rahul Sharma', dob: '14/05/1998' });
  await gmail.retryLockedStatements(PHONE);
  await sync();
  const d = await state();
  assert.ok(d.statementPasswords.hdfc__card && d.statementPasswords.hdfc, 'saved under both');
  assert.equal((await hdfc()).hasPassword, true, 'nothing to ask for');
});

const statementsOf = async () => (await db.collection('money_accounts').doc(PHONE).collection('statements').get()).docs.map((d) => d.data());

test('a statement that couldn’t be read is opened again once the reader improves, and one that hit an error isn’t dropped', async () => {
  await db.collection('money_accounts').doc(PHONE).collection('statements').doc('s1').set({ id: 's1', bankId: 'hdfc', bankName: 'HDFC Bank', kind: 'account', last4: null, state: 'unreadable', at: Date.now() });
  await link().update({ statementMsgIds: ['s1'], statementBillIds6: ['s1'], statementReaderVersion: 0 });
  const real = global.fetch;
  // Gmail fails while the file is being fetched: kept for the next check
  global.fetch = async (u, o) => (/attachments/.test(String(u)) ? json({ error: { message: 'backend error' } }, 500) : real(u, o));
  await sync();
  global.fetch = real;
  assert.ok(!(await state()).statementMsgIds.includes('s1'), 'still to be read');
  await sync();
  const [rec] = await statementsOf();
  assert.deepEqual([rec.state, rec.rows > 0], ['ok', true]);
  assert.ok((await state()).statementMsgIds.includes('s1'));
});

test('a leaflet attached before the statement is passed over', async () => {
  await db.collection('money_accounts').doc(PHONE).collection('statements').doc('s1').delete();
  await link().update({ statementMsgIds: [], statementBillIds6: [] });
  // Not a statement: opens, has no transactions
  const leaflet = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj trailer<</Root 1 0 R>>');
  mailbox[0].payload.parts.splice(1, 0, { mimeType: 'application/pdf', filename: 'Terms.pdf', body: { data: b64(leaflet), size: leaflet.length } });
  await sync();
  assert.equal((await statementsOf()).find((r) => r.id === 's1')?.state, 'ok');
});

test('details saved while Gmail is already being checked are used as soon as that check ends', async () => {
  const { readInBackground } = jiti(path.join(__dirname, '../../lib/statementReader.ts'));
  mailbox[0].payload.parts.splice(1, 1);
  await link().update({ statementMsgIds: [], statementBillIds6: [], syncingSince: Date.now() });
  setTimeout(() => link().update({ syncingSince: null }), 1500);
  await readInBackground(PHONE, Date.now());
  assert.ok((await state()).statementMsgIds.includes('s1'), 'read in the same request');
});

test('a long statement is saved in one go, only once, and leaves out what alerts already recorded', async () => {
  const { importStatementRows } = jiti(path.join(__dirname, '../../lib/statementAuto.ts'));
  const P = '919800000403';
  const day = (i) => `2026-${String(10 + Math.floor(i / 150)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`;
  const rows = Array.from({ length: 400 }, (_, i) => ({ date: day(i), description: `UPI/SHOP ${i}/x`, amount: 100 + i, type: 'expense', ref: null, balance: null }));
  const item = (x) => db.collection('planner_items').add({ ownerId: P, type: 'expense', title: 'x', source: 'sms', ref: null, ...x });
  await item({ amount: 103, date: '2026-10-05' }); // the SMS for row 3, a day later
  await item({ type: 'deleted', deletedType: 'expense', amount: 104, date: day(4) }); // deleted in the app: stays deleted
  await item({ amount: 20, split: { total: 105 }, date: day(5) }); // split with friends
  const typed = await item({ amount: 106, date: day(6), source: 'manual' }); // typed by hand: the row is counted under it
  const opts = { bankId: 'icici', bankName: 'ICICI Bank', at: Date.now(), creditCard: false, last4: '0733' };
  const t = Date.now();
  assert.equal((await importStatementRows(P, rows, opts)).added, 396);
  assert.equal((await typed.get()).data().bankMatch.title, 'Shop');
  assert.ok(Date.now() - t < 8000, `took ${Date.now() - t} ms`);
  assert.equal((await importStatementRows(P, rows, opts)).added, 0, 'read again: nothing new');
});

test('asking for statements reads them even with a long history of alerts still to go', async () => {
  const { readInBackground } = jiti(path.join(__dirname, '../../lib/statementReader.ts'));
  await link().update({ statementMsgIds: [], statementBillIds6: [], syncingSince: null, backfillUntil: Date.now() - 86400000, backfillFrom: Date.now() - 90 * 86400000 });
  const before = await state();
  // 25 seconds left of the minute, as after a slow search
  await readInBackground(PHONE, Date.now() - 30000);
  const d = await state();
  assert.ok(d.statementMsgIds.includes('s1'));
  assert.deepEqual([d.backfillUntil, d.syncedThrough], [before.backfillUntil, before.syncedThrough], 'the alerts keep their place');
});

test('amounts an earlier version took from the balance column are taken out, and only those', async () => {
  const { importStatementRows } = jiti(path.join(__dirname, '../../lib/statementAuto.ts'));
  const P = '919800000404';
  const items = db.collection('planner_items');
  const base = (x) => ({ ownerId: P, type: 'expense', title: 'Anil Mehta', category: 'Other', tags: ['Other'], splits: [], source: 'statement', ref: null, accountLast4: '2743', autoDetected: true, date: '2026-11-01', dueDate: '2026-11-01', time: null, ...x });
  const put = async (id, x) => items.doc(id).set(base(x));
  await put('w1', { amount: 8115.4 }); // the balance after the ₹97 payment
  await put('w2', { amount: 8112.4, note: 'keep' }); // the same mistake, but a note was added: theirs now
  await put('ok1', { amount: 2.05, type: 'income', title: 'Interest' }); // read right before, with other details in its id
  await put('other', { amount: 8115.4, accountLast4: '9999' }); // another account
  await put('sms', { amount: 8115.4, source: 'sms' }); // a real payment told by SMS
  await put('round', { amount: 3, title: 'Round Ups' });
  const row = (date, description, amount, type, balance) => ({ date, description, amount, type, balance, ref: null });
  const rows = [
    row('2026-11-01', 'Interest Cr. for 31-Oct-2026', 2.05, 'income', 8212.4),
    row('2026-11-01', 'UPI-Debit-633511110001-ANIL MEHTA', 97, 'expense', 8115.4),
    row('2026-11-01', 'Round ups', 3, 'expense', 8112.4),
  ];
  const opts = { bankId: 'slice', bankName: 'slice', at: Date.now(), creditCard: false, last4: '2743' };
  assert.equal((await importStatementRows(P, rows, opts)).added, 1, 'only the ₹97 is new');
  const left = Object.fromEntries((await items.where('ownerId', '==', P).get()).docs.map((d) => [d.id, d.data()]));
  assert.deepEqual(['w1', 'w2', 'ok1', 'other', 'sms', 'round'].map((k) => !!left[k]), [false, true, true, true, true, true]);
  assert.equal(left.round.type, 'transfer', 'round ups go to your own savings');
  assert.equal((await db.collection('money_accounts').doc(P).collection('removed').doc('w1').get()).data().amount, 8115.4, 'a copy is kept');
  assert.equal((await importStatementRows(P, rows, opts)).added, 0);
});

test('two banks that print no account number never take each other’s entries', async () => {
  const { importStatementRows } = jiti(path.join(__dirname, '../../lib/statementAuto.ts'));
  const P = '919800000405';
  const row = (description, amount, balance) => ({ date: '2026-11-05', description, amount, type: 'expense', balance, ref: null });
  const from = (bankId, rows) => importStatementRows(P, rows, { bankId, bankName: bankId, at: Date.now(), creditCard: false, last4: null });
  assert.equal((await from('uco', [row('UPI/DR/633700000001/HILL SHOP', 500, 1500)])).added, 1);
  // Another bank, the same day: the same amount to someone else, and a balance equal to the first one's amount
  assert.equal((await from('rbl', [row('UPI/DR/633700000002/LAMP HOUSE', 500, 500)])).added, 1);
  const all = (await db.collection('planner_items').where('ownerId', '==', P).get()).docs.map((d) => d.data().title).sort();
  assert.deepEqual(all, ['Hill Shop', 'Lamp House']);
  assert.equal((await from('uco', [row('UPI/DR/633700000001/HILL SHOP again', 500, 1500)])).added, 0, 'its own is recognised');
});

test('"Search again" tries a statement that couldn’t be read once more; an ordinary check doesn’t', async () => {
  const { readInBackground } = jiti(path.join(__dirname, '../../lib/statementReader.ts'));
  const rec = db.collection('money_accounts').doc(PHONE).collection('statements').doc('s1');
  await rec.set({ id: 's1', bankId: 'hdfc', bankName: 'HDFC Bank', kind: 'account', last4: null, state: 'unreadable', reason: 'layout', outline: 'date balance', at: Date.now() });
  await link().update({ statementMsgIds: ['s1'], statementBillIds6: ['s1'], statementTried: {}, syncingSince: null });
  await readInBackground(PHONE, Date.now());
  assert.equal((await rec.get()).data().state, 'unreadable');
  await readInBackground(PHONE, Date.now(), true);
  const d = (await rec.get()).data();
  assert.deepEqual([d.state, d.outline], ['ok', null]);
});
