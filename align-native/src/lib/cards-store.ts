import { useEffect, useSyncExternalStore } from 'react';
import { whenSignedIn } from '@/lib/firebase';
import { getItem, setItem } from '@/lib/storage';
import { addNetEntry, editAccount, editNetEntry, moneyAccounts, removeNetEntry, type AccountEdit, type AccountBalance, type NetEntry, type CardSummary, type StatementCheck } from '@/lib/gmail-connect';

/**
 * Cards and bank balances, shared by Wallet, the card page and the transaction form's "Paid with".
 * Shows the last known list at once (saved on the device) and refreshes from the server when asked.
 */
export type MoneyAccounts = { cards: CardSummary[]; accounts: AccountBalance[]; checks?: StatementCheck[]; entries?: NetEntry[] };

let data: MoneyAccounts | null = null;
let owner: string | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
export const cardsCacheKey = (phone: string) => `align_money_accounts_${phone}`;
const key = cardsCacheKey;

/** Signed out: drop what's in memory. */
export function forgetCards() {
  owner = null;
  data = null;
  emit();
}

function set(phone: string, next: MoneyAccounts) {
  if (phone !== owner) return;
  // Only a well-formed answer replaces what's shown
  if (!next || !Array.isArray(next.cards) || !Array.isArray(next.accounts)) return;
  data = next;
  emit();
  void setItem(key(phone), JSON.stringify(next));
}

/** Fetches the latest cards and balances (after an edit, or when Wallet opens). */
export function refreshCards(phone: string | null): Promise<void> {
  if (!phone) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = whenSignedIn(() => {
      moneyAccounts()
        .then((d) => set(phone, d))
        .catch(() => { /* offline: keep what we have */ })
        .finally(() => { resolve(); setTimeout(() => stop(), 0); });
    });
  });
}

export function useCards(phone: string | null): MoneyAccounts | null {
  useEffect(() => {
    if (!phone || owner === phone) return;
    owner = phone;
    data = null;
    emit();
    void getItem(key(phone)).then((raw) => {
      if (!raw || data || owner !== phone) return;
      try { data = JSON.parse(raw); emit(); } catch { /* ignore */ }
    });
  }, [phone]);
  return useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    () => (phone && owner === phone ? data : null),
    () => null,
  );
}

/** Changes one account at once on screen (a tick, or typed bank details), then saves it; undone if saving fails. */
export async function changeAccount(phone: string | null, id: string, edit: AccountEdit): Promise<void> {
  if (!phone || phone !== owner || !data) return;
  const before = data;
  set(phone, { ...before, accounts: before.accounts.map((a) => (a.id === id ? { ...a, ...edit } : a)) });
  try {
    await editAccount(id, edit);
  } catch (e) {
    set(phone, before);
    throw e;
  }
}

/** Adds, changes or removes a net worth entry, then shows the saved list. Throws the server's message if it refuses. */
export async function changeEntry(
  phone: string | null,
  op: { add: { name: string; kind: 'asset' | 'liability'; value: number } } | { id: string; edit: Partial<{ name: string; kind: 'asset' | 'liability'; value: number }> } | { remove: string },
): Promise<void> {
  if (!phone) return;
  if ('add' in op) await addNetEntry(op.add);
  else if ('remove' in op) await removeNetEntry(op.remove);
  else await editNetEntry(op.id, op.edit);
  await refreshCards(phone);
}
