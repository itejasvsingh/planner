const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const jiti = require('jiti')(__filename);
const { buildStatementPasswordCandidates: build, parseDob, isPan } = jiti(path.join(__dirname, '../lib/statementPasswordCandidates.ts'));

const hints = { fullName: 'Rahul Kumar Sharma', dob: '14/05/1998', pan: 'ABCDE1234F', last4s: ['4321'], mobile: '919876512345' };
const guess = (bankId, kind, h = hints) => build({ bankId, kind, hints: h });

test('each bank’s likely password is tried first', () => {
  assert.equal(guess('hdfc', 'card')[0], 'RAHU4321');
  assert.equal(guess('icici', 'card')[0], 'rahu1405');
  assert.equal(guess('axis', 'account')[0], 'RAHU1405');
  assert.equal(guess('sbicard', 'card')[0], '140519984321');
  assert.deepEqual(guess('sbi', 'account').slice(0, 2), ['1405@2345', '12345140598']);
  assert.equal(guess('idfc', 'account')[0], '14051998');
});

test('any bank gets every usual combination, with no made-up words and no repeats', () => {
  const all = guess('unknown', 'card');
  for (const want of ['RAHU1405', 'rahu1405', 'RAHU4321', '14051998', '140519984321', 'ABCDE1234F', 'abcde1234f', 'RAHU14051998', 'RAHU140598', 'RAHU1998', 'Rahu1405']) assert.ok(all.includes(want), want);
  assert.equal(new Set(all).size, all.length);
  assert.ok(all.length <= 60);
  assert.ok(!all.some((x) => /bank|statement|123$|pass/i.test(x)));
});

test('short first names, titles and dots in the name', () => {
  const om = guess('axis', 'account', { fullName: 'Mr. Om Prakash', dob: '1990-01-02' });
  assert.ok(om.includes('OMPR0201') && om.includes('OM0201') && om.includes('OM P0201'));
  assert.ok(guess('axis', 'account', { fullName: 'A.K. Sharma', dob: '02/01/1990' }).includes('AKSH0201'));
});

test('with only some details, only what they allow is tried', () => {
  assert.deepEqual(guess('axis', 'account', { pan: 'abcde1234f' }), ['ABCDE1234F', 'abcde1234f']);
  assert.deepEqual(guess('axis', 'account', {}), []);
  assert.deepEqual(guess('axis', 'account', { pan: 'not a pan', dob: 'someday' }), []);
});

test('dates of birth in the ways people type them', () => {
  const want = { dd: '05', mm: '04', yyyy: '1998' };
  for (const s of ['05/04/1998', '5-4-1998', '05.04.98', '1998-04-05', '05041998', '05 04 1998']) assert.deepEqual(parseDob(s), want, s);
  for (const s of ['31/02/1998', '04/25/1998', '05/04/2999', 'april', '', '0504']) assert.equal(parseDob(s), null, s);
  assert.equal(isPan('ABCDE1234F'), true);
  assert.equal(isPan('ABCD1234F'), false);
});
