import { createHash } from 'node:crypto';
import { db, FieldValue } from './firebase';
import type { ParsedTransaction } from './smsParse';
import { allMerchantRules, ruleFor, SELF_TRANSFER } from './merchantRules';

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

/**
 * Every row of a statement at once, by the same rules as `recordTransaction` (source 'statement'). One by one, each
 * row cost seven database trips, so a long statement ran out of time and started over at every check.
 */
export async function recordStatement(phone: string, entries: StatementEntry[], opts: { rules: Rules; card: string | null; account: string | null }): Promise<number> {
  if (!entries.length) return 0;
  const items = db.collection('planner_items');
  const days = [...new Set(entries.flatMap((e) => [e.date, shiftDate(e.date, -1), shiftDate(e.date, 1)]))];
  const chunk = <T,>(list: T[], n: number) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));
  const [near, there] = await Promise.all([
    Promise.all(chunk(days, 30).map((d) => items.where('ownerId', '==', phone).where('date', 'in', d).get())),
    Promise.all(chunk(entries, 300).map((e) => db.getAll(...e.map((x) => items.doc(x.docId))))),
  ]);
  const saved = near.flatMap((s) => s.docs.map((d) => d.data()));
  const exists = new Set(there.flat().filter((d) => d.exists).map((d) => d.id));
  const fresh = entries.filter((e) => {
    if (exists.has(e.docId)) return false;
    exists.add(e.docId);
    return true;
  }).map((e) => ({ ...e, tx: withRules(e.tx, opts.rules, e.text) })).filter((e) => {
    const close = [e.date, shiftDate(e.date, -1), shiftDate(e.date, 1)];
    return !saved.some((x) => close.includes(x.date) && (x.amount === e.tx.amount || x.split?.total === e.tx.amount) && samePayment(x, e.tx, 'statement', 1));
  });
  for (const part of chunk(fresh, 400)) {
    const batch = db.batch();
    for (const e of part) {
      const category = e.tx.type === 'transfer' ? e.tx.category : ruleFor(opts.rules.merchants, e.tx.merchant) || e.tx.category;
      batch.set(items.doc(e.docId), itemOf(phone, e.tx, category, { source: 'statement', date: e.date, card: opts.card ? { last4: opts.card } : null, account: opts.account }));
    }
    await batch.commit();
  }
  return fresh.length;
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

async function recordedElsewhere(phone: string, tx: Recorded, date: string, source: Channel, mailbox: number) {
  for (const d of [date, shiftDate(date, -1), shiftDate(date, 1)]) {
    const onDay = db.collection('planner_items').where('ownerId', '==', phone).where('date', '==', d);
    // A payment split with friends keeps only your share as its amount; the bank amount is the split's total.
    const [same, split] = await Promise.all([
      onDay.where('amount', '==', tx.amount).limit(10).get(),
      onDay.where('split.total', '==', tx.amount).limit(10).get(),
    ]);
    for (const doc of [...same.docs, ...split.docs]) {
      if (samePayment(doc.data(), tx, source, mailbox)) return true;
    }
  }
  return false;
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
 * - either way, a matching payment already recorded from another source counts as this one.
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
): Promise<'added' | 'duplicate'> {
  // Your rules first: money to family or your own accounts is a transfer, and your category beats the guess
  const rules = opts.rules || (await allMerchantRules(phone));
  const tx = withRules(parsed, rules, opts.text);
  // `docId`: statement rows use the ids manual statement import gives them, so the two never double up
  const ref = db.collection('planner_items').doc(opts.docId || transactionDocId(phone, tx, opts.dedupText));
  // The same message saved (or deleted) before Align could read its reference is filed under its text: when old SMS are
  // sent again ("Refresh balances") it must not be added a second time
  const older = !opts.docId && tx.ref && opts.dedupText ? db.collection('planner_items').doc(transactionDocId(phone, { ref: null }, opts.dedupText)) : null;

  if (await recordedElsewhere(phone, tx, opts.date, opts.source, opts.mailbox || 1)) return 'duplicate';
  const category = tx.type === 'transfer' ? tx.category : ruleFor(rules.merchants, tx.merchant) || tx.category;

  const created = await db.runTransaction(async (t) => {
    const [now, before] = await Promise.all([t.get(ref), older ? t.get(older) : null]);
    if (now.exists) {
      // Both sides of one bank reference (out of one of your accounts, into another): you moved your own money
      const x = now.data()!;
      const opposite = (x.type === 'expense' && tx.type === 'income') || (x.type === 'income' && tx.type === 'expense');
      if (opposite && tx.ref && opts.source !== 'statement' && x.ref === tx.ref && x.amount === tx.amount && AUTOMATIC.includes(x.source) && !x.split
        && opts.account && x.accountLast4 && x.accountLast4 !== opts.account) {
        t.update(ref, { type: 'transfer', category: 'Self Transfer', tags: ['Self Transfer'], accountLast4: x.type === 'expense' ? x.accountLast4 : opts.account });
      }
      return false;
    }
    if (before?.exists) return false;
    t.set(ref, itemOf(phone, tx, category, opts));
    return true;
  });
  return created ? 'added' : 'duplicate';
}
