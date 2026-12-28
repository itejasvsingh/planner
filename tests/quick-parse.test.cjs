const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const src = fs.readFileSync(path.join(__dirname, '../align-native/src/lib/quick-parse.ts'), 'utf8');
const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const mod = { exports: {} };
new Function('module', 'exports', out)(mod, mod.exports);
const { parseOffline } = mod.exports;
const T = '2026-10-02';

test('amounts with a currency become expenses', () => {
  assert.deepEqual(pick(parseOffline('₹40 chai', T)), ['expense', 'Chai', 40]);
  assert.deepEqual(pick(parseOffline('paid rs 1,250 for electricity', T)), ['expense', 'Electricity', 1250]);
  assert.deepEqual(pick(parseOffline('Uber 312 rupees', T)), ['expense', 'Uber', 312]);
});

test('short "thing amount" phrases become expenses', () => {
  assert.deepEqual(pick(parseOffline('lunch 250', T)), ['expense', 'Lunch', 250]);
  assert.deepEqual(pick(parseOffline('250 groceries', T)), ['expense', 'Groceries', 250]);
});

test('everything else becomes a task for today', () => {
  const t = parseOffline('call mom about the 25th', T);
  assert.equal(t.type, 'task');
  assert.equal(t.title, 'Call mom about the 25th');
  assert.equal(t.dueDate, T);
  assert.equal(parseOffline('2026', T).type, 'task');
  assert.equal(parseOffline('read chapter 12 of the book tonight', T).type, 'task');
});

function pick(d) { return [d.type, d.title, d.amount]; }

const { parseInstant, knownCategory } = mod.exports;
const now = (text, known) => { const d = parseInstant(text, T, known); return d && d.map((x) => `${x.title}|${x.amount}|${x.category}|${x.date}`); };

test('plain expenses are read at once, without the AI', () => {
  const F = 'Food & Dining';
  for (const [text, ...want] of [
    ['chai 20', `Chai|20|${F}|${T}`], ['chai 5', `Chai|5|${F}|${T}`], ['Auto 60', `Auto|60|Transport|${T}`], ['250 lunch', `Lunch|250|${F}|${T}`],
    ['₹40 chai', `Chai|40|${F}|${T}`], ['dinner ₹8', `Dinner|8|${F}|${T}`], ['petrol 1,250.50', `Petrol|1250.5|Transport|${T}`], ['rent 12k', `Rent|12000|Home & Help|${T}`],
    ['spent 250 on lunch', `Lunch|250|${F}|${T}`], ['paid rs 1,250 for electricity', `Electricity|1250|Bills & Recharge|${T}`], ['Uber 312 rupees', `Uber|312|Transport|${T}`],
    ['lunch 250 yesterday', `Lunch|250|${F}|2026-10-01`], ['yesterday dinner 500', `Dinner|500|${F}|2026-10-01`], ['day before yesterday groceries 900', 'Groceries|900|Groceries|2026-09-30'],
    ['dinner last night 640', `Dinner|640|${F}|2026-10-01`], ['auto to office 60', `Auto to office|60|Transport|${T}`], ['office lunch 180', `Office lunch|180|${F}|${T}`],
    ['lunch at Haldiram 400', `Lunch at Haldiram|400|${F}|${T}`], ['water bill 300', `Water bill|300|Bills & Recharge|${T}`], ['water 20', `Water|20|${F}|${T}`], ['chai 20/-', `Chai|20|${F}|${T}`], ['chai - 20', `Chai|20|${F}|${T}`], ['petrol 2000', `Petrol|2000|Transport|${T}`], ['groceries 1950', `Groceries|1950|Groceries|${T}`], ['bus 10', `Bus|10|Transport|${T}`], ['train ticket 350', `Train ticket|350|Transport|${T}`],
    ['chai 20, auto 60', `Chai|20|${F}|${T}`, `Auto|60|Transport|${T}`], ['chai 20 and samosa 15', `Chai|20|${F}|${T}`, `Samosa|15|${F}|${T}`],
  ]) assert.deepEqual(now(text), want, text);
});

test('a name you’ve used before is known too', () => {
  const known = (t) => (/^isthara$/i.test(t) ? 'Hostel' : null);
  assert.deepEqual(now('isthara 4500', known), [`Isthara|4500|Hostel|${T}`]);
  assert.equal(now('isthara 4500'), null);
});

test('anything that could mean something else goes to the AI', () => {
  for (const text of ['call mom about the 25th', 'dinner 8', 'lunch at 1', 'gym 7', 'dinner at 8 pm', 'movie 10', '2 coffee', '2 coffee 80', 'pay rent 5000', 'buy milk 60', 'lunch with ravi 500', 'split dinner 900',
    'salary 50000', 'got 500 from ravi', 'refund amazon 500', 'coffee table 5000', 'doctor 9876543210', 'course 2026', 'books 2025', 'petrol 500 tomorrow', 'rent 12000 on monday', 'rent december 12000', 'book flight 5000',
    'chai 20, call mom', 'chai 20, auto 60 yesterday', 'chapter 12', 'room 204', 'chai', '250', '₹250', 'mystery 300', 'milk 2 litres 120', 'lunch 25 dec', 'train 12951', 'flight 302 snacks', 'bus 5kg', 'lunch 12:30', 'dinner 7.30 pm',
    'send 500 to mom', 'metro every day 40', '', 'dinner?? 500', 'emi 5000', 'gym monthly 1500']) {
    assert.equal(now(text), null, text);
  }
});

test('the category of a name', () => {
  assert.equal(knownCategory('Evening chai'), 'Food & Dining');
  assert.equal(knownCategory('Coffee table'), null);
  assert.equal(knownCategory(''), null);
});

test('without the server, a plain expense keeps its day and category', () => {
  const d = parseOffline('lunch 250 yesterday', T);
  assert.deepEqual([d.title, d.amount, d.date, d.category], ['Lunch', 250, '2026-10-01', 'Food & Dining']);
});
