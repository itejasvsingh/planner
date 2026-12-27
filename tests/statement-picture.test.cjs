// Statements that are only a picture (made up, tests/fixtures/statement-picture*.pdf), read with the text recognition on
// this machine: no network, no AI service.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jiti = require('jiti')(__filename);
const { readStatement } = jiti(path.join(__dirname, '../lib/statementFile.ts'));
const { outline } = jiti(path.join(__dirname, '../lib/statementLedger.ts'));
const pdf = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name));
const brief = (r) => [r.date, r.type, r.amount];

test('a picture of a statement: rupee signs misread as digits are settled by the running balance', async () => {
  const r = await readStatement(pdf('statement-picture.pdf'), undefined, { ocrUntil: Date.now() + 60_000 });
  assert.equal(r.status, 'ok', r.message);
  assert.equal(r.scanned, true);
  const real = [['2026-11-01', 'income', 2.05], ['2026-11-01', 'expense', 97], ['2026-11-01', 'expense', 3], ['2026-11-02', 'income', 2.02], ['2026-11-02', 'expense', 1408.7], ['2026-11-03', 'expense', 4], ['2026-11-04', 'income', 650]].map(String);
  const got = r.rows.map((x) => String(brief(x)));
  assert.ok(got.length >= 6, `${got.length} of 7`);
  for (const g of got) assert.ok(real.includes(g), `made up: ${g}`);
});

test('another bank’s, in full', async () => {
  const r = await readStatement(pdf('statement-picture-bob.pdf'), undefined, { ocrUntil: Date.now() + 60_000 });
  assert.deepEqual([r.status, r.rows?.length, r.missed], ['ok', 24, 0]);
});

test('without time for it, a picture waits instead of being half read', async () => {
  const none = await readStatement(pdf('statement-picture.pdf'));
  assert.deepEqual([none.status, none.reason], ['unreadable', 'scan']);
  const late = await readStatement(pdf('statement-picture.pdf'), undefined, { ocrUntil: Date.now() - 1 });
  assert.deepEqual([late.status, late.reason], ['unreadable', 'time']);
});

test('what the log says about an unread statement shows its form, never what’s on it', () => {
  const o = outline(['Mr Rahul Sharma', 'Date Narration Withdrawal Balance', '02/12/2026 UPI/633511110001/ANIL MEHTA/anil@ybl 1,44,000.50 9,8,115.40 Cr', 'PAN ABCDE1234F 14/05/1998', '03 Dec 2026 SECRETSHOP 12.00']);
  assert.match(o, /date narration withdrawal balance/);
  assert.match(o, /99\/99\/9999 upi/);
  assert.doesNotMatch(o, /rahul|sharma|anil|mehta|secret|abcde|[0-8]/i);
});
