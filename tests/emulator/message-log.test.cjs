// The SMS & Gmail log, against the local emulators: `npm run test:emulator`.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

process.env.FIREBASE_PROJECT_ID = 'demo-align';
process.env.GCLOUD_PROJECT = 'demo-align';
delete process.env.GEMINI_API_KEY;

const jiti = require('jiti')(__filename);
const { createHash } = require('node:crypto');
const { db } = jiti(path.join(__dirname, '../../lib/firebase.ts'));
const { logMessage, listMessages, addSkipped } = jiti(path.join(__dirname, '../../lib/messageLog.ts'));
const { POST } = jiti(path.join(__dirname, '../../app/api/ingest/sms/route.ts'));

const ME = '919876500811';
const OTHER = '919876500812';
const TOKEN = 'message-log-test-token-0001';
const send = async (text) => (await POST(new Request('http://localhost/api/ingest/sms', { method: 'POST', body: JSON.stringify({ token: TOKEN, text }) }))).json();
const mine = async () => (await db.collection('planner_items').where('ownerId', '==', ME).get()).docs;

test('an ad is logged but not counted, a payment is both, and a repeat keeps the first entry', async () => {
  await db.collection('planner_settings').doc(`ingest_${createHash('sha256').update(TOKEN).digest('hex')}`).set({ phone: ME });
  const pay = 'Sent Rs.250.00 From HDFC Bank A/C *1234 To ZOMATO Ref 427512345678';
  assert.equal((await send(pay)).status, 'added');
  assert.equal((await send(pay)).status, 'duplicate');
  assert.equal((await send('Rs 2,000 cashback credited on every purchase with card 4111111111111111! Shop now.')).status, 'ignored');
  const items = await mine();
  assert.equal(items.length, 1, 'only the payment is counted');
  const log = await listMessages(ME);
  assert.deepEqual(log.map((m) => m.outcome).sort(), ['ad', 'added']);
  assert.equal(log.find((m) => m.outcome === 'added').itemId, items[0].id, 'the log points at the transaction');
  assert.equal(log.find((m) => m.outcome === 'added').preview, null, 'the text of a counted message is not kept');
  assert.ok(!log.find((m) => m.outcome === 'ad').preview.includes('4111'), 'long numbers are hidden');
  assert.equal((await listMessages(OTHER)).length, 0);
});

test('"This was a payment" records a skipped message once, only from your own log', async () => {
  const ad = (await listMessages(ME)).find((m) => m.outcome === 'ad');
  assert.equal(await addSkipped(OTHER, ad.id), 'missing');
  assert.equal(await addSkipped(ME, ad.id), 'added');
  assert.equal(await addSkipped(ME, ad.id), 'missing', 'a second tap adds nothing');
  const saved = (await mine()).find((d) => d.id === ad.itemId);
  assert.equal(saved.data().amount, 2000);
});

test('entries go after 30 days', async () => {
  const tx = { type: 'expense', amount: 5, merchant: 'Old', category: 'Other', ref: null, date: null, time: null };
  const at = Date.now() - 29 * 86400000;
  await logMessage(ME, { key: 'old', source: 'gmail', outcome: 'added', at, tx, itemId: 'x' });
  assert.ok((await listMessages(ME)).some((m) => m.merchant === 'Old'));
  assert.ok(!(await listMessages(ME, Date.now() + 2 * 86400000)).some((m) => m.merchant === 'Old'));
});
