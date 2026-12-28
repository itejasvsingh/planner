import { createHash } from 'node:crypto';
import { db, FieldValue } from './firebase';
import type { ParsedTransaction } from './smsParse';
import { allMerchantRules, ruleFor, SELF_TRANSFER } from './merchantRules';
import { joinPatches, matchTyped, type MatchItem } from './typedMatch';

export type Channel = 'sms' | 'email' | 'gmail' | 'statement';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
// Sources that add transactions automatically; one payment often reaches several of them.
const AUTOMATIC = ['sms', 'email', 'gmail', 'statement'];

/** Date (YYYY-MM-DD) and time (HH:MM) in India for a moment. */
export function istParts(ms: number) {
  const iso = new Date(ms + 5.5 * 3600 * 1000).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

function shiftDate(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * The same payment already recorded from another source: same amount and direction within a day either side
 * (an SMS and its email can fall on different dates around midnight), unless both carry bank references that
 * differ, which proves they are separate payments. Same-source items never count, so two genuine ₹20 payments
 * on one day from SMS are both kept.
 */
// A transfer is money moving out too: an expense later marked as a transfer is still the same payment
const sameDirection = (a: string, b: string) => a === b || ((a === 'transfer' || b === 'transfer') && a !== 'income' && b !== 'income');

/** A transaction as saved: your rules can turn an expense into a transfer. */
type Recorded = Omit<ParsedTransaction, 'type'> & { type: ParsedTransaction['type'] | 'transfer' };

/**
 * The day to file it under: the one the message gives, unless that can't be when it happened (a due date, a mistyped
 * year), then the day the message came.
 */
export function plausibleDate(said: string | null, arrived: string, maxDaysOld = 60): string {
  return said && said <= shiftDate(arrived, 1) && said >= shiftDate(arrived, -maxDaysOld) ? said : arrived;
}

/** Two references of the same kind that differ are two payments; a bank's RRN and an app's own id say nothing. */
const refsDiffer = (a: string, b: string) => a !== b && a.length === b.length && /^\d+$/.test(a) === /^\d+$/.test(b);

/** `x`, already saved, is this payment seen by another source (see above). The caller has matched the amount and the day. */
function samePayment(x: Record<string, any>, tx: Recorded, source: Channel, mailbox: number): boolean {
  // Deleted in the app: kept as a marker so the same payment isn't added again from any source
  const xType = x.type === 'deleted' ? String(x.deletedType) : String(x.type);
  if (!sameDirection(xType, tx.type) || !AUTOMATIC.includes(x.source)) return false;
  // The same channel twice is two payments, except one alert that reached both of a person's Gmail accounts
  if (x.source === source && !(source === 'gmail' && (x.mailbox || 1) !== mailbox)) return false;
  return !(tx.ref && x.ref && refsDiffer(String(x.ref), tx.ref));
}

/** Your rules first: money to family or your own accounts is a transfer. */
function withRules(parsed: ParsedTransaction, rules: Rules, text?: string): Recorded {
  const transferTo = parsed.type === 'expense' ? ruleFor(rules.transfers, parsed.merchant) : null;
  if (transferTo || (parsed.type !== 'income' && SELF_TRANSFER.test(`${parsed.merchant} ${text || ''}`))) {
    return { ...parsed, type: 'transfer', category: transferTo || 'Self Transfer' };
  }
  return parsed;
}
type Rules = { merchants: Record<string, string>; transfers: Record<string, string> };

export type StatementEntry = { tx: ParsedTransaction; date: string; docId: string; text: string };

// What a statement row is saved with. Anything more was added by the person in the app
const OWN_FIELDS = new Set(['ownerId', 'type', 'title', 'amount', 'date', 'dueDate', 'time', 'category', 'tags', 'splits', 'source', 'ref', 'cardLast4', 'accountLast4', 'bankId', 'bankName', 'autoDetected', 'createdAt']);
const untouched = (x: Record<string, any>) => Object.keys(x).every((k) => OWN_FIELDS.has(k)) && !x.splits?.length && x.tags?.length === 1 && x.tags[0] === x.category;

/**
 * Every row of a statement at once, by the same rules as `recordTransaction` (source 'statement'). One by one, each
 * row cost seven database trips, so a long statement ran out of time and started over at every check.
 *
 * A statement can be read again when the reader improves, and a row's details (so its id) may come out differently: a
 * row already saved for this account on that day, with that amount and direction, is the same row. `balances` are the
 * balances printed on each day: an earlier version saved some of those as amounts, and they're taken back out
 * (untouched ones only; a copy is kept in money_accounts/<phone>/removed).
 */
export async function recordStatement(phone: string, entries: StatementEntry[], opts: { rules: Rules; card: string | null; account: string | null; balances?: { date: string; balance: number }[] }): Promise<number> {
  if (!entries.length) return 0;
  const items = db.collection('planner_items');
  const days = [...new Set(entries.flatMap((e) => [e.date, shiftDate(e.date, -1), shiftDate(e.date, 1)]))];
  const chunk = <T,>(list: T[], n: number) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));
  const [near, there] = await Promise.all([
    Promise.all(chunk(days, 30).map((d) => items.where('ownerId', '==', phone).where('date', 'in', d).get())),
    Promise.all(chunk(entries, 300).map((e) => db.getAll(...e.map((x) => items.doc(x.docId))))),
  ]);
  const saved = near.flatMap((s) => s.docs);
  const exists = new Set(there.flat().filter((d) => d.exists).map((d) => d.id));
  const number = opts.card || opts.account;
  /** With no account number printed, another bank's entries look the same: the name has to match too. */
  const alike = (x: Record<string, any>, e: { tx: Recorded }) => !!number || String(x.title || '').toLowerCase().startsWith(e.tx.merchant.toLowerCase().slice(0, 8));
  const mine = saved.filter((d) => { const x = d.data(); return x.source === 'statement' && (x.cardLast4 || x.accountLast4 || null) === number; });
  const all = entries.map((e) => ({ ...e, tx: withRules(e.tx, opts.rules, e.text) }));

  const used = new Set<string>(all.filter((e) => exists.has(e.docId)).map((e) => e.docId));
  const updates: { ref: FirebaseFirestore.DocumentReference; tx: Recorded }[] = [];
  const fresh = all.filter((e) => {
    if (exists.has(e.docId)) return false;
    exists.add(e.docId);
    const before = mine.find((d) => {
      const x = d.data();
      return !used.has(d.id) && x.date === e.date && x.amount === e.tx.amount && alike(x, e) && sameDirection(x.type === 'deleted' ? String(x.deletedType) : String(x.type), e.tx.type);
    });
    if (before) {
      used.add(before.id);
      // Known now to be a move between your own accounts
      if (e.tx.type === 'transfer' && before.data().type === 'expense' && untouched(before.data())) updates.push({ ref: before.ref, tx: e.tx });
      return false;
    }
    const close = [e.date, shiftDate(e.date, -1), shiftDate(e.date, 1)];
    return !saved.some((d) => { const x = d.data(); return close.includes(x.date) && (x.amount === e.tx.amount || x.split?.total === e.tx.amount) && samePayment(x, e.tx, 'statement', 1); });
  });
  // Rows you had typed yourself: your entry stays, the row is kept as a hidden marker (see recordTransaction)
  const rows = new Map(fresh.map((e) => [e.docId, itemOf(phone, e.tx, e.tx.type === 'transfer' ? e.tx.category : ruleFor(opts.rules.merchants, e.tx.merchant) || e.tx.category, { source: 'statement', date: e.date, card: opts.card ? { last4: opts.card } : null, account: opts.account })]));
  const typed = saved.map((d) => ({ ...(d.data() as MatchItem), id: d.id })).filter((x) => !x.autoDetected && !AUTOMATIC.includes(String(x.source)));
  const joins = matchTyped([...typed, ...[...rows].map(([id, x]) => ({ ...x, id, createdAt: Date.now() }) as MatchItem)]).sure.map((p) => ({ id: p.typed.id, bankId: p.bank.id, ...joinPatches(p.typed, p.bank) }));
  const joined = new Map(joins.map((j) => [j.bankId, j.bank]));
  const wrong = mine.filter((d) => {
    const x = d.data();
    return !used.has(d.id) && (x.type === 'expense' || x.type === 'income') && untouched(x) && (opts.balances || []).some((b) => b.date === x.date && Math.abs(Math.abs(b.balance) - x.amount) < 0.011)
      && all.some((e) => e.date === x.date && alike(x, e));
  });

  const writes: ((b: FirebaseFirestore.WriteBatch) => void)[] = [
    ...[...rows].map(([id, x]) => (b: FirebaseFirestore.WriteBatch) => { b.set(items.doc(id), { ...x, ...joined.get(id) }); }),
    ...joins.map((j) => (b: FirebaseFirestore.WriteBatch) => { b.update(items.doc(j.id), j.typed); }),
    ...updates.map((u) => (b: FirebaseFirestore.WriteBatch) => { b.update(u.ref, { type: 'transfer', category: u.tx.category, tags: [u.tx.category] }); }),
    ...wrong.map((d) => (b: FirebaseFirestore.WriteBatch) => {
      b.set(db.collection('money_accounts').doc(phone).collection('removed').doc(d.id), { ...d.data(), removedAt: Date.now(), why: 'balance read as amount' });
      b.delete(d.ref);
    }),
  ];
  for (const part of chunk(writes, 200)) {
    const batch = db.batch();
    for (const w of part) w(batch);
    await batch.commit();
  }
  if (wrong.length) console.info(`Statement: ${wrong.length} wrong entries from an earlier reading taken out`);
  return fresh.length - joins.length;
}

