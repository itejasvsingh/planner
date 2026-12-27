// The WhatsApp bot, message in to reply out: `npm run test:emulator`. WhatsApp and the AI are simulated; nothing is sent.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
process.env.FIREBASE_PROJECT_ID = process.env.GCLOUD_PROJECT = 'demo-align';
Object.assign(process.env, { WHATSAPP_API_TOKEN: 't', WHATSAPP_PHONE_ID: 'p', NVIDIA_API_KEY: 'n' });
for (const k of ['WHATSAPP_APP_SECRET', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY']) delete process.env[k];

const replies = [];
const prompts = [];
let ai = null; // the AI's JSON answer; null = every AI is down
const real = global.fetch;
global.fetch = async (url, o) => {
  const u = String(url);
  if (u.startsWith('https://graph.facebook.com/')) {
    const m = JSON.parse(o.body);
    replies.push(m.text?.body || m.interactive?.body?.text);
    return new Response('{}', { status: 200 });
  }
  if (u.includes('nvidia')) {
    prompts.push(o.body);
    return ai ? new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(ai) } }] }), { status: 200 }) : new Response('down', { status: 500 });
  }
  return real(url, o);
};
const stub = path.join(__dirname, '../helpers/next-server-stub.cjs');
const jiti = require('jiti')(__filename, { alias: { 'next/server': stub } });
const { POST } = jiti(path.join(__dirname, '../../app/api/webhook/route.ts'));
const { settle } = require(stub);
const { db } = jiti(path.join(__dirname, '../../lib/firebase.ts'));

const ME = '919822200001';
const items = () => db.collection('planner_items');
const mine = async (type) => (await items().where('ownerId', '==', ME).where('type', '==', type).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
let n = 0;
async function message(m) {
  replies.length = 0;
  prompts.length = 0;
  const entry = { from: ME, id: `m${++n}`, timestamp: String(Math.floor(Date.now() / 1000)), ...m };
  await POST(new Request('http://x', { method: 'POST', body: JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { messages: [entry] } }] }] }) }));
  await settle();
  return replies.join('\n');
}
const say = (body) => message({ type: 'text', text: { body } });
const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

beforeEach(async () => {
  ai = null;
  for (const d of (await items().get()).docs) await d.ref.delete();
  await db.collection('user_sessions').doc(ME).delete();
});

test('nothing read from Gmail reaches an AI: no transactions at all, and no card bill tasks', async () => {
  await items().add({ ownerId: ME, type: 'expense', title: 'SECRETSHOP', amount: 4321, date: today, source: 'gmail' });
  await items().add({ ownerId: ME, type: 'task', kind: 'card_bill', title: 'Pay SECRETBANK card', done: false, dueDate: today });
  await items().add({ ownerId: ME, type: 'task', title: 'Water the plants', done: false, dueDate: today });
  ai = { intent: 'CONVERSATION', items: [], reply: 'Sure!' };
  assert.equal(await say('can you help me plan the week'), 'Sure!');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Water the plants/);
  assert.doesNotMatch(prompts[0], /SECRETSHOP|4321|SECRETBANK/);

  // A money question is answered without any AI, and its answer isn't passed on with the next message
  assert.match(await say('how much did I spend today?'), /₹4,321\*/);
  assert.equal(prompts.length, 0);
  await say('thanks a lot, that is useful');
  assert.doesNotMatch(prompts[0], /4,?321|SECRETSHOP/);
});

test('a money question the AI spots is still added up here, over every transaction', async () => {
  const batch = db.batch();
  for (let i = 0; i < 120; i++) batch.set(items().doc(), { ownerId: ME, type: 'expense', title: 'Tea', category: 'Food & Dining', amount: 10, date: today });
  await batch.commit();
  ai = { intent: 'SPENDING', items: [], spending: { kind: 'expense', from: today, to: today, search: 'tea' }, reply: 'You spent ₹1' };
  assert.match(await say('mera chai ka kharcha batao'), /₹1,200\* on tea .*\(120 transactions\)/);
});

test('income is saved as income', async () => {
  ai = { intent: 'INTAKE', items: [{ type: 'income', title: 'Dad', amount: 500 }] };
  assert.match(await say('received 500 from dad'), /₹500 received: Dad/);
  assert.deepEqual((await mine('income')).map((x) => [x.title, x.amount]), [['Dad', 500]]);
});

test('with every AI down, expenses, income and reminders are still saved', async () => {
  await say('spent 200 on lunch');
  await say('received 500 from dad');
  await say('remind me to call Ravi at 5pm');
  assert.deepEqual((await mine('expense')).map((x) => [x.title, x.amount]), [['Lunch', 200]]);
  assert.deepEqual((await mine('income')).map((x) => [x.title, x.amount]), [['Dad', 500]]);
  assert.deepEqual((await mine('task')).map((x) => [x.title, x.dueTime]), [['Call Ravi', '17:00']]);
});

test('delete by name removes that task, never adds one, and asks when several match', async () => {
  for (const title of ['Dentist appointment', 'Call mom', 'Call the bank']) await items().add({ ownerId: ME, type: 'task', title, done: false, dueDate: today });
  ai = { intent: 'DELETE', items: [], delete: { title: 'dentist', dueDate: null } };
  assert.match(await say('please get rid of the dentist one'), /Removed \*Dentist appointment\*/);
  ai = { intent: 'DELETE', items: [{ type: 'task', title: 'call' }] };
  assert.match(await say('get rid of the call one'), /matches 2 reminders/);
  assert.deepEqual((await mine('task')).map((x) => x.title).sort(), ['Call mom', 'Call the bank']);
  ai = null;
  assert.match(await say('delete the call mom reminder'), /Removed \*Call mom\*/, 'without AI too');
});

test('undo and buttons only touch your own items', async () => {
  const theirs = items().doc('someone-elses');
  await theirs.set({ ownerId: '919822200099', type: 'task', title: 'Private', done: false, dueDate: today });
  // A saved session can be written by its owner, so ids in it are not to be trusted
  await db.collection('user_sessions').doc(ME).set({ lastDocId: theirs.id, lastDocIds: [theirs.id], lastItem: { title: 'x' }, updatedAt: new Date().toISOString() });
  assert.match(await say('undo'), /Nothing recent to undo/);
  await say('tomorrow');
  const tapped = await message({ type: 'interactive', interactive: { button_reply: { id: `done|${theirs.id}`, title: 'Done' } } });
  assert.match(tapped, /isn't in your planner/);
  assert.doesNotMatch(tapped, /Private/);
  assert.deepEqual((await theirs.get()).data(), { ownerId: '919822200099', type: 'task', title: 'Private', done: false, dueDate: today });
});
