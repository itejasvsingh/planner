import type { AccountBalance, CardSummary } from '@/lib/gmail-connect';
import { bankAmount } from './typed-match';

/**
 * Bank balances and card amounts owed, brought up to date: the server holds the last balance an alert quoted, and
 * anything recorded since then (by the item's date and time) is applied on top. One place, so the Cards page and the
 * Money overview always show the same total.
 */
type Item = { type?: string; cardLast4?: string | null; accountLast4?: string | null; date?: string | null; time?: string | null; amount?: number | string | null; split?: { total?: number; paidBy?: string } | null; source?: string; autoDetected?: boolean };

type Named = { last4?: string | null; bankName?: string; issuerName?: string; name?: string };
// An account is matched by its digits, or its bank when an alert gave none
const accountId = (x: Named) => x.last4 || x.bankName || x.name;
const r2 = (n: number) => Math.round(n * 100) / 100;
const dayKey = (ms: number) => new Date(ms + 5.5 * 3600_000).toISOString().slice(0, 10);

/** The day a card's new spends start: its statement date, as the server works it out (lib/moneyAccounts.ts cardSummaries). */
function spendsCountFrom(card: Pick<CardSummary, 'statementDate' | 'dueDate'>, now = Date.now()): string {
  if (card.statementDate) return card.statementDate;
  if (card.dueDate) return dayKey(Date.parse(`${card.dueDate}T00:00:00Z`) - 20 * 86400_000);
  return dayKey(now - 30 * 86400_000);
}

function stamp(item: Item): number | null {
  if (!item.date) return null;
  const d = new Date(item.date);
  if (Number.isNaN(d.getTime())) return null;
  const m = item.time ? /^(\d{2}):(\d{2})$/.exec(item.time) : null;
  if (m) d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  return d.getTime();
}

export function adjustBalances(baseAccounts: AccountBalance[], baseCards: CardSummary[], items: Item[]) {
  const accounts = baseAccounts.map(a => ({ ...a, applied: 0 }));
  const cards = baseCards.map(c => ({ ...c }));
  for (const item of items) {
    // A bank alert is stored under accountLast4, a card spend under cardLast4; "Paid with" can name either in cardLast4
    const ref = item.accountLast4 || item.cardLast4;
    if (!ref && !item.cardLast4) continue;
    const ts = stamp(item);
    if (ts === null) continue;
    const amt = bankAmount(item);
    const acc = accounts.find(a => accountId(a) === item.accountLast4 || accountId(a) === item.cardLast4);
    if (acc && ts > acc.at) {
      // Money out of the account: spends and transfers; money in: income and deposits
      if (item.type === 'expense' || item.type === 'transfer') { acc.balance -= amt; acc.applied += 1; }
      if (item.type === 'income' || item.type === 'deposit') { acc.balance += amt; acc.applied += 1; }
    }
  }
  // Card: what's unpaid on the statement plus every spend since it (less refunds), added up afresh from the live items.
  // The server's `outstanding` already contains the spends it knew of (`spentSince`), so they are never added on top.
  if (items.length) {
    for (const card of cards) {
      if (!card.last4) continue;
      const since = spendsCountFrom(card);
      let spent = 0;
      for (const item of items) {
        if (item.cardLast4 !== card.last4 || !item.date || item.date < since) continue;
        const amt = bankAmount(item);
        if (item.type === 'expense') spent += amt;
        else if (item.type === 'income') spent -= amt;
      }
      const unpaid = Math.max(0, (card.outstanding || 0) - (card.spentSince || 0));
      card.spentSince = r2(Math.max(0, spent));
      card.outstanding = r2(unpaid + card.spentSince);
    }
  }
  // Accounts the user unticked stay listed but are left out of the total (and so of net worth)
  const totalBalance = accounts.reduce((t, a) => t + (a.excluded ? 0 : a.balance), 0);
  const netWorth = totalBalance - cards.reduce((t, c) => t + (c.outstanding || 0), 0);
  return { accounts, cards, totalBalance, netWorth };
}

/** Every transaction recorded against one account (by its account number, or "Paid with"), newest first. */
export function transactionsForAccount<T extends Item>(account: Named, items: T[]): T[] {
  const id = accountId(account);
  return items
    .filter(i => (i.accountLast4 === id || i.cardLast4 === id) && (i.type === 'expense' || i.type === 'income' || i.type === 'deposit' || i.type === 'transfer'))
    .sort((a, b) => (stamp(b) ?? 0) - (stamp(a) ?? 0));
}

/** The newest few items recorded against one account. */
export function recentForAccount<T extends Item>(account: Named, items: T[], n = 3): T[] {
  return transactionsForAccount(account, items).slice(0, n);
}

/**
 * Total across the ticked accounts, one point a day, oldest first. Each account carries its last known balance forward
 * between its own points (and before its first one, so a newly seen account doesn't make a false jump), and the line
 * ends today at the current adjusted total. Fewer than two points when there's no history yet.
 */
export function totalSeries(
  accounts: { balance: number; excluded?: boolean; history?: { d: string; b: number }[] }[],
  todayKey: string,
): { d: string; b: number }[] {
  const used = accounts.filter(a => !a.excluded && Array.isArray(a.history) && a.history.length > 0);
  const days = [...new Set(used.flatMap(a => (a.history || []).map(h => h.d)))].filter(d => d <= todayKey).sort();
  if (!days.length) return [];
  const out = days.map(d => ({
    d,
    b: used.reduce((sum, a) => {
      const h = a.history as { d: string; b: number }[];
      let v = h[0].b;
      for (const p of h) { if (p.d <= d) v = p.b; else break; }
      return sum + v;
    }, 0),
  }));
  // Accounts with no history yet still count in today's total
  const total = accounts.reduce((t, a) => t + (a.excluded ? 0 : a.balance), 0);
  if (out[out.length - 1].d === todayKey) out[out.length - 1].b = total;
  else out.push({ d: todayKey, b: total });
  return out;
}
