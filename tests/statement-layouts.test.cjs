// Statement PDFs in the layouts Indian banks and card issuers use. Every one is made up: words placed on a page the way
// the bank places them (x across, y up), as a PDF reader gives them. Add a layout here when one can't be read.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const jiti = require('jiti')(__filename);
const { readRows, linesFromItems, upright } = jiti(path.join(__dirname, '../lib/statementParse.ts'));

/** Rows of [x, text] pairs, top to bottom, 14 apart (a number instead of a row moves down that much). `r:` = right-aligned at x. */
const page = (rows, no = 1, top = 780) => {
  const out = [];
  let y = top;
  for (const row of rows) {
    if (typeof row === 'number') { y -= row; continue; }
    for (const [x, str, right] of row) { const w = str.length * 4.6; out.push({ str, x: right ? x - w : x, y, w, page: no }); }
    y -= 14;
  }
  return out;
};
const R = true;
const brief = (r) => [r.date, r.type, r.amount];
const D = 'expense', C = 'income';

const LAYOUTS = {
  'ICICI account (DATE MODE PARTICULARS, B/F first)': [page([
    [[40, 'Statement of Transactions in Savings Account Number: XXXXXXXX0733 in INR for the period December 01, 2026 - December 31, 2026']],
    [[40, 'DATE'], [90, 'MODE**'], [150, 'PARTICULARS'], [400, 'DEPOSITS', R], [480, 'WITHDRAWALS', R], [560, 'BALANCE', R]],
    [[40, '01-12-2026'], [150, 'B/F'], [560, '10,000.00', R]],
    [[40, '02-12-2026'], [150, 'UPI/634800000001/lunch/mess@ybl/Axis Bank'], [480, '240.00', R], [560, '9,760.00', R]],
    [[40, '05-12-2026'], [90, 'NEFT'], [150, 'NEFT-CITIN26305-BLUE RIVER SOFTWARE'], [400, '50,000.00', R], [560, '59,760.00', R]],
    [[40, 'Total:'], [400, '50,000.00', R], [480, '240.00', R], [560, '59,760.00', R]],
  ]), [['2026-12-02', D, 240], ['2026-12-05', C, 50000]]],

  'ICICI account (serial number and two dates first)': [page([
    [[40, 'Statement of account for the period 01/12/2026 to 31/12/2026']],
    [[30, 'S No.'], [65, 'Value Date'], [125, 'Transaction Date'], [200, 'Cheque Number'], [270, 'Transaction Remarks'], [440, 'Withdrawal Amount (INR)', R], [510, 'Deposit Amount (INR)', R], [580, 'Balance (INR)', R]],
    [[30, '1'], [65, '02/12/2026'], [125, '02/12/2026'], [200, '-'], [270, 'UPI/HILL SHOP/hill@ybl'], [440, '240.00', R], [510, '0.00', R], [580, '9,760.00', R]],
    [[30, '2'], [65, '05/12/2026'], [125, '05/12/2026'], [200, '-'], [270, 'NEFT-ACME'], [440, '0.00', R], [510, '1,000.00', R], [580, '10,760.00', R]],
  ]), [['2026-12-02', D, 240], ['2026-12-05', C, 1000]]],

  'ICICI card (serial after the date, points, CR for credits)': [page([
    [[40, 'CREDIT CARD STATEMENT'], [300, 'STATEMENT DATE December 18, 2026']],
    [[40, 'Total Amount due'], [200, 'Minimum Amount due'], [360, 'Credit Limit']],
    [[40, '3,449.00'], [200, '200.00'], [360, '1,50,000.00']],
    [[40, 'Date'], [100, 'SerNo.'], [170, 'Transaction Details'], [380, 'Reward', R], [470, 'Intl.# amount', R], [560, 'Amount (in`)', R]],
    [[40, '03/12/2026'], [100, '10456789012'], [170, 'NOODLE BAR DELHI IN'], [380, '12', R], [560, '450.00', R]],
    [[40, '06/12/2026'], [100, '10456789013'], [170, 'CLOUD HOST US'], [380, '60', R], [470, '35.00 USD', R], [560, '2,999.00', R]],
    [[40, '08/12/2026'], [100, '10456789014'], [170, 'BBPS Payment received'], [560, '5,000.00 CR', R]],
  ]), [['2026-12-03', D, 450], ['2026-12-06', D, 2999], ['2026-12-08', C, 5000]]],

  'SBI account (the year on the next line)': [page([
    [[40, 'Account Statement from 1 Dec 2026 to 31 Dec 2026']],
    [[40, 'Txn Date'], [95, 'Value'], [150, 'Description'], [300, 'Ref No./Cheque'], [410, 'Debit', R], [480, 'Credit', R], [560, 'Balance', R]],
    8,
    [[40, '2 Dec'], [95, '2 Dec'], [150, 'TO TRANSFER-'], [410, '86.00', R], [560, '914.00', R]],
    [[40, '2026'], [95, '2026'], [150, 'UPI/DR/634822113344/RAVI TEA']],
    10,
    [[40, '9 Dec'], [95, '9 Dec'], [150, 'BY TRANSFER-'], [480, '500.00', R], [560, '1,414.00', R]],
    [[40, '2026'], [95, '2026'], [150, 'UPI/CR/634822113355/MEERA']],
  ]), [['2026-12-02', D, 86], ['2026-12-09', C, 500]]],

  'SBI Card (single letter D / C)': [page([
    [[40, 'SBI Card Monthly Statement'], [300, 'Statement Date 20 Dec 2026']],
    [[40, 'Total Amount Due'], [200, 'Minimum Amount Due'], [360, 'Credit Limit']],
    [[40, 'Date'], [110, 'Transaction Details'], [560, 'Amount ( ` )', R]],
    [[40, '04 Dec 26'], [110, 'CITY BAKERY BHOPAL MP'], [560, '90.00 D', R]],
    [[40, '07 Dec 26'], [110, 'PAYMENT RECEIVED 000PP1234567'], [560, '1,500.00 C', R]],
  ]), [['2026-12-04', D, 90], ['2026-12-07', C, 1500]]],

  'Axis account': [page([
    [[40, 'Statement of Axis Account No : XXXXXXXXXXX5150 for the period (From : 01-12-2026 To : 31-12-2026)']],
    [[40, 'Tran Date'], [100, 'Chq No'], [160, 'Particulars'], [410, 'Debit', R], [480, 'Credit', R], [550, 'Balance', R], [560, 'Init.']],
    [[160, 'OPENING BALANCE'], [550, '1,000.00', R]],
    [[40, '03-12-2026'], [160, 'UPI/P2M/634877712345/CORNER DAIRY'], [410, '120.00', R], [550, '880.00', R], [570, '1234']],
    [[40, '04-12-2026'], [160, 'IMPS/P2A/634877712399/ASHA'], [480, '20.00', R], [550, '900.00', R], [570, '1234']],
    [[160, 'CLOSING BALANCE'], [550, '900.00', R]],
  ]), [['2026-12-03', D, 120], ['2026-12-04', C, 20]]],

  'Axis card (Dr / Cr, merchant category)': [page([
    [[40, 'Flipkart Axis Bank Credit Card Statement'], [360, 'Statement Generation Date 15/12/2026']],
    [[40, 'Total Payment Due'], [200, 'Minimum Payment Due'], [360, 'Credit Limit']],
    [[40, 'DATE'], [110, 'TRANSACTION DETAILS'], [330, 'MERCHANT CATEGORY'], [560, 'AMOUNT (RS.)', R]],
    [[40, '05/12/2026'], [110, 'TOY WORLD,MUMBAI'], [330, 'MISCELLANEOUS'], [560, '562.00 Dr', R]],
    [[40, '09/12/2026'], [110, 'TOY WORLD REFUND'], [330, 'MISCELLANEOUS'], [560, '62.00 Cr', R]],
  ]), [['2026-12-05', D, 562], ['2026-12-09', C, 62]]],

  'Kotak account (one amount column with (Dr) and (Cr))': [page([
    [[40, 'Account Statement'], [300, 'Period : 01-12-2026 to 31-12-2026']],
    [[40, 'Date'], [110, 'Narration'], [330, 'Chq/Ref No'], [480, 'Withdrawal (Dr)/ Deposit (Cr)', R], [570, 'Balance', R]],
    [[40, '03-12-2026'], [110, 'UPI/SURESH KUMAR/634804626824'], [330, 'UPI-6348'], [480, '51.00(Dr)', R], [570, '949.00(Cr)', R]],
    [[40, '06-12-2026'], [110, 'NEFT ACME'], [330, 'NEFTINW'], [480, '700.00(Cr)', R], [570, '1,649.00(Cr)', R]],
  ]), [['2026-12-03', D, 51], ['2026-12-06', C, 700]]],

  'Kotak account (row number, "03 Dec 2026")': [page([
    [[40, 'Account Statement 01 Dec 2026 - 31 Dec 2026']],
    [[30, '#'], [55, 'Date'], [130, 'Description'], [300, 'Chq/Ref. No.'], [430, 'Withdrawal (Dr.)', R], [500, 'Deposit (Cr.)', R], [570, 'Balance', R]],
    [[30, '-'], [55, '-'], [130, 'Opening Balance'], [570, '1,000.00', R]],
    [[30, '1'], [55, '03 Dec 2026'], [130, 'UPI/SURESH KUMAR'], [300, 'UPI-634804626824'], [430, '51.00', R], [570, '949.00', R]],
    [[30, '2'], [55, '06 Dec 2026'], [130, 'NEFT ACME'], [300, 'N1234'], [500, '700.00', R], [570, '1,649.00', R]],
  ]), [['2026-12-03', D, 51], ['2026-12-06', C, 700]]],

  'HDFC card (date | time, rupee printed as C, + for credits)': [page([
    [[40, 'Swiggy HDFC Bank Credit Card Statement'], [360, 'Statement Date 21 Dec, 2026']],
    [[40, 'TOTAL AMOUNT DUE'], [200, 'MINIMUM DUE'], [360, 'TOTAL CREDIT LIMIT']],
    [[40, 'DATE & TIME'], [150, 'TRANSACTION DESCRIPTION'], [440, 'AMOUNT'], [560, 'PI']],
    [[40, '10/12/2026| 18:22'], [150, 'BOOK NOOKBANGALORE'], [440, 'C 1,249.50'], [560, 'l']],
    [[40, '12/12/2026| 09:05'], [150, 'CREDIT CARD PAYMENTNet Banking (Ref# 0000)'], [430, '+  C 8,450.00'], [560, 'l']],
  ]), [['2026-12-10', D, 1249.5], ['2026-12-12', C, 8450]]],

  'American Express (month first, no year, CR on its own line)': [page([
    [[40, 'Membership Rewards Credit Card Statement'], [360, 'Date 20/12/2026']],
    [[40, 'Credit Limit Rs'], [200, 'Minimum Payment Due']],
    [[40, 'Details'], [560, 'Amount Rs', R]],
    [[40, 'December 4'], [120, 'GARDEN CENTRE'], [240, 'MUMBAI'], [560, '1,234.56', R]],
    [[40, 'December 9'], [120, 'PAYMENT RECEIVED. THANK YOU'], [560, '3,000.00', R]],
    [[560, 'CR', R]],
  ]), [['2026-12-04', D, 1234.56], ['2026-12-09', C, 3000]]],

  'an app card (day and month only, across the new year)': [page([
    [[40, 'OneCard Credit Card Statement'], [300, '16 Dec 2026 - 15 Jan 2027']],
    [[40, 'Total amount due'], [200, 'Minimum amount due'], [360, 'Credit limit']],
    [[40, '28 Dec'], [120, 'Ring Road Fuels'], [560, '₹200.00', R]],
    [[40, '02 Jan'], [120, 'Tiffin Box'], [560, '₹150.00', R]],
  ]), [['2026-12-28', D, 200], ['2027-01-02', D, 150]]],

  "slice (02 Dec '26, sign before the amount)": [page([
    [[40, 'slice savings account statement'], [300, "01 Dec '26 - 31 Dec '26"]],
    [[40, 'Opening balance'], [560, '₹1,000.00', R]],
    [[40, 'Date'], [120, 'Details'], [460, 'Amount', R], [560, 'Balance', R]],
    [[40, "02 Dec '26"], [120, 'UPI to Imran Sheikh'], [460, '-₹100.00', R], [560, '₹900.00', R]],
    [[40, "05 Dec '26"], [120, 'UPI from Meera'], [460, '₹50.00', R], [560, '₹950.00', R]],
  ]), [['2026-12-02', D, 100], ['2026-12-05', C, 50]]],

  'newest first': [page([
    [[40, 'Account Statement 01/12/2026 to 31/12/2026']],
    [[40, '09/12/2026'], [120, 'UPI/CR/MEERA'], [460, '500.00', R], [560, '1,414.00', R]],
    [[40, '05/12/2026'], [120, 'UPI/METRO CARD'], [460, '100.00', R], [560, '914.00', R]],
    [[40, '02/12/2026'], [120, 'UPI/RAVI TEA'], [460, '86.00', R], [560, '1,014.00', R]],
  ]), [['2026-12-02', D, 86], ['2026-12-05', D, 100], ['2026-12-09', C, 500]]],
};
for (const [name, [items, want]] of Object.entries(LAYOUTS)) test(`reads: ${name}`, () => {
  const got = readRows(items);
  assert.deepEqual(got.rows.map(brief).sort(), want.map((w) => [...w]).sort(), linesFromItems(items).join('\n'));
});

