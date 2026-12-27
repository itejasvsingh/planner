import { AppState, Platform } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { auth } from '@/lib/firebase';
import { getItem, setItem } from '@/lib/storage';

const API_BASE = Platform.OS === 'web' ? '' : process.env.EXPO_PUBLIC_API_URL || '';
const LAST_AUTO_SYNC = 'align_gmail_last_auto_sync';
const AUTO_SYNC_EVERY_MS = 15 * 60 * 1000;

export type GmailStatus =
  | { connected: false }
  | ({ connected: true; /** The other Gmail, when two are tracked */ second?: MailboxStatus } & MailboxStatus);
export type MailboxStatus = { email: string; status: 'connected' | 'reconnect'; lastSyncAt: number | null; added: number; lastError: string | null };

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await auth.currentUser?.getIdToken();
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `Something went wrong (${res.status}).`);
  return data as T;
}

export const gmailStatus = () => call<GmailStatus>('/api/gmail/status');
export const gmailSyncNow = () => call<{ status: string; added: number; checked: number; message?: string }>('/api/gmail/sync', { method: 'POST' });
export const gmailDisconnect = (which: 'first' | 'second') => call<GmailStatus>('/api/gmail/disconnect', { method: 'POST', body: JSON.stringify({ which }) });

export type BankChoices = { banks: { id: string; name: string }[]; selected: string[] | null; detected: string[] | null; extra: string[] };
export const gmailBanks = () => call<BankChoices>('/api/gmail/banks');
export const gmailDetectBanks = () => call<{ detected: string[] }>('/api/gmail/banks/detect', { method: 'POST' });
export const gmailSaveBanks = (banks: string[], extra: string[]) =>
  call<{ ok: true; banks: string[]; extra: string[]; rereading: boolean }>('/api/gmail/banks', { method: 'POST', body: JSON.stringify({ banks, extra }) });

/**
 * Opens Google's consent screen. On the web the page navigates away and Google sends it back to
 * /settings/gmail?gmail=…; in the app an auth browser opens and closes on the align:// redirect.
 * Returns the outcome in the app, or null on the web (the page reloads). `second`: add another Gmail beside the first.
 */
export async function connectGmail(second = false): Promise<string | null> {
  const returnTo = Platform.OS === 'web' ? 'web' : 'app';
  const { url } = await call<{ url: string }>('/api/gmail/start', { method: 'POST', body: JSON.stringify({ returnTo, second }) });
  if (Platform.OS === 'web') {
    window.location.href = url;
    return null;
  }
  const result = await WebBrowser.openAuthSessionAsync(url, 'align://settings/gmail');
  if (result.type !== 'success') return 'cancelled';
  return new URL(result.url).searchParams.get('gmail') || 'failed';
}

/** When the app opens or comes back to the front, ask the server to check Gmail (at most every 15 minutes). */
export function startGmailAutoSync() {
  const run = async () => {
    if (!auth.currentUser) return;
    const last = Number((await getItem(LAST_AUTO_SYNC)) || 0);
    if (Date.now() - last < AUTO_SYNC_EVERY_MS) return;
    await setItem(LAST_AUTO_SYNC, String(Date.now()));
    try {
      const s = await gmailStatus();
      if (s.connected && (s.status === 'connected' || s.second?.status === 'connected')) await gmailSyncNow();
    } catch { /* offline or not set up; the 15-minute server job still runs */ }
  };
  void run();
  const sub = AppState.addEventListener('change', (state) => state === 'active' && void run());
  return () => sub.remove();
}

export type CardBill = { id: string; issuer: string; issuerName: string; last4: string | null; totalDue: number; minDue: number | null; dueDate: string };
export const gmailBills = () => call<{ reminders: boolean | null; bills: CardBill[] }>('/api/gmail/bills');
export const gmailSetBillReminders = (remind: boolean) =>
  call<{ reminders: boolean; created: number }>('/api/gmail/bills', { method: 'POST', body: JSON.stringify({ remind }) });

