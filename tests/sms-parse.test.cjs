const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, '../lib/smsParse.ts'), 'utf8');
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const mod = { exports: {} };
new Function('module', 'exports', code)(mod, mod.exports);
const { parseTransactionSms } = mod.exports;

const cases = [
  ['HDFC UPI', 'Sent Rs.250.00 From HDFC Bank A/C *1234 To ZOMATO On 01/10/26 Ref 427512345678 Not You? Call 18002586161/SMS BLOCK UPI to 7308080808',
    { type: 'expense', amount: 250, merchantRe: /zomato/i, category: 'Food & Dining', ref: '427512345678', date: '2026-10-01' }],
  ['SBI UPI', 'Dear UPI user A/C X1234 debited by 1,499.00 on date 30Sep26 trf to UBER INDIA Refno 427398765432. If not u? call 1800111109. -SBI',
    { type: 'expense', amount: 1499, merchantRe: /uber/i, category: 'Transport', ref: '427398765432' }],
  ['ICICI card', 'INR 3,250.00 spent on ICICI Bank Card XX9876 on 29-Sep-26 at AMAZON PAY IN. Avl Lmt: INR 45,000.00. To dispute, call 18001080.',
    { type: 'expense', amount: 3250, merchantRe: /amazon/i, category: 'Shopping', date: '2026-09-29' }],
  ['Axis debit', 'INR 120.00 debited A/c no. XX4321 01-10-26, 09:15:02 UPI/P2M/427500011122/BLINKIT Not you? SMS BLOCKUPI',
    { type: 'expense', amount: 120, category: 'Groceries' }],
  ['Kotak credit', 'Rs.25000.00 credited to your A/c X5678 on 01-10-26 from VPA rahul@okaxis (UPI Ref No 427566677788).',
    { type: 'income', amount: 25000, category: 'Money Received', ref: '427566677788' }],
  ['Salary', 'Your A/c XX1111 is credited with INR 85,000.00 on 30-09-2026 by NEFT SALARY ACME CORP. Avl bal INR 1,02,345.00',
    { type: 'income', amount: 85000, category: 'Salary', date: '2026-09-30' }],
];

for (const [name, sms, want] of cases) {
  test(`parses ${name}`, () => {
    const got = parseTransactionSms(sms);
    assert.ok(got, 'should parse');
    assert.equal(got.type, want.type);
    assert.equal(got.amount, want.amount);
    if (want.merchantRe) assert.match(got.merchant, want.merchantRe);
    if (want.category) assert.equal(got.category, want.category);
    if (want.ref) assert.equal(got.ref, want.ref);
    if (want.date) assert.equal(got.date, want.date);
  });
}

const ignored = [
  ['OTP', '123456 is your OTP for txn of Rs 2,000.00 at AMAZON. Do not share. -HDFC Bank'],
  ['future debit', 'Rs 499 will be debited from your account on 05-10-26 for Netflix autopay mandate.'],
  ['bill due', 'Your Airtel bill of Rs 799 is due on 10 Oct. Pay now.'],
  ['collect request', 'Rahul has requested money of Rs 300 from you on PhonePe.'],
  ['failed', 'Your transaction of Rs 1,200 at SWIGGY has failed. Amount will be refunded.'],
  ['promo', 'Get Rs 500 cashback offer on your next order!'],
];
for (const [name, sms] of ignored) {
  test(`ignores ${name}`, () => assert.equal(parseTransactionSms(sms), null));
}

test('"Rs:500" (a colon after the currency) is an amount', () => {
  const got = parseTransactionSms('A/c XX1234 debited Rs:500.00 on 05-10-26 to VPA shop@ybl. Avl Bal Rs:4,500.25');
  assert.deepEqual([got.type, got.amount, got.date], ['expense', 500, '2026-10-05']);
});

// Marketing that names an amount and a payment word, which used to be recorded as spending or income
const ads = [
  'Get Rs 500 cashback when you pay with your HDFC Bank Card XX1234. T&C apply.',
  'Rs 5,00,000 can be credited to your A/c XX1234 in 10 minutes. Apply now: hdfc.bank/loan',
  'Congratulations! Rs 1,000 reward credited to your wallet. Click to claim now.',
  'Shop for Rs 2,999 and get a voucher worth Rs 500. Discount on every purchase!',
  'Pre-approved personal loan of Rs 3,00,000 credited instantly. Click here to apply.',
  'Convert your purchase of Rs 12,000 on Card XX1234 into easy EMI. SMS EMI to 5676712.',
  'Earn 5% cashback on purchases above Rs 2,000 paid with your Axis Bank Credit Card.',
  'You are eligible for Rs 50,000 credit limit increase. Avail today, received by 2 lakh customers.',
  'Rs 200 cashback received by users daily! Recharge now with Rs 299.',
];
for (const ad of ads) test(`skips the ad: ${ad.slice(0, 45)}`, () => {
  assert.equal(parseTransactionSms(ad), null);
  assert.equal(mod.exports.isAd(ad), true);
});

// Real alerts that carry marketing words must still be counted
const realWithPromo = [
  ['Rs 1,200.00 spent on HDFC Bank Card x1234 at MYNTRA on 05-10-26. Convert to EMI: hdfc.bank/emi', 'expense', 1200],
  ['INR 499.00 debited from A/c XX1234 to VPA shop@ybl Ref 627574346774. Special offer: apply now for a loan.', 'expense', 499],
  ['Cashback of Rs 25.00 credited to your A/c XX1234 on 05-10-26. UPI Ref 627574346775', 'income', 25],
  ['Rs 25 cashback credited to your a/c XX1234 on 05-10-26.', 'income', 25],
  ['Paid Rs.200 to Sharma Stores from Paytm Balance. Click to view your rewards.', 'expense', 200],
  ['Rs.350.00 paid to FLIPKART from A/c XX1234. Reward points will be credited in 3 days.', 'expense', 350],
  ['Thank you for using your SBI Card ending 4321 for Rs 1,180.00 at IRCTC. Win exciting rewards!', 'expense', 1180],
];
for (const [text, type, amount] of realWithPromo) test(`still counts: ${text.slice(0, 45)}`, () => {
  const got = parseTransactionSms(text);
  assert.ok(got, 'should parse');
  assert.deepEqual([got.type, got.amount], [type, amount]);
});
