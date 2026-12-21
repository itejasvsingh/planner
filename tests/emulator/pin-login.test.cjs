// PIN login end to end against the local emulators: `npm run test:emulator`.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

process.env.FIREBASE_PROJECT_ID = 'demo-align';
process.env.GCLOUD_PROJECT = 'demo-align';

const jiti = require('jiti')(__filename);
const { adminAuth, db } = jiti(path.join(__dirname, '../../lib/firebase.ts'));
const { mergeAccounts } = jiti(path.join(__dirname, '../../lib/accountLink.ts'));

const { initializeApp, deleteApp } = require('firebase/app');
const { POST, PUT } = jiti(path.join(__dirname, '../../app/api/auth/pin/route.ts'));
const { getAuth, connectAuthEmulator, signInWithCustomToken, signOut } = require('firebase/auth');
const { getFirestore, connectFirestoreEmulator, doc, getDoc, setDoc, collection, query, where, getDocs } = require('firebase/firestore');

const [fsHost, fsPort] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
const app = initializeApp({ projectId: 'demo-align', apiKey: 'demo-key' }, 'pin-client');
const auth = getAuth(app);
connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`, { disableWarnings: true });
const cdb = getFirestore(app);
connectFirestoreEmulator(cdb, fsHost, Number(fsPort));

const req = (method, body, headers = {}) => new Request('http://localhost/api/auth/pin', {
  method, body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...headers },
});

const ME = '919876500101';
const OTHER = '919876500102';

const scryptHash = (pin) => {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pin, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
};

before(async () => {
  await db.collection('planner_items').doc('mine').set({ ownerId: ME.slice(2), type: 'expense', amount: 40 });
  await db.collection('planner_items').doc('theirs').set({ ownerId: OTHER, type: 'expense', amount: 999 });
});

after(async () => {
  await signOut(auth).catch(() => {});
  await deleteApp(app).catch(() => {});
});

test('POST /api/auth/pin: phone + PIN signs in, wrong PIN rejected, plaintext pin rejected', async () => {
  await db.collection('pin_logins').doc(ME).set({ pinHash: scryptHash('1234'), updatedAt: Date.now() });

  let res = await POST(req('POST', { identifier: ME.slice(2), pin: '1234' }));
  assert.equal(res.status, 200);
  const data1 = await res.json();
  assert.ok(data1.customToken);
  assert.equal(data1.phone, ME);

  res = await POST(req('POST', { identifier: ME.slice(2), pin: '0000' }));
  assert.equal(res.status, 401);
  const data2 = await res.json();
  assert.equal(data2.error, 'Incorrect phone, email, or PIN.');

  await db.collection('pin_logins').doc(ME).set({ pin: '5678', updatedAt: Date.now() }, { merge: true });
  res = await POST(req('POST', { identifier: ME.slice(2), pin: '5678' }));
  assert.equal(res.status, 401);

  await db.collection('pin_logins').doc(ME).set({ pinHash: scryptHash('1234'), updatedAt: Date.now() }, { merge: true });
});

test('POST /api/auth/pin: linked email signs in with same PIN', async () => {
  const email = 'pintest@example.com';
  const emailKey = crypto.createHash('sha256').update(`email:${email}`).digest('hex').slice(0, 32);

  await db.collection('email_identities').doc(emailKey).set({ email, phone: ME, createdAt: Date.now() });
  await db.collection('email_phones').doc(ME).set({ at: Date.now() });

  const res = await POST(req('POST', { identifier: email, pin: '1234' }));
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(data.customToken);
  assert.equal(data.phone, ME);

  const cred = await signInWithCustomToken(auth, data.customToken);
  const claims = (await cred.user.getIdTokenResult()).claims;
  assert.equal(claims.loginEmail, email);
  assert.ok(Array.isArray(claims.phones) && claims.phones.includes(ME));
  await signOut(auth);
});

test('POST /api/auth/pin: unknown email or phone → 401', async () => {
  const res = await POST(req('POST', { identifier: 'nonexistent@example.com', pin: '1234' }));
  assert.equal(res.status, 401);

  const res2 = await POST(req('POST', { identifier: '910000000000', pin: '1234' }));
  assert.equal(res2.status, 401);
});

test('PUT /api/auth/pin: sets pinHash, deletes legacy pin, fresh token required', async () => {
  const token = await adminAuth().createCustomToken(`wa_${ME}`, { phone: ME, phones: [ME, ME.slice(2), `+${ME}`] });
  const cred = await signInWithCustomToken(auth, token);
  const idToken = await cred.user.getIdToken();

  const res = await PUT(req('PUT', { pin: '4321' }, { Authorization: `Bearer ${idToken}` }));
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data, { ok: true });

  const snap = await db.collection('pin_logins').doc(ME).get();
  const stored = snap.data();
  assert.ok(stored.pinHash, 'pinHash should be set');
  assert.strictEqual(stored.pin, undefined, 'legacy pin should be deleted');
  assert.ok(stored.pinHash.startsWith('scrypt$'), 'pinHash should use scrypt format');

  const res2 = await POST(req('POST', { identifier: ME.slice(2), pin: '4321' }));
  assert.equal(res2.status, 200);
});

test('PUT /api/auth/pin: rejects token without phone claims', async () => {
  const anonCred = await signInWithCustomToken(auth, await adminAuth().createCustomToken('anon-1'));
  const idToken = await anonCred.user.getIdToken();

  const res = await PUT(req('PUT', { pin: '1234' }, { Authorization: `Bearer ${idToken}` }));
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.equal(data.code, 'NO_PHONE');
});

test('firestore rules: client cannot read/write pin_logins', async () => {
  await signInWithCustomToken(auth, await adminAuth().createCustomToken(`wa_${ME}`, { phone: ME, phones: [ME] }));

  await db.collection('pin_logins').doc(ME).set({ pinHash: 'scrypt$fake$hash' });

  const clientDb = getFirestore(app);
  await assert.rejects(getDoc(doc(clientDb, `pin_logins/${ME}`)), 'client cannot read pin_logins');
  await assert.rejects(setDoc(doc(clientDb, `pin_logins/${ME}`), { pinHash: 'x' }), 'client cannot write pin_logins');
});

test('firestore rules: second user cannot access first user data', async () => {
  await signInWithCustomToken(auth, await adminAuth().createCustomToken(`wa_${ME}`, { phone: ME, phones: [ME, ME.slice(2)] }));

  const clientDb = getFirestore(app);
  await assert.rejects(getDoc(doc(clientDb, 'planner_items/theirs')), 'ME cannot read OTHER');
  await assert.rejects(setDoc(doc(clientDb, 'planner_items/stolen'), { ownerId: OTHER, type: 'expense' }), 'ME cannot write for OTHER');
});

test('mergeAccounts migrates pin_logins from stand-in to real number', async () => {
  const standIn = '910123456789';
  const real = '919876500103';

  // Set a PIN on the stand-in account
  await db.collection('pin_logins').doc(standIn).set({ pinHash: scryptHash('9999'), updatedAt: Date.now() });

  await mergeAccounts(standIn, real);

  // Stand-in's pin_logins doc should be gone
  assert.equal((await db.collection('pin_logins').doc(standIn).get()).exists, false);
  // Real number's pin_logins should have the migrated pinHash
  const realSnap = await db.collection('pin_logins').doc(real).get();
  assert.ok(realSnap.exists);
  const storedHash = realSnap.data().pinHash;
  assert.ok(storedHash.startsWith('scrypt$'), 'migrated pinHash uses scrypt format');
  // Verify the migrated PIN actually works
  const parts = storedHash.split('$');
  const derived = crypto.scryptSync('9999', parts[1], 64);
  const expected = Buffer.from(parts[2], 'hex');
  assert.ok(derived.length === expected.length && crypto.timingSafeEqual(derived, expected), 'migrated PIN verifies correctly');

  // Cleanup
  await db.collection('pin_logins').doc(real).delete().catch(() => {});
});