function itemOf(phone: string, tx: Recorded, category: string, opts: { source: Channel; mailbox?: 1 | 2; date: string; time?: string | null; card?: { last4: string } | null; account?: string | null; bank?: { id: string; name: string } | null }) {
  return {
    ownerId: phone,
    type: tx.type,
    title: tx.merchant,
    amount: tx.amount,
    date: opts.date,
    dueDate: opts.date,
    time: tx.time || opts.time || null,
    category,
    tags: [category],
    splits: [],
    source: opts.source,
    ...(opts.mailbox === 2 ? { mailbox: 2 } : {}),
    ref: tx.ref || null,
    ...(opts.card ? { cardLast4: opts.card.last4 } : opts.account ? { accountLast4: opts.account, ...(opts.bank ? { bankId: opts.bank.id, bankName: opts.bank.name } : {}) } : {}),
    autoDetected: true,
    createdAt: FieldValue.serverTimestamp(),
  };
}

/** Everything saved with this amount on the day or a day either side of it. */
async function sameAmountNear(phone: string, tx: Recorded, date: string) {
  const found: FirebaseFirestore.QueryDocumentSnapshot[] = [];
  for (const d of [date, shiftDate(date, -1), shiftDate(date, 1)]) {
    const onDay = db.collection('planner_items').where('ownerId', '==', phone).where('date', '==', d);
    // A payment split with friends keeps only your share as its amount; the bank amount is the split's total.
    const [same, split] = await Promise.all([
      onDay.where('amount', '==', tx.amount).limit(10).get(),
      onDay.where('split.total', '==', tx.amount).limit(10).get(),
    ]);
    found.push(...same.docs, ...split.docs);
  }
  return found;
}

