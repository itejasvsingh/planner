import { bankAmount } from './typedMatch';
import { createHash } from 'node:crypto';
import { db, FieldValue } from './firebase';
import { istParts } from './recordTransaction';
import type { StoredBill } from './cardBills';

/**
 * Cards and accounts for the Money screen. Server-only (no client rule matches money_accounts):
 * - money_accounts/<phone>/accounts/<bank>_<last4>: the latest available balance an alert quoted;
 * - money_accounts/<phone>/card_payments/<id>: card bill payments confirmed by the issuer.
 * A card's "outstanding now" is its latest statement's total, less payments since the statement, plus
 * credit card spends recorded since then on that card (transactions carry `cardLast4`).
 */

const DAY = 86400000;
const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24);
const root = (phone: string) => db.collection('money_accounts').doc(phone);

export type AccountBalance = {
  id: string; bankId: string; bankName: string; last4: string | null; balance: number; at: number;
  /** The user left this account out of the bank total. */
  excluded?: boolean;
  /** Typed in by the user (alerts only give the last digits); shown for copying. Never logged. */
  ifsc?: string | null; accountNumber?: string | null; holder?: string | null; swift?: string | null;
  /** One balance per day, oldest first (about the last 90 days). */
  history?: { d: string; b: number }[];
};
export type AccountEdit = { excluded?: boolean; ifsc?: string | null; accountNumber?: string | null; holder?: string | null; swift?: string | null };

// "State Bank of India", "Union Bank of India" and "Central Bank of India" used to be read as Bank of India
const ONCE_BOI = new Set(['sbi', 'union', 'in_centralbankofindia']);
/** An unlisted bank is named by its SMS ("South Indian") or its address ("southindianbank.bank.in"): the same bank. */
const bankCore = (id: string) => id.replace(/^in_/, '').replace(/(?:smallfinance)?bank$/, '');

/**
 * The account a balance belongs to, among those already kept, and older records of the same account from before Align
 * could tell its bank or last digits: those are folded into it, or one account would count twice in the bank total.
 */
async function sameAccount<A extends Omit<AccountBalance, 'id'>>(phone: string, a: A): Promise<{ account: A; old: string[] }> {
  const kept = (await root(phone).collection('accounts').get()).docs.map((d) => ({ ...(d.data() as AccountBalance), id: d.id }));
  if (kept.some((k) => k.id === `${a.bankId}_${a.last4 || 'account'}`) && kept.length === 1) return { account: a, old: [] };
  const known = kept.filter((k) => k.last4 && k.bankId !== 'bank');
  let account = a;
  const match = a.last4
    ? known.filter((k) => k.last4 === a.last4 && (a.bankId === 'bank' || bankCore(k.bankId) === bankCore(a.bankId)))
    : known.filter((k) => bankCore(k.bankId) === bankCore(a.bankId));
  // The digits or the bank are missing, and only one account fits
  if (match.length === 1) account = { ...a, bankId: match[0].bankId, bankName: match[0].bankName, last4: match[0].last4 };
  if (!account.last4 || account.bankId === 'bank') return { account, old: [] };
  const names = ['bank', ...(ONCE_BOI.has(account.bankId) ? ['boi'] : [])];
  const old = kept.filter((k) => k.at <= a.at && ((k.last4 === account.last4 && names.includes(k.bankId)) || (!k.last4 && [account.bankId, ...names].includes(k.bankId)))).map((k) => k.id);
  return { account, old };
}

/** Moves an older record's daily balances and typed details to the account it turned out to be. */
async function foldAccount(phone: string, oldId: string, id: string) {
  const from = root(phone).collection('accounts').doc(oldId);
  const to = root(phone).collection('accounts').doc(id);
  const edits = root(phone).collection('account_edits');
  const [days, had, now] = await Promise.all([from.collection('history').get(), edits.doc(oldId).get(), edits.doc(id).get()]);
  const batch = db.batch();
  for (const d of days.docs.slice(-200)) {
    batch.set(to.collection('history').doc(d.id), d.data(), { merge: true });
    batch.delete(d.ref);
  }
  if (had.exists) {
    batch.set(edits.doc(id), { ...had.data(), ...now.data() });
    batch.delete(had.ref);
  }
  batch.delete(from);
  await batch.commit();
}

