// A payment you typed and the bank's record of it: which pairs are one payment (made-up entries)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = path.join(__dirname, '../align-native/src/lib/typed-match.ts');
const { matchTyped, joinPatches, separatePatches } = require('jiti')(__filename)(app);

const NOW = Date.parse('2026-12-28T20:00:00+05:30');
const typed = (title, amount, at, x = {}) => ({ id: `t_${title}_${at}`, type: 'expense', title, amount, category: 'Other', date: '2026-12-28', createdAt: `2026-12-28T${at}:00+05:30`, ...x });
const bank = (title, amount, time, x = {}) => ({ id: `b_${title}_${time}`, type: 'expense', title, amount, category: 'Other', date: '2026-12-28', time, createdAt: `2026-12-28T${time}:30+05:30`, source: 'sms', autoDetected: true, accountLast4: '1234', bankId: 'hdfc', bankName: 'HDFC Bank', ...x });
const verdict = (...items) => { const m = matchTyped(items, NOW); return m.sure.length ? 'same' : m.ask.length ? 'ask' : 'two'; };
const FOOD = { category: 'Food & Dining' }, CAB = { category: 'Transport' };

test('the server has the same rules', () => {
  assert.equal(fs.readFileSync(path.join(__dirname, '../lib/typedMatch.ts'), 'utf8'), fs.readFileSync(app, 'utf8'));
});

test('one payment: something besides the amount and the day agrees', () => {
  assert.equal(verdict(typed('Chai', 20, '09:10', FOOD), bank('RAMESH KUMAR', 20, '09:02')), 'same', 'typed right after paying');
  assert.equal(verdict(typed('Uber', 212, '21:00', CAB), bank('UBER INDIA', 212, '09:00', CAB)), 'same', 'the name');
  assert.equal(verdict(typed('Something', 300, '23:00', { cardLast4: '0733' }), bank('RAMESH KUMAR', 300, '09:00', { accountLast4: '733' })), 'same', 'the same account, written shorter');
  assert.equal(verdict(typed('Rent', 12000, '09:00', { isRecurring: true, isGeneratedRecurring: true }), bank('RENT RAMESH', 12000, '18:00')), 'same', 'a bill Align added ahead of the payment');
  assert.equal(verdict(typed('Dinner', 640, '23:00', FOOD), bank('ZOMATO', 640, '20:00', FOOD)), 'same', 'the kind of thing');
  assert.equal(verdict(typed('Something', 300, '23:00', { cardLast4: '1234' }), bank('RAMESH KUMAR', 300, '09:00')), 'same', 'paid with that account');
  assert.equal(verdict(typed('Books', 347, '22:00'), bank('RAMESH KUMAR', 347, '09:00')), 'same', 'an odd amount');
  assert.equal(verdict(typed('Food & Dining', 90, '09:10', FOOD), bank('UBER', 90, '09:05', CAB)), 'same', 'added without a name: its category was only the one ticked');
  assert.equal(verdict(typed('Dinner', 400, '00:10', { ...FOOD, date: '2026-12-28' }), bank('SRI CAFE', 400, '23:58', { ...FOOD, date: '2026-12-27' })), 'same', 'across midnight');
  assert.equal(verdict(typed('Salary', 50000, '18:00', { type: 'income', category: 'Salary' }), bank('ACME SALARY', 50000, '10:00', { type: 'income', category: 'Salary' })), 'same', 'money in');
});

test('only you can tell: asked', () => {
  assert.equal(verdict(typed('Chai', 20, '21:00', FOOD), bank('RAMESH KUMAR', 20, '09:00')), 'ask');
  assert.equal(verdict(typed('Chai', 20, '18:00', FOOD), bank('SRI CAFE', 20, '08:00', FOOD)), 'ask', 'small round amounts repeat');
  assert.equal(verdict(typed('Metro', 40, '09:00', CAB), bank('DELHI METRO', 40, '18:00', CAB)), 'ask', 'the ride home, after the morning’s was typed');
  assert.equal(verdict(typed('Lunch', 180, '13:00', FOOD), bank('SRI CAFE', 180, '20:00', FOOD)), 'ask', 'paid long after it was typed');
  assert.equal(verdict(typed('Something', 95, '21:00'), bank('RAMESH KUMAR', 95, '09:00')), 'ask', '₹95 is an everyday price');
  assert.equal(verdict(typed('Snacks', 150, '10:05', FOOD), bank('BLINKIT', 150, '10:00', { category: 'Groceries' })), 'ask');
  assert.equal(verdict(typed('Uber', 212, '21:00', { ...CAB, date: '2026-12-27' }), bank('UBER INDIA', 212, '09:00', CAB)), 'ask', 'a day apart');
});

