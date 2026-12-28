const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const jiti = require('jiti').createJiti ? require('jiti').createJiti(__filename, { alias: { 'lucide-react-native': path.join(__dirname, 'helpers/icons-stub.cjs') } }) : require('jiti')(__filename, { alias: { 'lucide-react-native': path.join(__dirname, 'helpers/icons-stub.cjs') } });
const { isCategoryName } = jiti(path.join(__dirname, '../align-native/src/lib/categories.ts'));

test('an expense called after its category has no payee to learn from', () => {
  const config = { renamed: { Groceries: 'Kirana' }, custom: [{ id: 'c_1', name: 'Hostel', iconKey: 'house', kind: 'expense' }] };
  for (const t of ['Food & Dining', 'food & dining ', 'Kirana', 'Groceries', 'Hostel', 'Salary', 'Self Transfer']) assert.equal(isCategoryName(t, config), true, t);
  for (const t of ['Zomato', 'Chai', 'Mom', '', null, 'Uber']) assert.equal(isCategoryName(t, config), false, String(t));
});
