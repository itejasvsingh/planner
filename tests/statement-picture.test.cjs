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

/** A one-page PDF with these lines of text (made up). */
function typedPdf(lines) {
  const draw = lines.map((cells, i) => cells.map(([x, t]) => `BT /F1 11 Tf ${x} ${780 - i * 30} Td (${t}) Tj ET`).join('\n')).join('\n');
  const parts = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', '<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${draw.length}>>stream\n${draw}\nendstream`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'];
  let out = '%PDF-1.4\n';
  const at = parts.map((p, i) => { const o = out.length; out += `${i + 1} 0 obj${p}endobj\n`; return o; });
  const xref = out.length;
  out += `xref\n0 6\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

test('a PDF whose text is only a summary is looked at as a picture too, before it’s said to have no list', async () => {
  const file = typedPdf([
    [[400, 'As on 30-11-26']], [[40, 'BALANCE']], [[40, 'SUMMARY'], [200, 'Rs.1234.5'], [400, 'TRANSACTION']],
    [[40, 'Never share your debit/credit card number, CVV or PIN with anyone']], [[200, 'Deposit'], [260, 'Lien'], [320, 'Hold'], [460, 'Available Balance']],
    [[40, 'TRANSACTION OVERVIEW*']], [[40, 'SAVING ACCOUNT'], [200, 'INR'], [260, '1'], [320, '0'], [460, '1,234.50']], [[40, 'Total INR: Rs. 1,234.50']],
    [[40, '*Every deposit is insured up to a sum of Rs. 5 lakh for the amount held']], [[40, 'Some Person, November 2026']],
    [[40, 'Mode of Holding'], [200, 'Lien Amount'], [300, 'MOD** Balance'], [420, 'Available Balance']],
    [[40, 'XXXXXXX0001'], [150, 'Regular'], [200, 'INR'], [260, '1,234.50'], [330, '0'], [400, '0.00'], [460, '1,234.50']],
    [[40, 'Available Balance'], [460, '1,234.50']], [[40, 'Multi-Option Deposit Balance'], [460, '0.00']],
  ]);
  const waiting = await readStatement(file);
  assert.deepEqual([waiting.status, waiting.reason], ['unreadable', 'scan'], 'its pictures haven’t been looked at yet');
  const r = await readStatement(file, undefined, { ocrUntil: Date.now() + 60_000 });
  assert.deepEqual([r.status, r.reason], ['unreadable', 'summary'], r.message);
  assert.doesNotMatch(r.outline, /[0-8]|person/i);
});