/** Keeps the newest balance seen for an account (older messages read later don't overwrite it). */
export async function saveBalance(phone: string, balance: Omit<AccountBalance, 'id'>) {
  const { account: a, old } = await sameAccount(phone, balance);
  const id = `${a.bankId}_${a.last4 || 'account'}`;
  for (const o of old) if (o !== id) await foldAccount(phone, o, id);
  const ref = root(phone).collection('accounts').doc(id);
  const date = istParts(a.at).date;
  const dayRef = ref.collection('history').doc(date);
  await db.runTransaction(async (t) => {
    const [prevSnap, daySnap] = await Promise.all([t.get(ref), t.get(dayRef)]);
    const prev = prevSnap.data() as AccountBalance | undefined;
    // The day keeps its latest balance, even when a message for an older day arrives late
    if (!daySnap.exists || (daySnap.data()?.at ?? 0) <= a.at) t.set(dayRef, { date, balance: a.balance, at: a.at });
    if (prev && prev.at > a.at) return;
    t.set(ref, { ...a, id });
  });
}

export async function saveAccountEdit(phone: string, id: string, edit: AccountEdit) {
  await root(phone).collection('account_edits').doc(id).set(edit, { merge: true });
}

export async function recordCardPayment(phone: string, issuer: string, amount: number, at: number) {
  const date = istParts(at).date;
  // One payment is often confirmed twice (SMS and email, or CRED and the card's bank), sometimes a day or two apart
  const same = await root(phone).collection('card_payments').where('issuer', '==', issuer).where('amount', '==', amount).get();
  if (same.docs.some((d) => Math.abs(Number(d.data().at) - at) < 3 * 86_400_000)) return;
  await root(phone).collection('card_payments').doc(sha(`${issuer}|${amount}|${date}`)).set({ issuer, amount, at, date });
}

export type CardSummary = {
  /** Stable id: `<issuer>_<last4>` for cards found in statements, `manual_<id>` for cards added by hand. */
  key: string;
  issuer: string;
  issuerName: string;
  last4: string | null;
  statementDate: string | null;
  dueDate: string | null;
  totalDue: number;
  minDue: number | null;
  paidSince: number;
  spentSince: number;
  /** What you owe on the card now: statement still unpaid + new spends. */
  outstanding: number;
  status: 'paid' | 'due' | 'overdue';
  daysLeft: number | null;
  manual: boolean;
  hidden: boolean;
  /** The user closed this card: hidden, no reminders, its statements and bills are no longer read. */
  closed: boolean;
  /** The user changed this statement's amounts or due date. */
  edited: boolean;
  /** Due-date reminders on for this card (its own switch, else the "remind me about card bills" answer). */
  remind: boolean;
  /** Credit limit, typed in by the user (statements don't give it); null when unknown. */
  limit: number | null;
};

/**
 * The user's changes to a card (money_accounts/<phone>/card_edits/<key>). Name, last digits and hidden stay;
 * amounts, due date and "paid" belong to one statement (`forDue`) and stop applying when a newer one arrives.
 * Cards added by hand (`manual`) are only these fields.
 */
export type CardEdit = {
  name?: string | null;
  last4?: string | null;
  hidden?: boolean;
  /** The card was closed (see CardSummary.closed). */
  closed?: boolean;
  manual?: boolean;
  /** Reminders for this card: true/false, or unset to follow the general answer. */
  remind?: boolean | null;
  forDue?: string | null;
  totalDue?: number | null;
  minDue?: number | null;
  dueDate?: string | null;
  paid?: boolean | null;
  /** The card's credit limit; stays across statements. */
  limit?: number | null;
};

const dayNum = (key: string) => Date.parse(`${key}T00:00:00Z`) / DAY;
const r2 = (n: number) => Math.round(n * 100) / 100;

export async function saveCardEdit(phone: string, key: string, edit: CardEdit) {
  await root(phone).collection('card_edits').doc(key).set(edit, { merge: true });
}

export async function deleteManualCard(phone: string, key: string) {
  if (key.startsWith('manual_')) await root(phone).collection('card_edits').doc(key).delete();
}