export type CardSummary = {
  key: string; issuer: string; issuerName: string; last4: string | null; statementDate: string | null; dueDate: string | null;
  totalDue: number; minDue: number | null; paidSince: number; spentSince: number; outstanding: number;
  status: 'paid' | 'due' | 'overdue'; daysLeft: number | null; manual: boolean; hidden: boolean; /** The user closed it: hidden, no reminders, statements no longer read */ closed?: boolean; edited: boolean; remind: boolean; limit?: number | null;
};
export type CardEdit = {
  name?: string | null; last4?: string | null; hidden?: boolean; closed?: boolean; remind?: boolean | null; forDue?: string | null;
  totalDue?: number | null; minDue?: number | null; dueDate?: string | null; paid?: boolean | null; limit?: number | null;
};
export const editCard = (key: string, edit: CardEdit) => call<{ ok: true }>('/api/money/cards', { method: 'POST', body: JSON.stringify({ key, edit }) });
export const addCard = (edit: CardEdit) => call<{ ok: true; key: string }>('/api/money/cards', { method: 'POST', body: JSON.stringify({ add: edit }) });
export const removeCard = (key: string) => call<{ ok: true }>('/api/money/cards', { method: 'POST', body: JSON.stringify({ remove: key }) });
export type AccountBalance = {
  id: string; bankId: string; bankName: string; last4: string | null; balance: number; at: number;
  /** How many newer transactions were applied on top of the last quoted balance (worked out in the app). */
  applied?: number;
  /** Older cached copies lack these. */
  excluded?: boolean; ifsc?: string | null; accountNumber?: string | null; holder?: string | null; swift?: string | null;
  history?: { d: string; b: number }[];
};
export type AccountEdit = { excluded?: boolean; ifsc?: string | null; accountNumber?: string | null; holder?: string | null; swift?: string | null };
export const editAccount = (id: string, edit: AccountEdit) => call<{ ok: true }>('/api/money/accounts', { method: 'POST', body: JSON.stringify({ id, edit }) });
/** Credit cards (statement, due date, outstanding now) and bank balances, read from bank emails and SMS. */
export type StatementCheck = {
  slot: string; bankName: string; kind: 'account' | 'card'; from: string | null; to: string | null;
  rows: number; added: number; checked: boolean; extras: { title: string; amount: number; date: string }[]; at: number;
  state?: 'ok' | 'needs_password' | 'wrong_password' | 'unreadable'; msgId?: string | null; foundAt?: number | null; line?: string;
};
export type NetEntry = { id: string; name: string; kind: 'asset' | 'liability'; value: number; at?: number };
export const moneyAccounts = () => call<{ cards: CardSummary[]; accounts: AccountBalance[]; checks?: StatementCheck[]; entries?: NetEntry[] }>('/api/money/accounts');
/** Things you add to your net worth by hand (a flat, a loan from a friend). */
export const addNetEntry = (e: { name: string; kind: 'asset' | 'liability'; value: number }) => call<{ ok: true; id: string }>('/api/money/networth', { method: 'POST', body: JSON.stringify({ add: e }) });
export const editNetEntry = (id: string, edit: Partial<{ name: string; kind: 'asset' | 'liability'; value: number }>) => call<{ ok: true }>('/api/money/networth', { method: 'POST', body: JSON.stringify({ id, edit }) });
export const removeNetEntry = (id: string) => call<{ ok: true }>('/api/money/networth', { method: 'POST', body: JSON.stringify({ remove: id }) });