test('two payments', () => {
  const two = (a, b, why) => assert.equal(verdict(a, b), 'two', why);
  two(typed('Petrol', 500, '21:00', CAB), bank('ZOMATO', 500, '09:00', FOOD), 'different things');
  two(typed('Groceries', 500, '10:10', { category: 'Groceries' }), bank('ATM withdrawal', 500, '10:00'), 'cash taken out, then spent');
  two(typed('Groceries', 500, '10:10'), bank('Self Transfer', 500, '10:00', { type: 'transfer', category: 'Self Transfer' }), 'moved to your own account');
  two(typed('Chai', 20, '09:10', { cardLast4: '9999' }), bank('RAMESH KUMAR', 20, '09:02'), 'paid with another card');
  two(typed('Chai', 20, '09:10'), bank('RAMESH KUMAR', 21, '09:02'), 'another amount');
  two(typed('Chai', 20, '09:10'), bank('RAMESH KUMAR', 20, '09:02', { type: 'income' }), 'money in');
  two(typed('Chai', 20, '09:10', { date: '2026-12-20' }), bank('RAMESH KUMAR', 20, '09:02'), 'another day');
  two(typed('Dinner', 300, '21:00', { split: { total: 900, paidBy: 'Ravi' } }), bank('ZOMATO', 300, '20:55'), 'a friend paid');
  two(typed('Dinner', 300, '21:00', { split: { total: 900, paidBy: 'you' } }), bank('ZOMATO', 300, '20:55'), 'your share isn’t what you paid');
  two(typed('Chai', 20, '09:10'), typed('Chai', 20, '09:11'), 'both typed');
  two(bank('RAMESH KUMAR', 20, '09:10'), bank('RAMESH KUMAR', 20, '09:11'), 'both from the bank');
  two(typed('Chai', 20, '09:10', { notSame: ['b_RAMESH KUMAR_09:02'] }), bank('RAMESH KUMAR', 20, '09:02'), 'you said so');
  two(typed('Chai', 20, '09:10'), bank('RAMESH KUMAR', 20, '09:02', { note: 'for mom' }), 'one you’ve added to');
});

test('a bill you paid and split matches by its whole amount', () => {
  assert.equal(verdict(typed('Dinner', 300, '21:00', { ...FOOD, split: { total: 900, paidBy: 'you' } }), bank('ZOMATO', 900, '20:55', FOOD)), 'same');
});

test('each entry is used once, the closest in time first', () => {
  const morning = typed('Chai', 20, '09:05'), evening = typed('Chai', 20, '18:05'), paid = bank('RAMESH KUMAR', 20, '18:01');
  const m = matchTyped([morning, evening, paid], NOW);
  assert.deepEqual([m.sure.map((p) => p.typed.id), m.ask.length], [[evening.id], 0]);
  const n = matchTyped([morning, bank('RAMESH KUMAR', 20, '09:01'), bank('RAMESH KUMAR', 20, '09:20')], NOW);
  assert.deepEqual([n.sure.map((p) => p.bank.time), n.ask.length], [['09:01'], 0]);
});

test('older history is left alone', () => {
  const old = { createdAt: '2026-11-01T09:00:00+05:30', date: '2026-11-01' };
  assert.equal(verdict(typed('Uber', 212, '09:00', { ...CAB, ...old }), bank('UBER', 212, '09:00', { ...CAB, ...old })), 'two');
  assert.equal(verdict(typed('Uber', 212, '09:00', { ...CAB, ...old }), bank('UBER', 212, '09:00', { ...CAB, date: '2026-11-01' })), 'same', 'the statement came now');
});

test('joining keeps what you typed and adds only what the bank knows; separating takes exactly that back', () => {
  const t = typed('Chai', 20, '09:10', FOOD), b = bank('RAMESH KUMAR', 20, '09:02');
  const j = joinPatches(t, b);
  assert.deepEqual(j.typed, { accountLast4: '1234', bankId: 'hdfc', bankName: 'HDFC Bank', time: '09:02', bankMatch: { id: b.id, title: 'RAMESH KUMAR', source: 'sms', type: 'expense', bank: 'HDFC Bank', filled: ['accountLast4', 'bankId', 'bankName', 'time'] } });
  assert.deepEqual([j.bank.type, j.bank.deletedType, j.bank.mergedInto], ['deleted', 'expense', t.id]);
  const s = separatePatches({ ...t, ...j.typed });
  assert.deepEqual(s.typed, { accountLast4: null, bankId: null, bankName: null, time: null, bankMatch: null, notSame: [b.id] });
  assert.deepEqual([s.bank.type, s.bank.mergedInto], ['expense', null]);
  assert.equal(verdict({ ...t, ...s.typed }, { ...b, ...s.bank }), 'two', 'and they stay two');
  assert.deepEqual(joinPatches({ ...t, cardLast4: '1234' }, b).typed.bankMatch.filled, ['time'], 'your own “Paid with” stays');
});

test('a match changes neither the bank balance nor what a card is owed', () => {
  const { adjustBalances } = require('jiti')(__filename)(path.join(__dirname, '../align-native/src/lib/account-balances.ts'));
  const accounts = [{ id: 'a', last4: '1234', bankName: 'HDFC Bank', balance: 1000, at: Date.parse('2026-12-28T01:00:00Z') }];
  const cards = [{ key: 'c', last4: '4321', outstanding: 500, spentSince: 0, statementDate: '2026-12-20' }];
  for (const x of [{}, { accountLast4: null, cardLast4: '4321' }]) {
    const t = typed('Chai', 20, '20:10'), b = bank('RAMESH KUMAR', 20, '20:02', x);
    const total = (items) => { const r = adjustBalances(accounts, cards, items); return [r.accounts[0].balance, r.cards[0].outstanding]; };
    assert.deepEqual(total([{ ...t, ...joinPatches(t, b).typed }]), total([b]));
    assert.notDeepEqual(total([b]), total([]));
    // You paid ₹900 for three: ₹900 left the account, though only ₹300 is your spending
    const dinner = typed('Dinner', 300, '20:10', { split: { total: 900, paidBy: 'you' } }), bill = bank('SRI CAFE', 900, '20:02', x);
    assert.deepEqual(total([{ ...dinner, ...joinPatches(dinner, bill).typed }]), total([bill]));
    assert.deepEqual(total([{ ...dinner, split: { total: 900, paidBy: 'Ravi' }, accountLast4: '1234' }]), total([]), 'a friend paid');
  }
});
