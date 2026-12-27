/**
 * The WhatsApp bot's answers about money, worked out here and never by an AI: transactions include ones read from Gmail,
 * which must not be sent to AI services (see /privacy), and adding up a list is arithmetic. Pure, tested in
 * tests/bot-money.test.cjs.
 */
type Tx = { type?: string; title?: string; category?: string; amount?: unknown; refunded?: unknown; refundOf?: unknown; excluded?: unknown; date?: string };
export type MoneyQuestion = { kind: 'expense' | 'income'; from: string; to: string; label: string; search: string | null };

const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const inr = (n: number) => `₹${(Math.round(n * 100) / 100).toLocaleString('en-IN')}`;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Days a phrase names ("last week", "this month", "last 10 days"); this month when it names none. */
export function periodOf(text: string, today: string): { from: string; to: string; label: string; phrase: string | null } {
  const t = text.toLowerCase();
  const monthStart = `${today.slice(0, 7)}-01`;
  const monday = shift(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
  const lastMonthEnd = shift(monthStart, -1);
  const days = t.match(/\b(?:last|past)\s+(\d{1,3})\s+days?\b/);
  if (days) return { from: shift(today, 1 - Math.max(1, Number(days[1]))), to: today, label: `in the last ${Number(days[1])} days`, phrase: days[0] };
  const table: [RegExp, string, string, string][] = [
    [/\byesterday\b/, shift(today, -1), shift(today, -1), 'yesterday'],
    [/\b(?:today|so far today)\b/, today, today, 'today'],
    [/\blast\s+week\b/, shift(monday, -7), shift(monday, -1), 'last week'],
    [/\bthis\s+week\b/, monday, today, 'this week'],
    [/\blast\s+month\b/, `${lastMonthEnd.slice(0, 7)}-01`, lastMonthEnd, 'last month'],
    [/\bthis\s+year\b/, `${today.slice(0, 4)}-01-01`, today, 'this year'],
    [/\bthis\s+month\b/, monthStart, today, 'this month'],
  ];
  for (const [re, from, to, label] of table) {
    const m = t.match(re);
    if (m) return { from, to, label, phrase: m[0] };
  }
  return { from: monthStart, to: today, label: 'this month', phrase: null };
}

/** "How much did I spend on food last week?" → what to add up; null when the message isn't a question about money. */
export function moneyQuestion(text: string, today: string): MoneyQuestion | null {
  const t = text.trim().toLowerCase().replace(/[?!.]+$/, '');
  if (t.length > 120) return null;
  const period = periodOf(t, today);
  const rest = period.phrase ? t.replace(period.phrase, ' ') : t;
  if (/\d/.test(rest)) return null; // "spent 200 on lunch" is an entry, not a question
  const asks = /\bhow much\b|\bwhat (?:did|have) i\b|\bwhat(?:'s| is| are) my\b|\b(?:show|list|tell)\b|\btotal\b|^my (?:spending|spends?|expenses|income)\b|^(?:spending|expenses|income|spent)\b/.test(rest);
  if (!asks) return null;
  const income = /\b(?:earn(?:ed)?|income|receiv(?:e|ed)|got paid|salary)\b/.test(rest);
  if (!income && !/\b(?:spen[dt]s?|spending|expenses?|paid|pay)\b/.test(rest)) return null;
  if (/\b(?:tasks?|reminders?|schedule|agenda|budget)\b/.test(rest)) return null;
  const on = income ? rest.match(/\bfrom\s+(.+)$/) : rest.match(/\b(?:on|at|for|to)\s+(.+)$/);
  const search = on ? on[1].replace(/\b(?:the|my|in|till now|so far|until now)\b/g, ' ').replace(/\s+/g, ' ').trim() || null : null;
  return { kind: income ? 'income' : 'expense', from: period.from, to: period.to, label: period.label, search };
}

/** The same from the AI's reading of the question (it sees only the question): dates checked, anything odd dropped. */
export function moneyQuestionFromAi(q: any, text: string, today: string): MoneyQuestion {
  const p = periodOf(text, today);
  const ok = DATE.test(q?.from || '') && DATE.test(q?.to || '') && q.from <= q.to;
  const search = typeof q?.search === 'string' && q.search.trim() && q.search.length <= 40 ? q.search.trim().toLowerCase() : null;
  return { kind: q?.kind === 'income' ? 'income' : 'expense', from: ok ? q.from : p.from, to: ok ? q.to : p.to, label: ok && !p.phrase ? (q.from === q.to ? `on ${q.from}` : `from ${q.from} to ${q.to}`) : p.label, search };
}

// Everyday words for the app's category names
const WORDS: Record<string, string> = { travel: 'transport', cabs: 'transport', cab: 'transport', fuel: 'transport', petrol: 'transport', eating: 'food', dining: 'food', lunch: 'food', dinner: 'food', grocery: 'groceries', bill: 'bills', recharge: 'bills', medicine: 'health', movies: 'entertainment' };

export function answerMoney(items: Tx[], q: MoneyQuestion): string {
  const value = (x: Tx) => Math.max(0, (Number(x.amount) || 0) - (q.kind === 'expense' ? Number(x.refunded) || 0 : 0));
  const words = q.search ? [q.search, WORDS[q.search]].filter(Boolean) as string[] : null;
  const hits = items.filter((x) => {
    if (x.excluded === true || !x.date || x.date < q.from || x.date > q.to) return false;
    if (q.kind === 'income' ? (x.type !== 'income' && x.type !== 'deposit') || !!x.refundOf : x.type !== 'expense') return false;
    if (!words) return true;
    const hay = `${x.title || ''} ${x.category || ''}`.toLowerCase();
    return words.some((w) => hay.includes(w));
  });
  const about = q.search ? ` ${q.kind === 'income' ? 'from' : 'on'} ${q.search}` : '';
  const verb = q.kind === 'income' ? 'received' : 'spent';
  if (!hits.length) return `💰 Nothing ${verb}${about} ${q.label}.`;
  const total = hits.reduce((n, x) => n + value(x), 0);
  const groups = new Map<string, number>();
  for (const x of hits) {
    const k = (q.search || q.kind === 'income' ? x.title : x.category)?.replace(/^#/, '') || 'Other';
    groups.set(k, (groups.get(k) || 0) + value(x));
  }
  const top = [...groups].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, n]) => `  • ${k}: ${inr(n)}`);
  return [`💰 You ${verb} *${inr(total)}*${about} ${q.label} (${hits.length} ${hits.length === 1 ? 'transaction' : 'transactions'}).`, ...(groups.size > 1 ? top : [])].join('\n');
}
