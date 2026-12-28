import type { ExpenseSplit } from './splits';
import type { BankMatch } from './typed-match';

export type PlannerSubtask = {
  done?: boolean;
  title?: string;
};

export type PlannerSplit = {
  name: string;
  amount: number;
  settled: boolean;
};

export type PlannerItem = {
  id: string;
  ownerId?: string;
  type?: 'task' | 'expense' | 'goal' | string;
  title?: string;
  
  // Task specific
  done?: boolean;
  dueDate?: string | null;
  reminderTime?: string | null;
  dueTime?: string | null;
  endTime?: string | null;
  priority?: string;
  subtasks?: PlannerSubtask[];
  
  // Expense specific
  date?: string | null;
  amount?: string | number;
  category?: string;
  tags?: string[];
  splits?: PlannerSplit[];
  /** Shared with friends; `amount` is then your share. See lib/splits.ts. */
  split?: ExpenseSplit | null;
  isRecurring?: boolean;
  recurringFrequency?: 'monthly' | 'weekly' | 'yearly';
  recurringParentId?: string;
  isGeneratedRecurring?: boolean;
  
  // Goal specific
  target?: number;
  current?: number;
  unit?: string;
  progressHistory?: { value: number; at: string }[];
  
  /** Set when the item was recorded automatically (e.g. from a bank SMS). */
  source?: 'sms' | 'email' | 'gmail' | 'statement' | string;
  /** 'card_bill': a credit card bill reminder task created from Gmail (see lib/cardBills.ts on the server). */
  kind?: 'card_bill' | string;
  // Note specific (type 'note'); `title` is optional for notes
  body?: string;
  pinned?: boolean;
  /** ISO time of the last edit (notes are listed newest first). */
  updatedAt?: string;
  /** Set when auto-push moved an overdue task to a later day: the day it was due. */
  rolledOverFrom?: string;
  /** Where the money was spent: a pin you added (latitude/longitude) and the name of the place, if you gave one. */
  place?: { lat: number; lng: number } | null;
  placeName?: string | null;
  /** Saved for later: shows under the Bookmarked filter. */
  bookmarked?: boolean;
  /** 'buy' items ("Buy later", see lib/buy.ts): optional price, shop, remind-on day (YYYY-MM-DD), and the spend that ticked it off. */
  price?: number | null;
  shop?: string | null;
  remindOn?: string | null;
  boughtTx?: string | null;
  /** A short note and tags you added to a transaction (searchable). */
  note?: string;
  /** On a refund (money back): the id of the spend it reverses. */
  refundOf?: string | null;
  /** On a spend: how much of it has been refunded (it counts as spent only the rest). */
  refunded?: number;
  /** "Leave out of cash flow": listed, but counted in no total or chart. */
  excluded?: boolean;
  /** Last digits of the credit card it was paid with (alerts set it; "Paid with" in the form too). */
  cardLast4?: string | null;
  accountLast4?: string | null;
  bankId?: string | null;
  bankName?: string | null;
  /** On an entry you typed: the bank's record of the same payment, kept hidden so it counts once (lib/typed-match.ts). */
  bankMatch?: BankMatch | null;
  /** Bank records you said are a different payment. */
  notSame?: string[];
  /** Your answer when Align flagged it as unusual: yours, or not (see lib/suspicious.ts). */
  review?: 'mine' | 'not_me' | null;
  bill?: { issuer: string; issuerName: string; last4: string | null; totalDue: number; minDue: number | null };
  /** When the money moved, HH:MM (24-hour, India), for transactions read from SMS, email or Gmail. */
  time?: string | null;
  /** Bank reference (UPI RRN / UTR) when known; lets the same payment from SMS, email and statements match. */
  ref?: string | null;
  autoDetected?: boolean;

  createdAt?: any;
};

export function itemDateKey(item: PlannerItem) {
  return item.dueDate || item.date || '';
}

export function itemTime(item: PlannerItem) {
  const time = item.time || item.reminderTime || item.dueTime;
  if (time) return time;
  // Older hand-added money items have no time: use when they were added. Firestore gives a Timestamp
  // (or an ISO string offline); imported statement rows are skipped, as their add time isn't the payment time.
  if ((item.type === 'expense' || item.type === 'income' || item.type === 'transfer') && item.createdAt && item.source !== 'statement' && !item.autoDetected) {
    const c = item.createdAt as { toDate?: () => Date; seconds?: number } | string | number;
    const d = typeof c === 'object' && c !== null
      ? (typeof c.toDate === 'function' ? c.toDate() : typeof c.seconds === 'number' ? new Date(c.seconds * 1000) : null)
      : new Date(c as string | number);
    if (d && !Number.isNaN(d.getTime())) return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  return null;
}

export function isTaskForDate(item: PlannerItem, dateKey: string) {
  return item.type === 'task' && itemDateKey(item) === dateKey;
}