/** The expense you typed for this payment, when that's clear (lib/typedMatch.ts). Unclear ones are asked about in the app. */
function typedFor(near: FirebaseFirestore.QueryDocumentSnapshot[], bank: MatchItem): FirebaseFirestore.DocumentReference | null {
  const typed = near.map((d) => ({ ...(d.data() as MatchItem), id: d.id, ref: d.ref })).filter((x) => !x.autoDetected && !AUTOMATIC.includes(String(x.source)));
  const pair = typed.length ? matchTyped<MatchItem & { ref?: FirebaseFirestore.DocumentReference }>([...typed, bank]).sure[0] : null;
  return pair?.typed.ref || null;
}

/** The document an automatic transaction is saved under (also how the message log finds it). */
export function transactionDocId(phone: string, tx: Pick<ParsedTransaction, 'ref'>, dedupText: string) {
  const dedupKey = tx.ref ? `ref_${tx.ref}` : `txt_${sha256(dedupText.replace(/\s+/g, ' ').toLowerCase()).slice(0, 24)}`;
  return `auto_${sha256(`${phone}_${dedupKey}`).slice(0, 28)}`;
}

/**
 * Saves an automatically detected transaction once. The same payment can arrive as an SMS, an alert email
 * (Gmail script or connected Gmail), on a statement, and again on a retry, so:
 * - with a bank ref, every source uses the same document (`auto_<sha256(phone_ref_<ref>)>`, also what statement
 *   import uses), created only if missing so user edits are never overwritten;
 * - without one, `dedupText` keys the document (the message text, or the Gmail message id);
 * - either way, a matching payment already recorded from another source counts as this one;
 * - one you typed yourself takes over the bank's details and stays the only entry ('matched').
 * Deleting an automatic transaction in the app keeps its document as `type: 'deleted'` (see deleteItem in
 * align-native/src/lib/use-planner-items.ts), so it blocks both checks and the payment stays deleted.
 */
