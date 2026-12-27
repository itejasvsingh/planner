const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jiti = require('jiti')(__filename);
const { moneyQuestion, moneyQuestionFromAi, answerMoney, periodOf } = jiti(path.join(__dirname, '../lib/botMoney.ts'));
const T = '2026-12-27'; // a Sunday
const pick = (s) => { const q = moneyQuestion(s, T); return q && [q.kind, q.from, q.to, q.search]; };

test('questions about money, with their days and what they are about', () => {
  assert.deepEqual(pick('How much did I spend?'), ['expense', '2026-12-01', T, null]);
  assert.deepEqual(pick('how much did i spend on food last week'), ['expense', '2026-12-14', '2026-12-20', 'food']);
  assert.deepEqual(pick('What did I spend yesterday?'), ['expense', '2026-12-26', '2026-12-26', null]);
  assert.deepEqual(pick('total spent at swiggy last month'), ['expense', '2026-11-01', '2026-11-30', 'swiggy']);
  assert.deepEqual(pick('how much did I spend in the last 10 days'), ['expense', '2026-12-18', T, null]);
  assert.deepEqual(pick('how much did I receive this month'), ['income', '2026-12-01', T, null]);
});

test('entries and other messages are not money questions', () => {
  for (const s of ['spent 200 on lunch', 'paid 500 to Rahul', 'remind me to pay rent', 'what are my tasks today', 'hi', 'received 500 from dad']) assert.equal(moneyQuestion(s, T), null, s);
});

test('every matching transaction is added up, however many there are; refunds and left-out ones are not', () => {
  const items = Array.from({ length: 180 }, (_, i) => ({ type: 'expense', title: i % 2 ? 'Swiggy' : 'Uber', category: i % 2 ? 'Food & Dining' : 'Transport', amount: 10, date: '2026-12-10' }));
  items.push({ type: 'expense', title: 'Shoes', category: 'Shopping', amount: 1000, refunded: 400, date: '2026-12-11' }, { type: 'expense', title: 'Hidden', amount: 999, excluded: true, date: '2026-12-11' }, { type: 'transfer', title: 'Mom', amount: 5000, date: '2026-12-11' }, { type: 'expense', title: 'Old', amount: 77, date: '2026-11-30' });
  assert.match(answerMoney(items, moneyQuestion('how much did I spend', T)), /₹2,400\* this month \(181 transactions\)/);
  assert.match(answerMoney(items, moneyQuestion('how much did I spend on travel this month', T)), /₹900\* on travel/);
  assert.match(answerMoney(items, moneyQuestion('how much did I spend on rent', T)), /Nothing spent on rent this month/);
});

test('dates from the AI are used only when they are real', () => {
  assert.deepEqual([moneyQuestionFromAi({ from: '2026-10-01', to: '2026-10-31' }, 'spends in october', T).from], ['2026-10-01']);
  assert.equal(moneyQuestionFromAi({ from: 'x', to: null }, 'spends last month', T).from, '2026-11-01');
  assert.equal(periodOf('', T).label, 'this month');
});

test('no transactions are put in the bot’s AI prompt', () => {
  const src = fs.readFileSync(path.join(__dirname, '../app/api/webhook/route.ts'), 'utf8');
  assert.ok(!/JSON\.stringify\((?:monthly)?[Ff]inances?\)|financial transactions \(/.test(src));
  assert.match(src, /kind !== 'card_bill'/, 'card bill tasks (made from Gmail) are left out too');
});
