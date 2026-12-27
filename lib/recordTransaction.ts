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

async function recordedElsewhere(phone: string, tx: Recorded, date: string, source: Channel, mailbox: number) {
  for (const d of [date, shiftDate(date, -1), shiftDate(date, 1)]) {
    const onDay = db.collection('planner_items').where('ownerId', '==', phone).where('date', '==', d);
    // A payment split with friends keeps only your share as its amount; the bank amount is the split's total.
    const [same, split] = await Promise.all([
      onDay.where('amount', '==', tx.amount).limit(10).get(),
      onDay.where('split.total', '==', tx.amount).limit(10).get(),
    ]);
    for (const doc of [...same.docs, ...split.docs]) {
      const x = doc.data();
      // Deleted in the app: kept as a marker so the same payment isn't added again from any source
      const xType = x.type === 'deleted' ? String(x.deletedType) : String(x.type);
      if (!sameDirection(xType, tx.type) || !AUTOMATIC.includes(x.source)) continue;
      // The same channel twice is two payments, except one alert that reached both of a person's Gmail accounts
      if (x.source === source && !(source === 'gmail' && (x.mailbox || 1) !== mailbox)) continue;
      if (tx.ref && x.ref && refsDiffer(String(x.ref), tx.ref)) continue;
      return true;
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
  let tx: Recorded = parsed;
  // `docId`: statement rows use the ids manual statement import gives them, so the two never double up
  const ref = db.collection('planner_items').doc(opts.docId || transactionDocId(phone, tx, opts.dedupText));
  // The same message saved (or deleted) before Align could read its reference is filed under its text: when old SMS are
  // sent again ("Refresh balances") it must not be added a second time
  const older = !opts.docId && tx.ref && opts.dedupText ? db.collection('planner_items').doc(transactionDocId(phone, { ref: null }, opts.dedupText)) : null;

  // Your rules first: money to family or your own accounts is a transfer, and your category beats the guess
  const rules = opts.rules || (await allMerchantRules(phone));
  const transferTo = tx.type === 'expense' ? ruleFor(rules.transfers, tx.merchant) : null;
  if (transferTo || (tx.type !== 'income' && SELF_TRANSFER.test(`${tx.merchant} ${opts.text || ''}`))) {
    tx = { ...tx, type: 'transfer', category: transferTo || 'Self Transfer' };
  }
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
    t.set(ref, {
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
    });
    return true;
  });
  return created ? 'added' : 'duplicate';
}