// The same statements the way different PDF makers write them
const pieces = (re) => (it) => { const cw = it.w / it.str.length; return [...it.str.matchAll(re)].map((m) => ({ ...it, str: m[0], x: it.x + m.index * cw, w: m[0].length * cw })); };
const turned = (dx, place) => (items) => upright(items.map((i) => ({ str: i.str, width: i.w, transform: [0, dx, -dx, 0, ...place(i)] })), 1);
const MADE = {
  'every word on its own': (items) => items.flatMap(pieces(/\S+/g)),
  'every letter on its own': (items) => items.flatMap(pieces(/\S/g)),
  'cells of a row not quite level': (items) => items.map((i, k) => ({ ...i, y: i.y + (k % 3) * 2 })),
  'no widths given': (items) => items.map((i) => ({ ...i, w: 0 })),
  'a page turned one way': turned(9, (i) => [800 - i.y, i.x]),
  'a page turned the other way': turned(-9, (i) => [i.y, 800 - i.x]),
};
for (const [how, make] of Object.entries(MADE)) test(`reads every layout with ${how}`, () => {
  for (const [name, [items, want]] of Object.entries(LAYOUTS)) assert.deepEqual(readRows(make(items)).rows.map(brief).sort(), want.map((w) => [...w]).sort(), name);
});

test('a month with nothing in it is read, not "couldn’t read"', () => {
  for (const words of ['There are no transactions during this period', 'No transactions found for the selected period', 'You did not have any transactions in this statement period']) {
    const got = readRows(page([[[40, 'Statement of account 01/12/2026 to 31/12/2026']], [[40, words]], [[40, 'Closing balance 500.00']]]));
    assert.deepEqual([got.rows, got.empty], [[], true], words);
  }
  const same = readRows(page([[[40, 'Savings account statement 01/12/2026 to 31/12/2026']], [[40, 'Opening Balance'], [200, '500.00']], [[40, 'Closing Balance'], [200, '500.00']], [[40, 'IFSC ABCD0001234']]]));
  assert.equal(same.empty, true);
});

test('a leaflet sent with the statement isn’t one', () => {
  const got = readRows(page([[[40, 'Most Important Terms and Conditions']], [[40, 'Finance charges are 3.50% a month from 01/12/2026. Late fee 500.00']]]));
  assert.deepEqual([got.rows.length, got.empty], [0, false]);
});
