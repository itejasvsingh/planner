const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

// Only the two pure functions are loaded; the network code stays out of the unit test
const src = fs.readFileSync(path.join(__dirname, '../lib/ai.ts'), 'utf8')
  .replace(/^import .*$/gm, '')
  .replace(/export async function callAnthropic[\s\S]*$/, '');
const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const mod = { exports: {} };
new Function('module', 'exports', out)(mod, mod.exports);
const { providerOrder, extractJson } = mod.exports;

test('provider order: chosen one first, the other only if it has a key', () => {
  assert.deepEqual(providerOrder({ GEMINI_API_KEY: 'g' }), ['gemini']);
  assert.deepEqual(providerOrder({ AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'a', GEMINI_API_KEY: 'g' }), ['anthropic', 'gemini']);
  assert.deepEqual(providerOrder({ AI_PROVIDER: 'anthropic', GEMINI_API_KEY: 'g' }), ['gemini'], 'no Anthropic key: Gemini still works');
  assert.deepEqual(providerOrder({ AI_PROVIDER: 'Anthropic', ANTHROPIC_API_KEY: 'a' }), ['anthropic']);
  assert.deepEqual(providerOrder({}), []);
  assert.deepEqual(providerOrder({ GEMINI_API_KEY: 'g', ANTHROPIC_API_KEY: 'a', NVIDIA_API_KEY: 'n' }), ['gemini', 'anthropic', 'nvidia']);
  assert.deepEqual(providerOrder({ AI_PROVIDER: 'nvidia', GEMINI_API_KEY: 'g', NVIDIA_API_KEY: 'n' }), ['nvidia', 'gemini']);
});

test('extractJson finds the object in a fenced or chatty reply, and gives up on junk', () => {
  assert.deepEqual(extractJson('{"items":[{"title":"x"}]}'), { items: [{ title: 'x' }] });
  assert.deepEqual(extractJson('Here you go:\n```json\n{"items":[]}\n```'), { items: [] });
  assert.equal(extractJson('no json here'), null);
  assert.equal(extractJson('{broken'), null);
});

// The whole chain with the network simulated: a dead Gemini key must not stop quick add
const answers = (gemini) => {
  const jiti = require('jiti')(__filename, { cache: false, requireCache: false });
  const calls = [];
  const real = global.fetch;
  const env = { ...process.env };
  Object.assign(process.env, { GEMINI_API_KEY: 'old', NVIDIA_API_KEY: 'n' });
  delete process.env.ANTHROPIC_API_KEY; delete process.env.AI_PROVIDER; delete process.env.GOOGLE_API_KEY;
  global.fetch = async (url) => {
    const nvidia = String(url?.url || url).includes('nvidia');
    calls.push(nvidia ? 'nvidia' : 'gemini');
    return nvidia
      ? new Response(JSON.stringify({ choices: [{ message: { content: '<think>{x}</think>{"items":[{"title":"Coffee","amount":80}]}' } }] }), { status: 200 })
      : new Response(JSON.stringify({ error: { code: 400, message: gemini, status: 'INVALID_ARGUMENT' } }), { status: 400, headers: { 'content-type': 'application/json' } });
  };
  const restore = () => { global.fetch = real; process.env = env; };
  return { ai: jiti('../lib/ai.ts'), calls, restore };
};

test('a rejected Gemini key: asked once, then NVIDIA answers', async () => {
  const { ai, calls, restore } = answers('API key not valid. Please pass a valid API key.');
  try {
    const r = await ai.generateJson('x', (j) => j.items?.length > 0);
    assert.equal(r.provider, 'nvidia');
    assert.equal(r.json.items[0].amount, 80);
    assert.deepEqual(calls, ['gemini', 'nvidia']);
  } finally { restore(); }
});

test('bank SMS text is never sent to NVIDIA', async () => {
  const { ai, calls, restore } = answers('API key not valid.');
  try {
    assert.equal(await ai.generateJson('x', () => true, ['gemini', 'anthropic']), null);
    assert.deepEqual(calls, ['gemini']);
  } finally { restore(); }
});
