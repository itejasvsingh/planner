/**
 * An expense you typed and the bank's own record of it (SMS, email, statement) are one payment. The typed entry stays,
 * with the bank's account and time added; the bank's record becomes a hidden marker (`type: 'deleted'`, `mergedInto`),
 * so the same alert, its email copy or its statement row can't add it again.
 *
 * The same amount on the same day isn't enough (₹20 in cash and ₹20 by UPI are two payments): `sure` needs something more
 * that agrees, and `ask` lists the pairs only you can tell. Pure, no imports. The server uses the same rules:
 * lib/typedMatch.ts is a copy of this file (tests/typed-match.test.cjs checks that they're identical).
 */
export type BankMatch = { id: string; title: string; source: string; type: string; bank: string | null; /** What the match filled in on the typed entry */ filled: string[] };
export type MatchItem = {
  id: string; type?: string; title?: string; category?: string; amount?: number | string | null; date?: string | null; time?: string | null; createdAt?: unknown;
  source?: string; autoDetected?: boolean; cardLast4?: string | null; accountLast4?: string | null; bankId?: string | null; bankName?: string | null;
  split?: { total?: number; paidBy?: string } | null; note?: string; review?: string | null; refundOf?: string | null; refunded?: number;
  isRecurring?: boolean; isGeneratedRecurring?: boolean;
  bankMatch?: BankMatch | null; /** Bank records you said are a different payment */ notSame?: string[];
};
export type Pair<T> = { typed: T; bank: T };

const AUTOMATIC = ['sms', 'email', 'gmail', 'statement'];
const MONEY = ['expense', 'income', 'deposit', 'transfer'];
const DAY = 86_400_000;
const NEAR = 30 * 60_000;

/** Categories that say what a payment was for; any other name (yours, or "Other") says nothing either way. */
const SPECIFIC = new Set(['food & dining', 'groceries', 'transport', 'shopping', 'bills & recharge', 'home & help', 'health', 'education', 'entertainment', 'gifts', 'salary']);
const FILLER = new Set(['the', 'and', 'for', 'from', 'with', 'upi', 'card', 'payment', 'paid', 'bank', 'pay', 'store', 'stores', 'shop', 'india', 'pvt', 'ltd', 'private', 'limited', 'received', 'money', 'transfer', 'bill']);
const CASH = /\batm\b|cash\s*(?:withdraw|wdl)|\bnwd\b/i;