export type StatementKind = 'account' | 'card';
/** Statements found in Gmail for one bank and kind (bank account / credit card). */
export type StatementGroup = {
  bankId: string; bankName: string; kind: StatementKind; count: number; latest: number;
  locked: boolean | null; hasPassword: boolean; wrongPassword: boolean; selected: boolean; /** The saved password opened a statement */ verified?: boolean; /** The latest one opened but couldn't be read */ unreadable?: boolean;
  /** Passwords made from your saved details: one opened it, none did, or they're being tried (null: not tried) */ guess?: 'opened' | 'missed' | 'trying' | null;
  /** What this bank usually uses, when Align can't make it */ needs?: 'customer_id' | 'mobile' | null;
};
import type { StatementRecord } from '@/lib/statement-summary';
export type StatementLists = { accounts: StatementGroup[]; cards: StatementGroup[]; searched: boolean; /** Details to make passwords from are saved */ hasHints?: boolean; /** Statements waiting to be read */ left?: number; /** How far back statements are read */ months?: number; /** Banks whose cards are all closed */ closedCards?: { bankId: string; bankName: string }[]; /** Generator tracking metadata from the last Gmail sync */ statementGeneratorLast?: { used: boolean; triedCount: number; result: 'unlocked' | 'missed' | 'not_needed'; at?: number; };
  /** When Gmail was last searched for statements */ searchedAt?: number | null;
  /** Statements Align opened in the window */ read?: StatementRecord[];
};
/** Statements found so far, as two lists, and whether each bank's need a password. */
export const gmailStatements = () => call<StatementLists>('/api/gmail/statements');
/** Saves a bank's statement PDF password (kept encrypted on the server, never shown again); null removes it. */
export const gmailSetStatementPassword = (bank: string, kind: StatementKind, password: string | null) =>
  call<{ ok: true; hasPassword: boolean; verified?: boolean }>('/api/gmail/statements', { method: 'POST', body: JSON.stringify({ bank, kind, password }) });

/** Every credit card from this bank is closed (or open again): its statements and bills aren't read. */
export const gmailCloseBankCards = (bankId: string, closed: boolean) =>
  call<{ ok: true }>('/api/gmail/statements', { method: 'POST', body: JSON.stringify({ closeCards: bankId, closed }) });

/** How far back statements are read: 3 (default), 6 or 12 months. */
export const gmailSetStatementMonths = (months: 3 | 6 | 12) =>
  call<{ ok: true; months: number }>('/api/gmail/statements', { method: 'POST', body: JSON.stringify({ months }) });

/** Reads new statement PDFs now, then checks the chosen window (last 3 months by default) for passwords. */
export const gmailFindStatements = () =>
  call<StatementLists & { status: 'ok' | 'not_connected' | 'reconnect'; reading?: boolean }>('/api/gmail/statements/find', { method: 'POST' });

export type StatementHintStatus = {
  hasHints: boolean;
  fields: {
    fullName: boolean;
    dob: boolean;
    pan: boolean;
  };
  lastGeneratorRun?: {
    used: boolean;
    triedCount: number;
    result: 'unlocked' | 'missed' | 'not_needed';
    at?: number;
    preview?: {
      fullName?: string;
      dob?: string;
      pan?: string;
    };
  };
};

export type StatementHintInput = {
  fullName?: string | null;
  dob?: string | null;
  pan?: string | null;
  clear?: boolean;
};

export const gmailStatementHints = () =>
  call<StatementHintStatus>('/api/gmail/statements/hints');

export const gmailSaveStatementHints = (payload: StatementHintInput) =>
  call<StatementHintStatus>('/api/gmail/statements/hints', {
    method: 'POST',
    body: JSON.stringify(payload),
  });

/** Reads the statements the last check didn't get to. */
export const gmailReadMore = () => call<{ ok: true }>('/api/gmail/statements', { method: 'POST', body: JSON.stringify({ more: true }) });

/** Tries every locked statement again with the details already saved. */
export const gmailRetryStatements = () =>
  call<StatementHintStatus>('/api/gmail/statements/hints', { method: 'POST', body: JSON.stringify({ retry: true }) });

export const gmailClearStatementHints = () =>
  gmailSaveStatementHints({ clear: true });

/** An account whose alerts never quote a balance: type the balance in once; later transactions move it. */
export const setAccountBalance = (bankId: string, last4: string, balance: number) =>
  call<{ ok: true }>('/api/money/accounts', { method: 'POST', body: JSON.stringify({ setBalance: { bankId, last4, balance } }) });