/** The latest statement per card (or the details entered by hand), with payments and spends since it. */
export async function cardSummaries(phone: string, now = Date.now()): Promise<CardSummary[]> {
  const [billSnap, paySnap, editSnap, linkSnap] = await Promise.all([
    db.collection('gmail_links').doc(phone).collection('bills').get(),
    root(phone).collection('card_payments').get(),
    root(phone).collection('card_edits').get(),
    db.collection('gmail_links').doc(phone).get(),
  ]);
  const remindAll = linkSnap.data()?.billReminders === true;
  const closedBanks = (linkSnap.data()?.closedBanks || []) as string[];
  const edits = new Map(editSnap.docs.map((d) => [d.id, d.data() as CardEdit]));
  type Base = { key: string; issuer: string; issuerName: string; last4: string | null; statementDate?: string; dueDate: string | null; totalDue: number; minDue: number | null; billId?: string; manual: boolean };
  const cards = new Map<string, Base>();
  for (const d of billSnap.docs) {
    const b = d.data() as StoredBill & { statementDate?: string };
    const key = `${b.issuer}_${b.last4 || ''}`;
    const prev = cards.get(key);
    if (!prev || (prev.dueDate || '') < b.dueDate) {
      cards.set(key, { key, issuer: b.issuer, issuerName: b.issuerName, last4: b.last4, statementDate: b.statementDate, dueDate: b.dueDate, totalDue: b.totalDue, minDue: b.minDue, billId: b.id, manual: false });
    }
  }
  // One card, seen twice: a bill whose email never named the card's digits, and another bill from the same bank that did.
  // When the bank has exactly one card with digits, the digit-less bill belongs to it (the newer statement's amounts win).
  const withDigits = new Map<string, string[]>();
  for (const [key, c] of cards) if (c.last4) withDigits.set(c.issuer, [...(withDigits.get(c.issuer) || []), key]);
  for (const [key, c] of [...cards]) {
    if (c.last4) continue;
    const same = withDigits.get(c.issuer) || [];
    if (same.length !== 1) continue;
    const keep = cards.get(same[0])!;
    if ((c.dueDate || '') > (keep.dueDate || '')) cards.set(same[0], { ...c, key: keep.key, last4: keep.last4, issuerName: keep.issuerName.length >= c.issuerName.length ? keep.issuerName : c.issuerName });
    cards.delete(key);
  }
  for (const [key, e] of edits) {
    if (e.manual) cards.set(key, { key, issuer: 'manual', issuerName: e.name || 'Card', last4: e.last4 || null, dueDate: e.dueDate || null, totalDue: e.totalDue || 0, minDue: e.minDue ?? null, manual: true });
  }
  const payments = paySnap.docs.map((d) => d.data() as { issuer: string; amount: number; date: string });
  const today = istParts(now).date;

  const out: CardSummary[] = [];
  for (const c of cards.values()) {
    const e = edits.get(c.key) || {};
    // Statement-specific changes only while that statement is the latest one
    const current = c.manual || (e.forDue != null && e.forDue === c.dueDate);
    const dueDate = (current && e.dueDate) || c.dueDate;
    const totalDue = current && e.totalDue != null ? e.totalDue : c.totalDue;
    const minDue = current && e.minDue !== undefined ? e.minDue ?? null : c.minDue;
    const last4 = e.last4 || c.last4;
    // Statements usually come ~20 days before the due date when the email date isn't known
    const since = c.statementDate || (dueDate ? istParts(Date.parse(`${dueDate}T00:00:00Z`) - 20 * DAY).date : istParts(now - 30 * DAY).date);
    const paidSince = c.manual ? 0 : payments.filter((p) => p.issuer === c.issuer && p.date >= since).reduce((s, p) => s + p.amount, 0);
    let spentSince = 0;
    if (last4) {
      const snap = await db.collection('planner_items').where('ownerId', '==', phone).where('cardLast4', '==', last4).get();
      for (const d of snap.docs) {
        const x = d.data();
        if ((x.date || '') < since) continue;
        if (x.type === 'expense') spentSince += bankAmount(x);
        else if (x.type === 'income') spentSince -= bankAmount(x); // refunds to the card
      }
    }
    // Paid: the user said so for this statement, payments cover it, or the bill reminder was ticked off
    let paid = current && e.paid != null ? e.paid : paidSince >= totalDue - 1;
    if (!(current && e.paid != null) && !paid && c.billId) paid = (await db.collection('planner_items').doc(`bill_${c.billId}`).get()).data()?.done === true;
    const unpaid = paid ? 0 : Math.max(0, totalDue - paidSince);
    const daysLeft = dueDate ? dayNum(dueDate) - dayNum(today) : null;
    out.push({
      key: c.key,
      issuer: c.issuer,
      issuerName: e.name || c.issuerName,
      last4,
      statementDate: c.statementDate || null,
      dueDate,
      totalDue,
      minDue,
      paidSince: r2(paidSince),
      spentSince: r2(Math.max(0, spentSince)),
      outstanding: r2(unpaid + Math.max(0, spentSince)),
      status: paid || totalDue <= 0 ? 'paid' : daysLeft !== null && daysLeft < 0 ? 'overdue' : 'due',
      daysLeft,
      manual: c.manual,
      hidden: e.hidden === true || e.closed === true || closedBanks.includes(c.issuer),
      closed: e.closed === true || closedBanks.includes(c.issuer),
      edited: !c.manual && current && (e.totalDue != null || e.minDue !== undefined || !!e.dueDate || e.paid != null),
      remind: typeof e.remind === 'boolean' ? e.remind : remindAll,
      limit: e.limit ?? null,
    });
  }
  // Unpaid soonest first, then paid; hidden last
  return out.sort((a, b) => Number(a.hidden) - Number(b.hidden) || Number(a.status === 'paid') - Number(b.status === 'paid') || (a.dueDate || '9').localeCompare(b.dueDate || '9'));
}

