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
