// Adding a WhatsApp number to a signed-in account, end to end against the local emulators: `npm run test:emulator`.
// The real server code (lib/phoneAuth.ts) runs with the Admin SDK pointed at the emulators; only the WhatsApp
// API call is replaced, to capture the code. The app side uses the Firebase JS SDK under the real rules.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

process.env.FIREBASE_PROJECT_ID = 'demo-align';
process.env.GCLOUD_PROJECT = 'demo-align';
process.env.WHATSAPP_API_TOKEN = 'test-token';
process.env.WHATSAPP_PHONE_ID = 'test-phone-id';
delete process.env.WHATSAPP_AUTH_TEMPLATE;

const sent = [];
const realFetch = global.fetch;
global.fetch = async (url, opts) => {
  if (String(url).includes('fields=display_phone_number')) {
    return new Response(JSON.stringify({ display_phone_number: '+1 555-010-0199', id: 'test-phone-id' }), { status: 200 });
  }
  if (String(url).startsWith('https://graph.facebook.com/')) {
    sent.push(JSON.parse(opts.body));
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.test' }] }), { status: 200 });
  }
  return realFetch(url, opts);
};
const lastCode = () => sent[sent.length - 1].text.body.match(/\d{6}/)[0];

const jiti = require('jiti')(__filename);
const { startPhoneLink, verifyPhoneLink, isLoginRequest, replyWithLoginCode } = jiti(path.join(__dirname, '../../lib/phoneAuth.ts'));
const { botNumber } = jiti(path.join(__dirname, '../../lib/whatsappSend.ts'));
const { db, adminAuth } = jiti(path.join(__dirname, '../../lib/firebase.ts'));

const { initializeApp, deleteApp } = require('firebase/app');
const { getAuth, connectAuthEmulator, signInWithCustomToken, signOut } = require('firebase/auth');
const { getFirestore, connectFirestoreEmulator, doc, getDoc, setDoc, collection, query, where, getDocs, terminate } = require('firebase/firestore');