export async function recordTransaction(
  phone: string,
  parsed: ParsedTransaction,
  /** `time`: when the message arrived (HH:MM, India), used if the text has no time. */
  /** `card`: the credit card it was spent on, so the card's outstanding can include it. */
  /** `text`: the message (not stored), to recognise transfers between your own accounts. */
  /** `rules`: your payee rules, when the caller already has them (many rows at once). */
  opts: { source: Channel; dedupText: string; /** Which of the person's two Gmail accounts it came from */ mailbox?: 1 | 2; date: string; time?: string | null; card?: { last4: string } | null; account?: string | null; /** The bank an account alert came from, so an account with no quoted balance can still be listed by name. */ bank?: { id: string; name: string } | null; docId?: string; text?: string; rules?: { merchants: Record<string, string>; transfers: Record<string, string> } },
): Promise<'added' | 'duplicate' | 'matched'> {
  // Your rules first: money to family or your own accounts is a transfer, and your category beats the guess
  const rules = opts.rules || (await allMerchantRules(phone));
  const tx = withRules(parsed, rules, opts.text);
  // `docId`: statement rows use the ids manual statement import gives them, so the two never double up
  const ref = db.collection('planner_items').doc(opts.docId || transactionDocId(phone, tx, opts.dedupText));
  // The same message saved (or deleted) before Align could read its reference is filed under its text: when old SMS are
  // sent again ("Refresh balances") it must not be added a second time
  const older = !opts.docId && tx.ref && opts.dedupText ? db.collection('planner_items').doc(transactionDocId(phone, { ref: null }, opts.dedupText)) : null;

  const near = await sameAmountNear(phone, tx, opts.date);
  if (near.some((d) => samePayment(d.data(), tx, opts.source, opts.mailbox || 1))) return 'duplicate';
  const category = tx.type === 'transfer' ? tx.category : ruleFor(rules.merchants, tx.merchant) || tx.category;

  const item = itemOf(phone, tx, category, opts);
  const asBank: MatchItem = { ...item, createdAt: Date.now(), id: ref.id };
  const typedRef = typedFor(near, asBank);

  return db.runTransaction(async (t) => {
    const [now, before, typed] = await Promise.all([t.get(ref), older ? t.get(older) : null, typedRef ? t.get(typedRef) : null]);
    if (now.exists) {
      // Both sides of one bank reference (out of one of your accounts, into another): you moved your own money
      const x = now.data()!;
      const opposite = (x.type === 'expense' && tx.type === 'income') || (x.type === 'income' && tx.type === 'expense');
      if (opposite && tx.ref && opts.source !== 'statement' && x.ref === tx.ref && x.amount === tx.amount && AUTOMATIC.includes(x.source) && !x.split
        && opts.account && x.accountLast4 && x.accountLast4 !== opts.account) {
        t.update(ref, { type: 'transfer', category: 'Self Transfer', tags: ['Self Transfer'], accountLast4: x.type === 'expense' ? x.accountLast4 : opts.account });
      }
      // The same, when the side that left was one you had typed: your entry is the move
      if (x.type === 'deleted' && x.mergedInto && x.deletedType === 'expense' && tx.type === 'income' && tx.ref && x.ref === tx.ref && x.amount === tx.amount
        && opts.source !== 'statement' && opts.account && x.accountLast4 && x.accountLast4 !== opts.account) {
        const mine = await t.get(db.collection('planner_items').doc(String(x.mergedInto)));
        if (mine.exists && mine.data()!.type === 'expense' && !mine.data()!.split) t.update(mine.ref, { type: 'transfer', category: 'Self Transfer', tags: ['Self Transfer'] });
      }
      return 'duplicate';
    }
    if (before?.exists) return 'duplicate';
    // You typed this one: your entry stays, and the bank's is kept as a hidden marker, so its email copy, its statement
    // row or the same SMS sent again can't bring it back
    if (typedRef && typed?.exists && !typed.data()!.bankMatch) {
      const join = joinPatches({ ...(typed.data() as MatchItem), id: typedRef.id }, asBank);
      t.update(typedRef, join.typed);
      t.set(ref, { ...item, ...join.bank });
      return 'matched';
    }
    t.set(ref, item);
    return 'added';
  });
}