const inrText = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;

/**
 * WhatsApp lines for cards with reminders on that are due within three days (or overdue up to a week),
 * with what you owe now: "  • HDFC Bank ••4321: ₹8,500 to pay (min ₹600), due in 3 days".
 */
export function cardReminderLines(cards: CardSummary[]): string[] {
  return cards
    .filter((c) => c.remind && !c.hidden && c.status !== 'paid' && c.outstanding > 0 && c.daysLeft !== null && c.daysLeft <= 3 && c.daysLeft >= -7)
    .sort((a, b) => (a.daysLeft || 0) - (b.daysLeft || 0))
    .map((c) => {
      const left = c.daysLeft as number;
      const when = left < 0 ? `*overdue by ${-left} day${left === -1 ? '' : 's'}*` : left === 0 ? '*due today*' : `due in ${left} day${left === 1 ? '' : 's'}`;
      const min = c.minDue && c.minDue < c.outstanding ? ` (min ${inrText(c.minDue)})` : '';
      return `  • ${c.issuerName}${c.last4 ? ` ••${c.last4}` : ''}: ${inrText(c.outstanding)} to pay${min}, ${when}`;
    });
}

/**
 * Things Align can't read from alerts that you still want in your net worth (a flat's value, a loan from a friend):
 * money_accounts/<phone>/net_worth/<id>. Server-only like the rest.
 */
export type NetEntry = { id: string; name: string; kind: 'asset' | 'liability'; value: number; at: number };
export const MAX_NET_ENTRIES = 50;

export async function netEntries(phone: string): Promise<NetEntry[]> {
  const snap = await root(phone).collection('net_worth').get();
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<NetEntry, 'id'>) })).sort((a, b) => a.at - b.at);
}

/** Adds (no id) or changes an entry; returns its id, or null when the list is full / the entry doesn't exist. */
export async function saveNetEntry(phone: string, entry: { id?: string; name?: string; kind?: 'asset' | 'liability'; value?: number }, now = Date.now()): Promise<string | null> {
  const col = root(phone).collection('net_worth');
  if (entry.id) {
    const { id, ...rest } = entry;
    const ref = col.doc(id);
    if (!(await ref.get()).exists) return null; // never creates a half-filled entry
    await ref.set(rest, { merge: true });
    return id;
  }
  if ((await col.count().get()).data().count >= MAX_NET_ENTRIES) return null;
  const ref = col.doc();
  await ref.set({ name: entry.name, kind: entry.kind, value: entry.value, at: now });
  return ref.id;
}

export async function deleteNetEntry(phone: string, id: string) {
  await root(phone).collection('net_worth').doc(id).delete();
}

export async function accountBalances(phone: string, now = Date.now()): Promise<AccountBalance[]> {
  const [snap, editSnap] = await Promise.all([root(phone).collection('accounts').get(), root(phone).collection('account_edits').get()]);
  const edits = new Map(editSnap.docs.map((d) => [d.id, d.data() as AccountEdit]));
  const from = istParts(now - 90 * DAY).date;
  const out = await Promise.all(snap.docs.map(async (d) => {
    const a = d.data() as AccountBalance;
    const e = edits.get(d.id) || {};
    const hist = await d.ref.collection('history').where('date', '>=', from).get();
    const history = hist.docs.map((h) => h.data() as { date: string; balance: number }).sort((x, y) => x.date.localeCompare(y.date)).map((h) => ({ d: h.date, b: h.balance }));
    return { ...a, excluded: e.excluded === true, ifsc: e.ifsc || null, accountNumber: e.accountNumber || null, holder: e.holder || null, swift: e.swift || null, history };
  }));
  return out.sort((a, b) => b.at - a.at);
}

/**
 * Mirrors which cards are closed into gmail_links (closedCards: "<issuer>_<last4>", closedIssuers: issuers whose every
 * known card is closed), so the Gmail sync and the statements list skip them without reading the card edits.
 * Also ticks off open "Pay … card" reminders for the closed cards.
 */