const [fsHost, fsPort] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
const app = initializeApp({ projectId: 'demo-align', apiKey: 'demo-key' }, 'client');
const auth = getAuth(app);
connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`, { disableWarnings: true });
const cdb = getFirestore(app);
connectFirestoreEmulator(cdb, fsHost, Number(fsPort));

const ME = '919876500001';
const OTHER = '919876500002';

before(async () => {
  await db.collection('planner_items').doc('mine').set({ ownerId: ME.slice(2), type: 'expense', amount: 40 });
  await db.collection('planner_items').doc('theirs').set({ ownerId: OTHER, type: 'expense', amount: 999 });
});

/** An email account (stand-in number), signed in on the client. */
let n = 0;
async function emailUser() {
  const standIn = `91000000090${n++}`;
  const cred = await signInWithCustomToken(auth, await adminAuth().createCustomToken(`em_test${n}`, { phone: standIn, phones: [standIn], loginEmail: `t${n}@example.com` }));
  return { standIn, cred, token: await cred.user.getIdToken() };
}

// Closes the client even when a test fails, so a failure can't stall the run
after(async () => { await terminate(cdb); await deleteApp(app); });

test('a WhatsApp code never signs anyone in; it only adds the number to an account that is signed in', async () => {
  const { POST: askCode } = jiti(path.join(__dirname, '../../app/api/auth/code/route.ts'));
  const { POST: verify } = jiti(path.join(__dirname, '../../app/api/auth/verify/route.ts'));
  const req = (body, token) => new Request('http://x', { method: 'POST', body: JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} });
  const before = sent.length;
  assert.equal((await askCode(req({ phone: ME }))).status, 401, 'signed out: no code is sent');
  assert.equal(sent.length, before);

  const me = await emailUser();
  await db.collection('planner_items').doc('from-email').set({ ownerId: me.standIn, type: 'task', title: 'kept' });
  await assert.rejects(getDoc(doc(cdb, 'planner_items/mine')), 'no access before the number is added');
  assert.equal((await askCode(req({ phone: ME.slice(2) }, me.token))).status, 200);
  assert.equal(sent[sent.length - 1].to, ME);
  assert.ok(!JSON.stringify((await db.collection('auth_codes').doc(ME).get()).data()).includes(lastCode()), 'only a hash of the code is stored');

  const out = await verify(req({ phone: ME, code: lastCode() }));
  assert.equal(out.status, 401, 'the right code, signed out: refused');
  assert.equal(JSON.stringify(await out.json()).includes('token'), false);

  const linked = await (await verify(req({ phone: ME, code: lastCode() }, me.token))).json();
  assert.deepEqual([linked.status, linked.phone], ['linked', ME]);
  const again = await signInWithCustomToken(auth, linked.token);
  assert.equal(again.user.uid, me.cred.user.uid, 'the same account, never another');
  assert.equal((await getDoc(doc(cdb, 'planner_items/mine'))).data().amount, 40, 'what was saved under the number is back');
  assert.equal((await getDoc(doc(cdb, 'planner_items/from-email'))).data().ownerId, ME, 'and what the email account had moved with it');
  await assert.rejects(getDoc(doc(cdb, 'planner_items/theirs')));
  await signOut(auth);
});

test('resend waits 30 seconds; five wrong tries lock the code; old codes expire', async () => {
  const { token } = await emailUser();
  await startPhoneLink(OTHER, '10.0.0.2');
  const again = await startPhoneLink(OTHER, '10.0.0.2');
  assert.match(again.status === 'error' ? again.message : '', /30 seconds/);

  for (let i = 0; i < 5; i++) await verifyPhoneLink(OTHER, '000000' === lastCode() ? '111111' : '000000', token);
  const locked = await verifyPhoneLink(OTHER, lastCode(), token);
  assert.match(locked.status === 'error' ? locked.message : '', /Too many wrong tries/);

  await db.collection('auth_codes').doc(OTHER).set({ sentAt: 0 }, { merge: true });
  await startPhoneLink(OTHER, '10.0.0.2');
  await db.collection('auth_codes').doc(OTHER).set({ expiresAt: Date.now() - 1 }, { merge: true });
  const expired = await verifyPhoneLink(OTHER, lastCode(), token);
  assert.match(expired.status === 'error' ? expired.message : '', /expired/);
});

test('bad input and bad tokens are refused', async () => {
  assert.equal((await startPhoneLink('12345', '10.0.0.4')).status, 'error');
  assert.equal((await verifyPhoneLink(ME, '12', 'x')).status, 'error');
  await db.collection('auth_codes').doc(ME).delete();
  await startPhoneLink(ME, '10.0.0.4');
  const forged = await verifyPhoneLink(ME, lastCode(), 'not-a-real-id-token');
  assert.equal(forged.status, 'error');
});

test('"Login" sent to the bot gets a code back that links the number, without the 30-second wait', async () => {
  for (const t of ['Login', 'login', ' log in ', 'LOGIN!', 'code', 'OTP', 'sign in']) assert.ok(isLoginRequest(t), t);
  for (const t of ['login to netflix 499', 'spent 250 on lunch', 'what is my code', '']) assert.ok(!isLoginRequest(t), t);

  const who = '919876500003';
  await startPhoneLink(who, '10.0.0.5'); // app asked first; the bot reply must not be blocked by the resend wait
  const before = sent.length;
  await replyWithLoginCode(who);
  assert.equal(sent.length, before + 1);
  assert.equal(sent[sent.length - 1].to, who);
  const { token } = await emailUser();
  assert.equal((await verifyPhoneLink(who.slice(2), lastCode(), token)).status, 'linked');
});

test("the login screen can find Align's WhatsApp number", async () => {
  assert.equal(await botNumber(), '15550100199');
});
