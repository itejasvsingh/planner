// Stands in for next/server in tests: `after` work is collected so a test can wait for it.
const pending = [];
exports.NextResponse = class extends Response { static json(body, init) { return new Response(JSON.stringify(body), { ...init, headers: { 'content-type': 'application/json' } }); } };
exports.after = (fn) => { pending.push(Promise.resolve().then(fn)); };
exports.settle = async () => { while (pending.length) await pending.shift(); };