export async function syncClosedCards(phone: string) {
  const cards = await cardSummaries(phone);
  const real = cards.filter((c) => !c.manual);
  const closedCards = real.filter((c) => c.closed).map((c) => `${c.issuer}_${c.last4 || ''}`);
  const issuers = [...new Set(real.map((c) => c.issuer))];
  const link = db.collection('gmail_links').doc(phone);
  const linkData = (await link.get()).data();
  const closedIssuers = [...new Set([...issuers.filter((i) => real.filter((c) => c.issuer === i).every((c) => c.closed)), ...((linkData?.closedBanks || []) as string[])])];
  if (linkData) {
    // A bank whose every card is closed: drop its card-statement status (no "needs password" notice for it)
    const clear = Object.fromEntries(closedIssuers.filter((i) => linkData.statementStatus?.[`${i}__card`]).map((i) => [`statementStatus.${i}__card`, FieldValue.delete()]));
    await link.update({ closedCards, closedIssuers, ...clear });
  }
  if (closedCards.length || closedIssuers.length) {
    const tasks = await db.collection('planner_items').where('ownerId', '==', phone).where('kind', '==', 'card_bill').get();
    for (const d of tasks.docs) {
      const t = d.data();
      if (t.done || !t.bill) continue;
      if (closedCards.includes(`${t.bill.issuer}_${t.bill.last4 || ''}`) || closedIssuers.includes(t.bill.issuer)) await d.ref.update({ done: true });
    }
  }
  return { closedCards, closedIssuers };
}

/** Whether a card from `issuer` (last digits if known) is one the user closed. */
export function isClosedCard(link: Record<string, any> | undefined, issuer: string, last4: string | null) {
  // Closed from the statements list: every card from that bank
  if (((link?.closedBanks || []) as string[]).includes(issuer)) return true;
  if (last4) return ((link?.closedCards || []) as string[]).includes(`${issuer}_${last4}`);
  return ((link?.closedIssuers || []) as string[]).includes(issuer);
}

/** "All my cards from this bank are closed" (from the statements list, where there may be no card in Wallet yet). */
export async function setBankCardsClosed(phone: string, issuer: string, closed: boolean) {
  await db.collection('gmail_links').doc(phone).update({ closedBanks: closed ? FieldValue.arrayUnion(issuer) : FieldValue.arrayRemove(issuer) });
  return syncClosedCards(phone);
}

/** One statement Align opened (money_accounts/<phone>/statements/<msgId>, server-only): what it covered, for the Wallet summary. */
export type StatementRecord = {
  id: string; bankId: string; bankName: string; kind: 'account' | 'card'; last4: string | null; product?: string | null;
  state: 'ok' | 'unreadable'; /** Why it couldn't be read: a picture, or nothing in it could be proved */ reason?: 'scan' | 'time' | 'layout' | 'summary' | null; /** An unread one's page layout with every name, word and digit hidden, for the person to send in */ outline?: string | null; /** Rows the balance didn't prove, left out */ missed?: number; /** Read from a picture */ scanned?: boolean; from?: string | null; to?: string | null; rows?: number; added?: number; at: number;
  /** Card statements: whether its due date and amount were found, and what they were. */
  billFound?: boolean; bill?: { totalDue: number; minDue: number | null; dueDate: string } | null;
  /** The statement's own summary (previous balance, payments received, purchases, finance charges). */
  breakdown?: { previous?: number; payments?: number; purchases?: number; charges?: number } | null;
};

export async function saveStatementRecord(phone: string, rec: StatementRecord) {
  await root(phone).collection('statements').doc(rec.id).set(rec, { merge: true });
}

/** Every statement opened so far, to read again when the reader improves. */
export async function openedStatementIds(phone: string): Promise<string[]> {
  return (await root(phone).collection('statements').listDocuments()).map((d) => d.id);
}

/** The ones that couldn't be read, to try again when the person asks. */
export async function unreadStatementIds(phone: string): Promise<string[]> {
  return (await root(phone).collection('statements').where('state', '==', 'unreadable').get()).docs.map((d) => d.id);
}

/** Statements read since `sinceMs`, newest first (at most 30). */
export async function statementRecords(phone: string, sinceMs: number, max = 30): Promise<StatementRecord[]> {
  const snap = await root(phone).collection('statements').where('at', '>=', sinceMs).get();
  return snap.docs.map((d) => d.data() as StatementRecord).sort((a, b) => b.at - a.at).slice(0, max);
}
