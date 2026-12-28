// The one-tap buttons on the add screen
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { quickPicks } = require('jiti')(__filename)(path.join(__dirname, '../align-native/src/lib/quick-picks.ts'));
const NOW = new Date(2026, 11, 28, 9, 0);
const pad = (n) => String(n).padStart(2, '0');
const spend = (title, daysAgo, hour = 9, x = {}) => {
  const d = new Date(2026, 11, 28 - daysAgo, hour, 5);
  return { type: 'expense', title, category: 'Food & Dining', date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, createdAt: d.toISOString(), ...x };
};
const names = (items, now = NOW) => quickPicks(items, now).map((p) => p.title);

test('with nothing yet, the usual things at this hour', () => {
  assert.equal(names([])[0], 'Breakfast');
  assert.equal(names([], new Date(2026, 11, 28, 21))[0], 'Dinner');
  assert.ok(names([]).includes('Chai') && names([]).length <= 8);
});

test('what you add most comes first, the best match for the time of day before the rest', () => {
  const items = [...[1, 2, 3].map((d) => spend('Poha', d, 9)), ...[1, 2, 3].map((d) => spend('Parking', d, 19, { category: 'Transport' }))];
  assert.deepEqual(names(items).slice(0, 2), ['Poha', 'Parking']);
  assert.deepEqual(names(items, new Date(2026, 11, 28, 19)).slice(0, 2), ['Parking', 'Poha']);
});

test('one spelling per thing, with its latest name and category, and no starter twice', () => {
  const got = quickPicks([spend('chai', 5), spend('Chai', 1, 9, { category: 'Snacks' })], NOW);
  assert.deepEqual(got[0], { title: 'Chai', category: 'Snacks' });
  assert.equal(got.filter((p) => /^chai$/i.test(p.title)).length, 1);
});

test('left out: payments Align records itself, one-offs, old ones, bills, long names, money in', () => {
  const twice = (title, x, d = 1) => [spend(title, d, 9, x), spend(title, d + 1, 9, x)];
  const items = [...twice('Zomato', { source: 'sms' }), ...twice('Swiggy', { autoDetected: true }), spend('Fridge', 1), ...twice('Old thing', {}, 100), ...twice('Rent', { isRecurring: true }),
    ...twice('A very long name for one small thing', {}), ...twice('Pocket money', { type: 'income' }), ...twice('Hidden', { excluded: true })];
  assert.deepEqual(names(items), names([]));
});

test('a time from the database, a missing time and a wrong day don’t break it', () => {
  const s = { seconds: new Date(2026, 11, 27, 9).getTime() / 1000 };
  assert.equal(names([spend('Idli', 1, 9, { createdAt: s }), spend('Idli', 2, 9, { createdAt: null })])[0], 'Idli');
  assert.deepEqual(names([spend('X', 1, 9, { date: null }), spend('X', 1, 9, { date: 'nope' })]), names([]));
});