const words = (s?: string) => String(s || '').toLowerCase().split(/[^\p{L}\p{M}\d]+/u).filter((w) => w.length > 2 && !FILLER.has(w) && !/^\d+$/.test(w));
const lower = (s?: string) => String(s || '').trim().replace(/^#/, '').toLowerCase();
const isAutomatic = (i: Pick<MatchItem, 'source' | 'autoDetected'>) => !!i.autoDetected || AUTOMATIC.includes(String(i.source || ''));

/**
 * What left (or reached) the bank, for balances and card dues: a split keeps only your share as its amount, but when you
 * paid, the whole bill left your account. Nothing did when a friend paid (unless it's the bank's own record).
 */
export function bankAmount(i: Pick<MatchItem, 'amount' | 'split' | 'source' | 'autoDetected'>): number {
  const total = i.split && typeof i.split === 'object' ? Number(i.split.total) || 0 : 0;
  if (!total) return Number(i.amount) || 0;
  return i.split!.paidBy === 'you' || isAutomatic(i) ? total : 0;
}
/** The same for matching; an old split that doesn't say who paid matches nothing. */
const moved = (i: MatchItem) => (i.split && !i.split.paidBy ? 0 : bankAmount(i));

function madeAt(createdAt: unknown): number | null {
  const t = createdAt as { seconds?: number; toMillis?: () => number } | string | number | null | undefined;
  if (!t) return null;
  const ms = typeof t === 'string' || typeof t === 'number' ? new Date(t).getTime() : typeof t.toMillis === 'function' ? t.toMillis() : typeof t.seconds === 'number' ? t.seconds * 1000 : NaN;
  return Number.isFinite(ms) ? ms : null;
}
const istDay = (ms: number) => new Date(ms + 5.5 * 3600_000).toISOString().slice(0, 10);
const dayOf = (d: string) => Date.parse(`${d}T00:00:00Z`) / DAY;

/** Milliseconds from typing it to the payment (negative: paid first); null when typed on another day, so the time says nothing. */
function lagOf(typed: MatchItem, bank: MatchItem): number | null {
  const at = madeAt(typed.createdAt);
  const paid = bank.time && bank.date ? Date.parse(`${bank.date}T${bank.time}:00+05:30`) : NaN;
  return at !== null && istDay(at) === typed.date && Number.isFinite(paid) ? paid - at : null;
}
const gapOf = (typed: MatchItem, bank: MatchItem) => { const lag = lagOf(typed, bank); return lag === null ? null : Math.abs(lag); };

/** "Paid with" against the account the bank names: the same, a different one, or not known. */
function paidWith(typed: MatchItem, bank: MatchItem): 'same' | 'other' | null {
  const mine = typed.cardLast4 || typed.accountLast4;
  if (!mine) return null;
  if (!/^\d{3,}$/.test(mine)) return bank.bankName ? (bank.bankName === mine ? 'same' : 'other') : null;
  // One bank writes the same account as XX733 and as 0733
  const theirs = bank.cardLast4 || bank.accountLast4;
  return theirs ? (theirs.endsWith(mine) || mine.endsWith(theirs) ? 'same' : 'other') : null;
}

/** 0 = not the same payment, 1 = only you can tell, 2 and up = the same (higher is stronger). */
function strength(typed: MatchItem, bank: MatchItem): number {
  const amount = moved(typed);
  if (!amount || Math.abs(amount - (Number(bank.amount) || 0)) > 0.005 || !typed.date || !bank.date) return 0;
  if (typed.notSame?.includes(bank.id)) return 0;
  const way = (t?: string) => (t === 'income' || t === 'deposit' ? 'in' : t === 'transfer' ? 'transfer' : 'out');
  // A move between your own accounts is only what you typed as one; money in never matches money out
  if (way(typed.type) !== way(bank.type) && !(way(typed.type) === 'transfer' && way(bank.type) === 'out')) return 0;
  // Cash taken out and what you then spent it on are two things
  if (CASH.test(String(bank.title || '')) && !CASH.test(String(typed.title || ''))) return 0;
  const card = paidWith(typed, bank);
  if (card === 'other') return 0;

  const apart = Math.abs(dayOf(typed.date) - dayOf(bank.date));
  if (!(apart <= 1)) return 0;
  const gap = gapOf(typed, bank);
  const near = gap !== null && gap <= NEAR;
  const theirs = new Set(words(bank.title));
  const named = words(typed.title).some((w) => theirs.has(w));
  // Added without a name, it's called after its category, which was often just the one already ticked
  const nameless = lower(typed.title) === lower(typed.category);
  const [a, b] = [lower(typed.category), lower(bank.category)];
  const both = !nameless && SPECIFIC.has(a) && SPECIFIC.has(b);
  // Groceries aren't a taxi, unless it was typed right then or with that very card: then you're asked
  if (both && a !== b && !named) return apart === 0 && (near || card === 'same') ? 1 : 0;
  const odd = amount >= 100 && amount % 5 !== 0;
  if (apart === 1) return near ? 3 : named || (odd && !both) ? 1 : 0;

  // Paid long after it was typed: nobody types a payment hours before making it, so it's likely another one (this evening's
  // metro after this morning's). Bills added ahead of time are the exception
  const lag = lagOf(typed, bank);
  if (lag !== null && lag > NEAR && !typed.isRecurring && !typed.isGeneratedRecurring) return 1;
  if (named) return 5;
  if (card === 'same') return 4;
  if (near) return 3;
  // ₹20 at breakfast and ₹20 at dinner are often two payments, both food
  const small = amount <= 100 && amount % 10 === 0;
  if ((both && !(small && (gap === null || gap > 3 * 3600_000))) || odd) return 2;
  return 1;
}

/**
 * Pairs among `items`, each entry used once, the clearest first. Only where one of the two was added in the last `days`:
 * older history is left as it is.
 */
export function matchTyped<T extends MatchItem>(items: T[], now = Date.now(), days = 7): { sure: Pair<T>[]; ask: Pair<T>[] } {
  const recent = (i: T) => now - (madeAt(i.createdAt) ?? now) < days * DAY;
  const typed: T[] = [];
  const banks = new Map<number, T[]>();
  for (const i of items) {
    if (!MONEY.includes(String(i.type)) || !i.date) continue;
    if (!isAutomatic(i)) { if (!i.bankMatch) typed.push(i); continue; }
    // One you've added to yourself (a note, a split, a refund) or reported stays as it is
    if (i.split || i.note || i.refundOf || i.refunded || i.review === 'not_me') continue;
    const key = Math.round((Number(i.amount) || 0) * 100);
    banks.set(key, [...(banks.get(key) || []), i]);
  }
  const found: (Pair<T> & { s: number; gap: number })[] = [];
  for (const t of typed) {
    for (const bank of banks.get(Math.round((moved(t) || 0) * 100)) || []) {
      if (!recent(t) && !recent(bank)) continue;
      const s = strength(t, bank);
      if (s) found.push({ typed: t, bank, s, gap: gapOf(t, bank) ?? DAY });
    }
  }
  found.sort((x, y) => y.s - x.s || x.gap - y.gap || x.typed.id.localeCompare(y.typed.id) || x.bank.id.localeCompare(y.bank.id));
  const used = new Set<string>();
  const out = { sure: [] as Pair<T>[], ask: [] as Pair<T>[] };
  for (const f of found) {
    if (used.has(f.typed.id) || used.has(f.bank.id)) continue;
    used.add(f.typed.id);
    used.add(f.bank.id);
    (f.s > 1 ? out.sure : out.ask).push({ typed: f.typed, bank: f.bank });
  }
  return out;
}

/** What to write to make them one entry. */
export function joinPatches(typed: MatchItem, bank: MatchItem) {
  const extra: Record<string, unknown> = {};
  if (!typed.cardLast4 && !typed.accountLast4) {
    if (bank.cardLast4) extra.cardLast4 = bank.cardLast4;
    else if (bank.accountLast4) {
      extra.accountLast4 = bank.accountLast4;
      if (bank.bankName) { extra.bankId = bank.bankId || null; extra.bankName = bank.bankName; }
    }
  }
  if (!typed.time && bank.time && typed.date === bank.date) extra.time = bank.time;
  const bankMatch: BankMatch = { id: bank.id, title: String(bank.title || 'Payment'), source: String(bank.source || ''), type: String(bank.type), bank: bank.bankName || null, filled: Object.keys(extra) };
  return {
    typed: { ...extra, bankMatch },
    bank: { type: 'deleted', deletedType: String(bank.type), deletedAt: new Date().toISOString(), mergedInto: typed.id },
  };
}

/** What to write to make them two entries again, for good. */
export function separatePatches(typed: MatchItem) {
  const m = typed.bankMatch!;
  return {
    typed: { ...Object.fromEntries((m.filled || []).map((f) => [f, null])), bankMatch: null, notSame: [...(typed.notSame || []), m.id] },
    bank: { type: m.type, deletedType: null, deletedAt: null, mergedInto: null },
  };
}
