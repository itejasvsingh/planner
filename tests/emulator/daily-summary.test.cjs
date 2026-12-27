// Daily summaries go out at the time each person chose, once: `npm run test:emulator`. No real WhatsApp messages.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
process.env.FIREBASE_PROJECT_ID = process.env.GCLOUD_PROJECT = 'demo-align';
process.env.WHATSAPP_API_TOKEN = 't'; process.env.WHATSAPP_PHONE_ID = 'p';
const sent = [];
let fail = false;
const real = global.fetch;
global.fetch = async (url, o) => {
  if (!String(url).startsWith('https://graph.facebook.com/')) return real(url, o);
  if (fail) return new Response('no', { status: 500 });
  sent.push(JSON.parse(o.body).to);
  return new Response('{}', { status: 200 });
};
const jiti = require('jiti')(__filename);
const { runDueSummaries, getKolkataDateInfo } = jiti(path.join(__dirname, '../../lib/dailySummary.ts'));
const { db } = jiti(path.join(__dirname, '../../lib/firebase.ts'));

test('due ones are sent once; later, long past, switched off and email-only ones are not', async (t) => {
  const { hours, minutes } = getKolkataDateInfo();
  const now = hours * 60 + minutes;
  if (now < 200 || now > 1435) return t.skip('too close to midnight for the times used here');
  const at = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const pref = (phone, time, on = true) => db.collection('planner_settings').doc(`preferences_${phone}`).set({ dailySummaryEnabled: on, dailySummaryTime: time });
  const DUE = '919811100001';
  await pref(DUE, at(now - 5));
  await pref('919811100002', at(now + 3)); // later today
  await pref('919811100003', at(now - 180)); // three hours ago: not in the middle of the evening
  await pref('919811100004', at(now - 5), false);
  await pref('910000000077', at(now - 5)); // email account: no WhatsApp behind it
  fail = true;
  await runDueSummaries(Date.now() + 5000);
  assert.deepEqual(sent, []);
  fail = false;
  // Two schedulers at the same moment
  await Promise.all([runDueSummaries(Date.now() + 5000), runDueSummaries(Date.now() + 5000)]);
  await runDueSummaries(Date.now() + 5000);
  assert.deepEqual(sent, [DUE], 'a failed send is tried again, and it arrives exactly once');
});
