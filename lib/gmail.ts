import { randomBytes } from 'node:crypto';
import { db, FieldValue } from './firebase';
import { open, seal } from './secretBox';
import { BANKS, normalizeSender, sendersFor } from './bankSenders';
import { bankQuery, billQuery, messageText, pdfAttachments, statementPdfQuery, type GmailMessage } from './gmailMessage';
import { isLockedPdf, readStatement } from './statementFile';
import { breakdownFromText, kindFromPdf } from './statementParse';
import { importStatementRows, passwordVersion, statementKind, statementMonthsOf, statementSince, statementSlot, type StatementPassword, type StatementState } from './statementAuto';
import { buildStatementPasswordCandidates, GUESS_VERSION, type StatementPasswordHints } from './statementPasswordCandidates';
import { isAdEmail, isCardPaymentReceived, isForeignSpend, parseBankEmail, parseCardBill, readBankEmail } from './emailAlert';
import { bankForSender, ensureBillTask, markBillsPaid, saveBill } from './cardBills';
import { investQuery, parseInvestment } from './investParse';
import { recordInvestment } from './investTrack';
import { accountLast4, availableBalance, cardPaymentAmount, creditCardOf } from './accountParse';
import { isClosedCard, recordCardPayment, saveBalance, saveStatementRecord, openedStatementIds, statementRecords, unreadStatementIds } from './moneyAccounts';
import { logMessage } from './messageLog';
import { istParts, plausibleDate, recordTransaction, transactionDocId } from './recordTransaction';
import { saveUnparsed } from './unparsed';
import { looksLikeTransaction } from './unparsedText';

/**
 * Connected Gmail (read-only). The user grants access once; Align keeps the refresh token encrypted in
 * `gmail_links/<phone>` (server-only) and reads only emails from bank senders, turning alerts into
 * transactions. Email content is not stored and never goes to AI (see /privacy).
 */

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const REDIRECT_URI = process.env.GMAIL_REDIRECT_URI || 'https://alignplanner.vercel.app/api/gmail/callback';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';

const STATE_TTL_MS = 10 * 60 * 1000;
const BACKFILL_DAYS = 90;
const OVERLAP_SEC = 2 * 24 * 3600; // re-read the last two days each run; recording is idempotent
// Google projects created after May 2026 get 6,000 Gmail quota units per user per minute, and reading a
// message costs 20 (Google also throttles below that in practice). One read about every half second is
// ~2,400 units a minute; a long backfill continues over the next checks.
const MAX_MESSAGES_PER_RUN = 80;
/** Kept in every check for card bills and statement PDFs (emails, and time before the deadline). */
const STATEMENT_RESERVE = 12;
const STATEMENT_TIME = 25_000;
const READ_WIDTH = 1;
const READ_PAUSE_MS = 450;
// Checks for one user don't overlap (app open, "Check now" and the 15-minute job share the quota).
const RUN_LOCK_MS = 90 * 1000;
const DAY_MS = 86400000;

const links = () => db.collection('gmail_links');

/**
 * Up to two mailboxes a person. The first is gmail_links/<phone>, which also holds everything they share (banks chosen,
 * statement passwords and lists, closed cards, reminders); the second is gmail_links/<phone>/mailboxes/second with only
 * its own key and reading progress (MAILBOX_FIELDS). `hasSecond` on the first says there is one.
 */
export type Mailbox = 1 | 2;
const boxRef = (phone: string, box: Mailbox) => (box === 2 ? links().doc(phone).collection('mailboxes').doc('second') : links().doc(phone));
const MAILBOX_FIELDS = ['email', 'token', 'status', 'connectedAt', 'lastSyncAt', 'syncedThrough', 'added', 'lastError', 'parserVersion', 'backfillFrom', 'backfillUntil', 'syncingSince',
  'billMsgIds', 'investMsgIds', 'statementMsgIds', 'statementBillIds6', 'statementTried', 'statementGuessVersion', 'statementReaderVersion', 'statementErrors', 'statementsLeft'];
const isMailboxField = (key: string) => MAILBOX_FIELDS.includes(key.split('.')[0]);
const only = (data: Record<string, any>, keep: (key: string) => boolean) => Object.fromEntries(Object.entries(data).filter(([k]) => keep(k)));

/** Access keys for the mailboxes that can be read now; one whose access was withdrawn is marked for reconnecting. */
async function openMailboxes(phone: string, link: Record<string, any>): Promise<{ box: Mailbox; token: string }[]> {
  const second = link.hasSecond ? (await boxRef(phone, 2).get()).data() : null;
  const out: { box: Mailbox; token: string }[] = [];
  for (const [box, data] of [[1, link], [2, second]] as [Mailbox, Record<string, any> | null][]) {
    if (!data || data.status !== 'connected') continue;
    const token = await accessToken(open(data.token));
    if (token === 'revoked') await boxRef(phone, box).update({ status: 'reconnect', lastError: 'Gmail access was removed. Connect Gmail again.' });
    else out.push({ box, token });
  }
  return out;
}

/** Statements that stayed locked are tried again at the next check (new details or a new password). */
export async function retryLockedStatements(phone: string) {
  await links().doc(phone).update({ statementTried: FieldValue.delete(), statementRetryAt: Date.now() });
  await boxRef(phone, 2).update({ statementTried: FieldValue.delete() }).catch(() => { /* no second mailbox */ });
}
const states = () => db.collection('gmail_oauth_states');

export type ReturnTo = 'web' | 'app';

// Pasted values often carry spaces, line breaks or quotes, which Google reports as "OAuth client was not found".
const cleanEnv = (v?: string) => String(v || '').trim().replace(/^["']|["']$/g, '').trim();

export class GmailConfigError extends Error {}

export function oauthClient() {
  const id = cleanEnv(process.env.GOOGLE_OAUTH_CLIENT_ID);
  const secret = cleanEnv(process.env.GOOGLE_OAUTH_CLIENT_SECRET);
  if (!id || !secret) throw new GmailConfigError('Gmail sign-in is not set up yet (GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET).');
  if (!/^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(id)) {
    throw new GmailConfigError('GOOGLE_OAUTH_CLIENT_ID in Vercel doesn’t look like a Google client ID (it should end in .apps.googleusercontent.com).');
  }
  return { id, secret };
}

/** Google's consent page for this user; `state` ties the answer back to their number. `second`: adding another Gmail. */
export async function startConnect(phone: string, returnTo: ReturnTo, second = false): Promise<string> {
  const { id } = oauthClient();
  const state = randomBytes(24).toString('base64url');
  await states().doc(state).set({ phone, returnTo, second, expiresAt: Date.now() + STATE_TTL_MS });
  const params = new URLSearchParams({
    client_id: id,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: `openid email ${GMAIL_SCOPE}`,
    access_type: 'offline',
    prompt: second ? 'select_account consent' : 'consent',
    include_granted_scopes: 'true',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

export type ConnectResult = { returnTo: ReturnTo; result: 'connected' | 'missing_scope' | 'expired' | 'failed' | 'same_email'; phone?: string };

/** Google's redirect back: swap the code for tokens and keep the refresh token, encrypted. */
export async function finishConnect(code: string, state: string): Promise<ConnectResult> {
  const ref = states().doc(state || 'none');
  const snap = await ref.get();
  const data = snap.data();
  if (!snap.exists || !data) return { returnTo: 'web', result: 'expired' };
  await ref.delete();
  const returnTo: ReturnTo = data.returnTo === 'app' ? 'app' : 'web';
  const phone = String(data.phone);
  if (Date.now() > Number(data.expiresAt) || !code) return { returnTo, result: 'expired', phone };

  const { id, secret } = oauthClient();
  const res = await fetch(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: id, client_secret: secret, redirect_uri: REDIRECT_URI, grant_type: 'authorization_code' }),
  });
  const tok = (await res.json().catch(() => ({}))) as Record<string, string>;
  if (!res.ok || !tok.refresh_token) {
    console.warn('Gmail connect: token exchange failed', res.status, tok.error);
    return { returnTo, result: 'failed', phone };
  }
  // Google lets people untick the Gmail box on the consent screen.
  if (!String(tok.scope || '').split(' ').includes(GMAIL_SCOPE)) {
    await revoke(tok.refresh_token);
    return { returnTo, result: 'missing_scope', phone };
  }
  let email = '';
  try {
    email = JSON.parse(Buffer.from(String(tok.id_token).split('.')[1], 'base64url').toString('utf8')).email || '';
  } catch { /* the email is only shown in Settings */ }

  const first = (await links().doc(phone).get()).data();
  const other = first?.hasSecond ? (await boxRef(phone, 2).get()).data() : undefined;
  // The same Gmail again only renews its key; "add another" with the one already here adds nothing
  const box: Mailbox = first && email && first.email === email ? 1 : other && email && other.email === email ? 2 : first && data.second ? 2 : 1;
  const before = box === 2 ? other : first;
  const renewing = !!before && !!email && before.email === email;
  const mailbox = { email, token: seal(tok.refresh_token), status: 'connected', connectedAt: FieldValue.serverTimestamp(), lastError: null, syncingSince: null };
  // A key replaced by one for another Gmail is handed back. (Revoking an old key of the same Gmail would end the new one too.)
  if (before?.token && !renewing) {
    try { await revoke(open(before.token)); } catch { /* a key that can't be opened can't be used either */ }
  }
  if (renewing) {
    await boxRef(phone, box).update(mailbox);
  } else {
    // A different Gmail starts reading from the beginning; what the two share (banks, passwords, cards) stays
    const fresh = Object.fromEntries(MAILBOX_FIELDS.map((k) => [k, FieldValue.delete()]));
    await boxRef(phone, box).set({ ...fresh, ...mailbox, lastSyncAt: null, syncedThrough: null, added: 0,
      // Statements listed from the Gmail it replaces aren't in this one
      ...(box === 1 && first ? { statementIndex: ((first.statementIndex || []) as FoundStatement[]).filter((x) => x.box === 2) } : {}),
    }, { merge: true });
    if (box === 2) await links().doc(phone).update({ hasSecond: true });
  }
  return { returnTo, result: renewing && data.second ? 'same_email' : 'connected', phone };
}

async function revoke(refreshToken: string) {
  await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(refreshToken)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  }).catch(() => {});
}

/** Revokes and forgets one mailbox, or everything. Disconnecting the first of two leaves the second in its place. */
export async function disconnect(phone: string, which: 'first' | 'second' | 'all' = 'all') {
  const main = links().doc(phone);
  const link = (await main.get()).data();
  if (!link) return;
  const second = link.hasSecond ? (await boxRef(phone, 2).get()).data() : undefined;
  const handBack = async (x?: Record<string, any>) => {
    try { if (x?.token) await revoke(open(x.token)); } catch { /* still delete our copy */ }
  };
  if (which !== 'second') await handBack(link);
  if (which !== 'first') await handBack(second);

  if (!second || which === 'all') {
    if (which === 'second') return;
    if (second) await boxRef(phone, 2).delete();
    await main.delete();
    return;
  }
  // Statements found in the mailbox that's leaving go from the list; the rest belong to the one that stays
  const leaving = which === 'first' ? 1 : 2;
  const statementIndex = ((link.statementIndex || []) as FoundStatement[]).filter((x) => (x.box || 1) !== leaving).map(({ box: _box, ...x }) => x);
  const patch: Record<string, unknown> = { hasSecond: FieldValue.delete(), statementIndex };
  if (which === 'first') for (const k of MAILBOX_FIELDS) patch[k] = second[k] === undefined ? FieldValue.delete() : second[k];
  await main.update(patch);
  await boxRef(phone, 2).delete();
}

const statusOf = (d: Record<string, any>) => ({
  email: String(d.email || ''),
  status: d.status === 'reconnect' ? ('reconnect' as const) : ('connected' as const),
  lastSyncAt: typeof d.lastSyncAt === 'number' ? d.lastSyncAt : null,
  added: Number(d.added || 0),
  lastError: d.lastError ? String(d.lastError) : null,
});

export async function linkStatus(phone: string) {
  const d = (await links().doc(phone).get()).data();
  if (!d) return { connected: false as const };
  const second = d.hasSecond ? (await boxRef(phone, 2).get()).data() : undefined;
  return { connected: true as const, ...statusOf(d), ...(second ? { second: statusOf(second) } : {}) };
}

async function accessToken(refreshToken: string): Promise<string | 'revoked'> {
  const { id, secret } = oauthClient();
  const res = await fetch(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ refresh_token: refreshToken, client_id: id, client_secret: secret, grant_type: 'refresh_token' }),
  });
  const tok = (await res.json().catch(() => ({}))) as Record<string, string>;
  if (tok.error === 'invalid_grant') return 'revoked';
  if (!res.ok || !tok.access_token) throw new Error(`Google token refresh failed (${res.status} ${tok.error || ''})`);
  return tok.access_token;
}

/** Gmail asked us to slow down (it answers 429, or 403 with a quota/rate reason). */
export class GmailThrottled extends Error {}

async function gmail<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`${GMAIL_API}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const detail = ((await res.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message || '';
    if (res.status === 429 || (res.status === 403 && /quota|rate ?limit|too many/i.test(detail))) throw new GmailThrottled(detail);
    throw new Error(`Gmail API ${res.status}: ${detail}`.slice(0, 300));
  }
  return (await res.json()) as T;
}

/**
 * Runs `fn` over `items` in order, `width` at a time with a pause between calls, stopping early once
 * `deadline` passes or Gmail asks to slow down. Returns how many items were completed, in order: items
 * after the first unfinished one are not counted even if they ran.
 */
async function pool<T>(items: T[], width: number, deadline: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  let stop = false;
  const ok = new Array<boolean>(items.length).fill(false);
  const worker = async () => {
    while (!stop && next < items.length && Date.now() < deadline) {
      const i = next++;
      try {
        await fn(items[i]);
        ok[i] = true;
      } catch (e) {
        if (e instanceof GmailThrottled) stop = true;
        else throw e;
      }
      await new Promise((r) => setTimeout(r, READ_PAUSE_MS));
    }
  };
  await Promise.all(Array.from({ length: width }, worker));
  const done = ok.indexOf(false);
  return { done: done === -1 ? items.length : done, throttled: stop };
}

export type SyncResult = { status: 'ok' | 'reconnect' | 'not_connected' | 'error'; added: number; checked: number; bills?: number; message?: string; /** Another check was already running, so this one did nothing */ busy?: boolean };

/** What the user (the app's owner, for setup problems) can do about a failed check. */
export function explain(message: string) {
  if (/has not been used|is disabled|SERVICE_DISABLED|accessNotConfigured/i.test(message)) {
    return 'The Gmail API is switched off for Align. In Google Cloud (planner-app): APIs & Services → Library → Gmail API → Enable, then tap Check now.';
  }
  if (/quota|rate ?limit/i.test(message)) return 'Gmail asked Align to slow down. The next check (within 15 minutes) continues.';
  if (/insufficient|PERMISSION_DENIED|403/i.test(message) && /Gmail API/.test(message)) {
    const google = message.replace(/^Gmail API \d+:\s*/, '').slice(0, 160);
    return `Google didn’t give Align permission to read Gmail. Disconnect, then connect again and leave the Gmail box ticked. (Google says: ${google || 'permission denied'})`;
  }
  if (/token refresh failed/i.test(message)) return 'Google refused Align’s access key. Disconnect and connect Gmail again.';
  if (/requires an index|FAILED_PRECONDITION/i.test(message)) return 'Align’s database needs a setup change before it can save Gmail transactions.';
  return `Could not check Gmail just now (${message.slice(0, 120)}). It will try again shortly.`;
}

/**
 * "Refresh balances": looks through the last 60 days of every known bank's emails for ones that quote a balance
 * and keeps the latest per account (only the number; nothing else is recorded). Newest first, so it can stop early.
 */
export async function refreshBalances(phone: string, deadline: number): Promise<{ status: 'ok' | 'not_connected' | 'reconnect'; checked: number; found: number }> {
  const link = (await links().doc(phone).get()).data();
  if (!link) return { status: 'not_connected', checked: 0, found: 0 };
  const boxes = await openMailboxes(phone, link);
  if (!boxes.length) return { status: 'reconnect', checked: 0, found: 0 };
  const senders = sendersFor(null, link.extraSenders);
  const after = (Date.now() - 60 * DAY_MS) / 1000;
  const q = `from:(${senders.join(' OR ')}) {"available balance" "avl bal" "avl. bal" "available bal" "account balance" "closing balance"} after:${Math.floor(after)} -in:spam -in:trash`;
  let found = 0;
  let checked = 0;
  for (const [i, { token }] of boxes.entries()) {
    const seen = new Set<string>(); // per mailbox; saveBalance keeps the newer of two
    const until = Date.now() + (deadline - Date.now()) / (boxes.length - i);
    const ids = ((await gmail<{ messages?: { id: string }[] }>(token, `/messages?q=${encodeURIComponent(q)}&maxResults=100&fields=messages(id)`)).messages || []).map((m) => m.id);
    const result = await pool(ids, READ_WIDTH, until, async (id) => {
      const msg = await gmail<GmailMessage>(token, `/messages/${id}?format=full`);
      const { text, from } = messageText(msg);
      const bank = bankForSender(from);
      const bal = availableBalance(text);
      if (!bank || !bal) return;
      const key = `${bank.id}_${bal.last4 || ''}`;
      if (seen.has(key)) return; // newest first: the first one per account is the latest
      seen.add(key);
      await saveBalance(phone, { bankId: bank.id, bankName: bank.name, last4: bal.last4, balance: bal.balance, at: Number(msg.internalDate || Date.now()) });
      found++;
    });
    checked += result.done;
  }
  return { status: 'ok', checked, found };
}

/** Bump when statement reading improves: every statement in the window is read again (rows already saved are recognised). */
const READER_VERSION = 2;

/** Bump when alert parsing improves: the next check re-reads the last 90 days once (recording is idempotent). */
const PARSER_VERSION = 4;

/**
 * Reads bank alert emails for one user and records their transactions, within Gmail's per-minute quota:
 * 1. new emails since the last check (oldest first), every time;
 * 2. the 90-day history, newest first, so recent transactions appear at once; it continues over the next
 *    checks until it reaches 90 days back.
 * Progress only moves past an unbroken run of emails that were read, so a check cut short (deadline or
 * Gmail asking to slow down) loses nothing.
 */
/**
 * `opts.statements`: how many statement PDFs to open this time (2 by default). `opts.retry`: also the ones that
 * couldn't be read before. `opts.only`: nothing but statements, for
 * someone waiting for theirs: reading alerts first takes most of the time (all of it while the history is being read).
 */
export async function syncGmail(phone: string, deadline: number, opts: { statements?: number; only?: 'statements'; retry?: boolean } = {}): Promise<SyncResult> {
  const link = (await links().doc(phone).get()).data();
  if (!link?.hasSecond) return syncMailbox(phone, 1, deadline, opts);
  // Two mailboxes share the time; the one checked longer ago goes first, so neither is starved
  const second = (await boxRef(phone, 2).get()).data();
  const order: Mailbox[] = Number(second?.lastSyncAt || 0) < Number(link.lastSyncAt || 0) ? [2, 1] : [1, 2];
  const results: SyncResult[] = [];
  for (const [i, box] of order.entries()) results.push(await syncMailbox(phone, box, i === 0 ? Date.now() + (deadline - Date.now()) * 0.55 : deadline, opts));
  // One mailbox that needs attention doesn't hide that the other was read; its own status says so in Settings
  const best = results.find((x) => x.status === 'ok') || results[0];
  const messages = [...new Set(results.map((x) => x.message).filter(Boolean))];
  return {
    status: best.status, added: results.reduce((n, x) => n + x.added, 0), checked: results.reduce((n, x) => n + x.checked, 0),
    bills: results.reduce((n, x) => n + (x.bills || 0), 0), ...(messages.length ? { message: messages.join(' ') } : {}), ...(results.some((x) => x.busy) ? { busy: true } : {}),
  };
}

async function syncMailbox(phone: string, box: Mailbox, deadline: number, opts: { statements?: number; only?: 'statements'; retry?: boolean }): Promise<SyncResult> {
  const runStart = Date.now();
  const ref = boxRef(phone, box);
  const main = links().doc(phone);
  const shared = box === 2 ? only((await main.get()).data() || {}, (k) => !isMailboxField(k)) : {};
  const claim = await db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    const link = snap.data();
    if (!snap.exists || !link) return { state: 'not_connected' as const };
    if (link.status !== 'connected') return { state: 'reconnect' as const };
    if (Number(link.syncingSince || 0) > runStart - RUN_LOCK_MS) return { state: 'busy' as const };
    const patch: Record<string, unknown> = { syncingSince: runStart };
    if (link.parserVersion !== PARSER_VERSION) {
      // First check, or parsing improved: (re)read the last 90 days, newest first.
      patch.parserVersion = PARSER_VERSION;
      patch.syncedThrough = link.syncedThrough || runStart;
      // The "new emails" pass covers the last two days before the cursor; history covers the rest.
      // Same whole second the "new" pass starts from (Gmail: after: is inclusive, before: exclusive).
      patch.backfillUntil = (Math.floor(Number(link.syncedThrough || runStart) / 1000) - OVERLAP_SEC) * 1000;
      patch.backfillFrom = runStart - BACKFILL_DAYS * DAY_MS;
    }
    t.update(ref, patch);
    return { state: 'go' as const, link: { ...shared, ...link, ...patch } };
  });
  if (claim.state === 'not_connected' || claim.state === 'reconnect') return { status: claim.state, added: 0, checked: 0 };
  if (claim.state === 'busy') return { status: 'ok', busy: true, added: 0, checked: 0, message: 'Already checking Gmail. New transactions will appear in a minute.' };
  const link = claim.link as Record<string, any>;

  try {
    const token = await accessToken(open(link.token));
    if (token === 'revoked') {
      await ref.update({ status: 'reconnect', lastError: 'Gmail access was removed. Connect Gmail again.', syncingSince: null });
      return { status: 'reconnect', added: 0, checked: 0 };
    }

    let budget = MAX_MESSAGES_PER_RUN;
    let added = 0;
    let billsFound = 0;
    const readIds = new Set<string>();
    const withPdf = new Map<string, GmailMessage>();
    const todayKey = istParts(Date.now()).date;

    /** A bill or statement email: keep it, and make its reminder task if the user said yes. */
    const takeBill = async (text: string, from: string, at?: number) => {
      const bill = parseCardBill(text);
      if (!bill) return false;
      // A card the user closed: its bills aren't kept
      const issuer = bankForSender(from)?.id || from.split('@').pop() || 'card';
      if (isClosedCard(link, issuer, bill.last4)) return true;
      const stored = await saveBill(phone, bill, from, at);
      billsFound++;
      if (link.billReminders === true && stored.dueDate >= todayKey) await ensureBillTask(phone, stored);
      return true;
    };
    let checked = 0;
    let throttled = false;

    /** `max`: at most this many emails; `until`: stop by then (alerts leave room for bills and statements). */
    const read = async (ids: string[], lim: { max?: number; until?: number } = {}) => {
      const batch = ids.slice(0, Math.min(budget, lim.max ?? budget));
      const dates = new Array<number>(batch.length).fill(0);
      const result = await pool(batch, READ_WIDTH, lim.until ?? deadline, async (id) => {
        const msg = await gmail<GmailMessage>(token, `/messages/${id}?format=full`);
        const at = Number(msg.internalDate || Date.now());
        dates[batch.indexOf(id)] = at;
        readIds.add(id);
        // Statements are opened in step 4: keep emails with a PDF so they aren't downloaded twice
        if (pdfAttachments(msg).length) withPdf.set(id, msg);
        const { text, from } = messageText(msg);
        // Paying the card bill isn't income (the card spends were already counted): close the reminder instead.
        const bank = bankForSender(from);
        if (isCardPaymentReceived(text)) {
          if (bank) {
            await markBillsPaid(phone, bank.id);
            const paid = cardPaymentAmount(text);
            if (paid) await recordCardPayment(phone, bank.id, paid, at);
          }
          return;
        }
        // The balance an alert quotes, kept as the account's latest balance (only the number)
        const bal = availableBalance(text);
        if (bal && bank) await saveBalance(phone, { bankId: bank.id, bankName: bank.name, last4: bal.last4, balance: bal.balance, at });
        const tx = parseBankEmail(text);
        if (!tx) {
          const wasBill = await takeBill(text, from, at);
          // Marketing that would have been counted: listed in the message log (name and amount only, never its text)
          if (!wasBill && isAdEmail(text)) {
            const wouldBe = readBankEmail(text);
            if (wouldBe) await logMessage(phone, { key: `gmail:${id}`, source: 'gmail', outcome: 'ad', at, tx: wouldBe, itemId: transactionDocId(phone, wouldBe, `gmail:${id}`), bank }).catch(() => {});
            return;
          }
          // A bank email that reads like a payment but wasn't understood: listed (bank and day only, never its text)
          if (!wasBill && bank && (isForeignSpend(text) || looksLikeTransaction(text))) await saveUnparsed(phone, { source: 'email', bank: bank.name, at }).catch(() => {});
          return;
        }
        const arrived = istParts(at);
        const outcome = await recordTransaction(phone, tx, { source: 'gmail', dedupText: `gmail:${id}`, mailbox: box, date: plausibleDate(tx.date, arrived.date), time: arrived.time, card: creditCardOf(text), account: accountLast4(text), bank: bankForSender(from) ? { id: bankForSender(from)!.id, name: bankForSender(from)!.name } : null, text });
        if (outcome === 'added') added++;
        await logMessage(phone, { key: `gmail:${id}`, source: 'gmail', outcome, at, tx, itemId: transactionDocId(phone, tx, `gmail:${id}`), bank }).catch(() => {});
      });
      budget -= result.done;
      checked += result.done;
      throttled = throttled || result.throttled;
      return { done: result.done, all: result.done === ids.length, dates: dates.slice(0, result.done) };
    };

    const list = async (q: string, max: number) => {
      const ids: string[] = [];
      let pageToken: string | undefined;
      do {
        const page = await gmail<{ messages?: { id: string }[]; nextPageToken?: string }>(
          token,
          `/messages?q=${encodeURIComponent(q)}&maxResults=100${pageToken ? `&pageToken=${pageToken}` : ''}`,
        );
        ids.push(...(page.messages || []).map((m) => m.id));
        pageToken = page.nextPageToken;
      } while (pageToken && ids.length < max);
      return { ids, complete: !pageToken };
    };

    const patch: Record<string, unknown> = {};
    // Only the banks and cards this person chose (all of them until they choose)
    const senders = sendersFor(link.banks, link.extraSenders);
    // Statements and bills come from every bank and card company Align knows, ticked or not (alerts stay ticked-only)
    const statementSenders = sendersFor(null, link.extraSenders);
    // Only the last 3 months of statements, unless the user asked for more
    const statementAfter = statementSince(statementMonthsOf(link)) / 1000;

    // Time kept for bills and statements: 25 s, or 40% of a shorter check
    const alertsUntil = deadline - Math.min(STATEMENT_TIME, (deadline - Date.now()) * 0.4);

    let backfillUntil: number | null = link.backfillUntil ? Number(link.backfillUntil) : null;
    if (!opts.only) {
    // 1. New since the last check, oldest first.
    const fresh = await list(bankQuery(senders, { after: Number(link.syncedThrough) / 1000 - OVERLAP_SEC }), 1000);
    const forward = await read(fresh.ids.reverse(), { max: budget - STATEMENT_RESERVE, until: alertsUntil });
    patch.syncedThrough = forward.all && fresh.complete ? runStart : Math.max(Number(link.syncedThrough), ...forward.dates);

    // 2. History, newest first.
    // Older alerts never use the room kept for bills and statements, or they'd wait until the whole history is read
    if (backfillUntil && budget > STATEMENT_RESERVE && !throttled && Date.now() < alertsUntil) {
      const old = await list(bankQuery(senders, { after: Number(link.backfillFrom) / 1000, before: backfillUntil / 1000 }), budget - STATEMENT_RESERVE);
      const back = await read(old.ids, { max: budget - STATEMENT_RESERVE, until: alertsUntil });
      if (back.all && old.complete) backfillUntil = null;
      // Re-reads the oldest email of this run next time (same second), which is harmless.
      else if (back.dates.length) backfillUntil = Math.min(...back.dates) + 1000;
    }
    patch.backfillUntil = backfillUntil;
    }

    // 3. Card bills and statements the alert search didn't bring in (last ~3 months, a few per check).
    if (!opts.only && budget > 0 && !throttled && Date.now() < deadline) {
      const seen = new Set<string>([...(link.billMsgIds || []), ...readIds]);
      const found = await list(billQuery(statementSenders, statementAfter), 30);
      const todo = found.ids.filter((id) => !seen.has(id)).slice(0, Math.min(5, budget));
      const res = await pool(todo, READ_WIDTH, deadline, async (id) => {
        const msg = await gmail<GmailMessage>(token, `/messages/${id}?format=full`);
        const { text, from } = messageText(msg);
        await takeBill(text, from, Number(msg.internalDate || Date.now()));
      });
      budget -= res.done;
      throttled = throttled || res.throttled;
      patch.billMsgIds = [...todo.slice(0, res.done), ...(link.billMsgIds || [])].slice(0, 100);
    }

    // 3b. Mutual fund confirmations (last 30 days, a few per check): only the fund and numbers become a holding
    if (!opts.only && budget > 0 && !throttled && Date.now() < deadline - 5_000) {
      const seenInv = new Set<string>(link.investMsgIds || []);
      const foundInv = await list(investQuery((Date.now() - 30 * DAY_MS) / 1000), 30);
      const todoInv = foundInv.ids.filter((id) => !seenInv.has(id)).slice(0, Math.min(5, budget));
      const resInv = await pool(todoInv, READ_WIDTH, deadline, async (id) => {
        const msg = await gmail<GmailMessage>(token, `/messages/${id}?format=full`);
        const { text } = messageText(msg);
        const ev = parseInvestment(text);
        if (ev) await recordInvestment(phone, ev, Number(msg.internalDate || Date.now()));
      });
      budget -= resInv.done;
      throttled = throttled || resInv.throttled;
      patch.investMsgIds = [...todoInv.slice(0, resInv.done), ...(link.investMsgIds || [])].slice(0, 200);
    }

    // 4. Statement PDFs (last ~3 months, at most two per check), opened with the password the user saved for
    //    that bank. A file that needs a password is tried again only after its bank's password changes.
    if (budget > 0 && !throttled && Date.now() < deadline - 10_000) {
      const done = new Set<string>(link.statementMsgIds || []);
      // Statements read before bills were taken from the PDF itself are opened once more, only for the bill
      const billIds = new Set<string>(link.statementBillIds6 || []);
      if (link.statementReaderVersion !== READER_VERSION) {
        for (const id of await openedStatementIds(phone)) { done.delete(id); billIds.delete(id); }
        patch.statementReaderVersion = READER_VERSION;
      } else if (opts.retry) {
        // Asked for by hand: the ones that couldn't be read get another go
        for (const id of await unreadStatementIds(phone)) { done.delete(id); billIds.delete(id); }
      }
      const readBefore = new Set((await statementRecords(phone, 0, 500)).filter((x) => x.state === 'ok' && x.rows).map((x) => x.id));
      // A statement that hit an error (Gmail or the database hiccuped) is tried three times before it's given up on
      const errors: Record<string, number> = { ...(link.statementErrors || {}) };
      // Card or account, as the opened PDF says: corrects the list in Settings → Gmail
      const kindOf = new Map<string, 'account' | 'card'>();
      // Better guesses than last time: statements that stayed locked are tried once more
      const tried: Record<string, { bank: string; v: number }> = link.statementGuessVersion === GUESS_VERSION ? { ...(link.statementTried || {}) } : {};
      patch.statementGuessVersion = GUESS_VERSION;
      const passwords: Record<string, StatementPassword> = link.statementPasswords || {};
      const status: Record<string, StatementState> = {};
      // The details the person saved for opening locked statements (name, birth date, PAN), and how the guesses went this time
      const savedHint = (k: 'fullName' | 'dob' | 'pan') => {
        try { return link.statementHints?.[k] ? open(link.statementHints[k]) : undefined; } catch { return undefined; }
      };
      const hints: StatementPasswordHints = { fullName: savedHint('fullName'), dob: savedHint('dob'), pan: savedHint('pan'), mobile: phone.startsWith('910') ? undefined : phone };
      const canGuess = !!(hints.fullName || hints.dob || hints.pan);
      let guesses = 0;
      let guessed: 'unlocked' | 'missed' | null = null;
      const found = await list(statementPdfQuery(statementSenders, statementAfter), 100);
      // One of each bank's first (newest first): a locked statement must not wait behind another bank's older ones
      const listed = new Map(((link.statementIndex || []) as FoundStatement[]).map((x) => [x.id, `${x.bankId}|${x.kind}`]));
      const seenSlots = new Set<string>();
      const rank = new Map(found.ids.map((id) => {
        const slot = listed.get(id) || id;
        const first = !seenSlots.has(slot);
        seenSlots.add(slot);
        return [id, first ? 0 : 1];
      }));
      const waiting = [...found.ids].sort((a, b) => rank.get(a)! - rank.get(b)!)
        .filter((id) => (!done.has(id) || !billIds.has(id)) && !(tried[id] && passwordVersion(passwords, tried[id].bank.replace(/__card$/, '')) === tried[id].v));
      const todo = waiting.slice(0, Math.min(opts.statements ?? 2, budget));
      // The newest statement of a bank says how that bank's statements are doing, whatever order they're read in
      const setStatus = (slot: string, s: StatementState) => { if (!status[slot] || s.at >= status[slot].at) status[slot] = s; };
      const pictures = new Set<string>();
      const queue = [...todo];
      for (const id of queue) {
        if (Date.now() > deadline - 8_000) break;
        // Already read this run and it had no PDF: nothing to open
        if (readIds.has(id) && !withPdf.has(id)) { done.add(id); billIds.add(id); continue; }
        try {
          let msg = withPdf.get(id);
          if (!msg) {
            msg = await gmail<GmailMessage>(token, `/messages/${id}?format=full`);
            budget--;
          }
          const { text, subject, from } = messageText(msg);
          const bank = bankForSender(from);
          const pdfs = pdfAttachments(msg).filter((a) => a.size <= 5_000_000).slice(0, 3);
          if (!bank || !pdfs.length) { done.add(id); billIds.add(id); continue; }
          const load = async (pdf: (typeof pdfs)[number]) => {
            const data = pdf.data || (await gmail<{ data: string }>(token, `/messages/${id}/attachments/${pdf.attachmentId}`)).data;
            return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
          };
          let buf = await load(pdfs[0]);
          // Card or account statement: each has its own password (the other is tried too, in case it was
          // saved in the wrong place)
          const emailCard = statementKind(bank.id, subject, text) === 'card';
          const pw = passwords[statementSlot(bank.id, emailCard ? 'card' : 'account')];
          const otherPw = passwords[statementSlot(bank.id, emailCard ? 'account' : 'card')];
          // Pictures take seconds a page: they come after every statement that has text
          const how = { card: emailCard, ...(pictures.has(id) ? { ocrUntil: deadline - 10_000 } : {}) };
          let res = await readStatement(buf, undefined, how);
          // Some banks attach a leaflet (terms, offers) before the statement itself
          for (const other of pdfs.slice(1)) {
            if (res.status === 'password' || (res.status === 'ok' && res.rows.length)) break;
            const next = await load(other);
            const r = await readStatement(next, undefined, how);
            if (r.status === 'password' || (r.status === 'ok' && (r.rows.length || res.status !== 'ok'))) { buf = next; res = r; }
          }
          const locked = res.status === 'password';
          let opener: string | null = null;
          let missedNow = false;
          if (res.status === 'password' && pw) { res = await readStatement(buf, open(pw.sealed), how); if (res.status !== 'password') opener = statementSlot(bank.id, emailCard ? 'card' : 'account'); }
          if (res.status === 'password' && otherPw) { res = await readStatement(buf, open(otherPw.sealed), how); if (res.status !== 'password') opener = statementSlot(bank.id, emailCard ? 'account' : 'card'); }
          // Still locked: try the passwords this bank is likely to have made from the person's saved details
          if (res.status === 'password' && canGuess) {
            const kind = emailCard ? 'card' : 'account';
            const slot = statementSlot(bank.id, kind);
            const mentioned = [creditCardOf(text)?.last4, accountLast4(text)];
            const cards = kind === 'card' ? (await main.collection('bills').where('issuer', '==', bank.id).get()).docs.map((d) => d.data().last4) : [];
            const last4s = [...mentioned, ...cards].filter((x): x is string => !!x);
            let outOfTime = false;
            for (const guess of buildStatementPasswordCandidates({ bankId: bank.id, kind, hints: { ...hints, last4s } })) {
              if (Date.now() > deadline - 8_000) { outOfTime = true; break; }
              guesses++;
              const attempt = await readStatement(buf, guess, how);
              if (attempt.status === 'password') continue;
              res = attempt;
              opener = slot;
              // Kept like a password typed in by hand, so the next statement opens at once
              passwords[slot] = { sealed: seal(guess), v: Date.now(), verified: true, guessed: true };
              patch[`statementPasswords.${slot}`] = passwords[slot];
              break;
            }
            if (outOfTime) break; // continues in the next check
            if (opener) guessed = 'unlocked';
            else { missedNow = true; if (!guessed) guessed = 'missed'; }
          }
          // The password that opened it is now known to work
          if (opener && !passwords[opener]?.verified && !patch[`statementPasswords.${opener}`]) patch[`statementPasswords.${opener}.verified`] = true;
          if (res.status === 'unreadable' && res.reason === 'scan' && !pictures.has(id)) { withPdf.set(id, msg); pictures.add(id); queue.push(id); continue; }
          const at = Number(msg.internalDate || Date.now());
          // Once open, the statement itself says whether it is a card or an account statement (and which one), which
          // beats the email's wording; a locked file can only go by the email
          const pdfKind = 'text' in res && res.text ? kindFromPdf(res.text) : null;
          const creditCard = pdfKind ? pdfKind === 'card' : emailCard;
          if (pdfKind) kindOf.set(id, pdfKind);
          const slot = statementSlot(bank.id, creditCard ? 'card' : 'account');
          // The email called it an account statement and the PDF is the card's (or the other way round): the password is
          // the one for what the PDF is, or Wallet would go on asking for it
          if (opener && opener !== slot && !passwords[slot]) {
            passwords[slot] = { ...passwords[opener], verified: true };
            patch[`statementPasswords.${slot}`] = passwords[slot];
          }
          const pdfText = 'text' in res && res.text ? res.text : '';
          // The card or account number printed in the statement, not whatever the email mentions
          const last4 = creditCard
            ? creditCardOf(pdfText)?.last4 || creditCardOf(text)?.last4 || null
            : accountLast4(pdfText) || accountLast4(text) || null;
          // A card the user closed: nothing more is read from its statements (and no password is asked for)
          if (creditCard && isClosedCard(link, bank.id, last4 || creditCardOf(text)?.last4 || null)) { done.add(id); billIds.add(id); delete tried[id]; continue; }
          // The statement's own summary (total due, minimum, due date, card) is the bill: banks like HDFC keep these
          // out of the email text. Read even when the transaction table couldn't be.
          // The bill as the statement states it (null: a card statement where no due date and amount were found)
          const bill = creditCard && pdfText ? parseCardBill(`${pdfText}\n${text}`) : null;
          if (bill) await takeBill(`${pdfText}\n${text}`, from, at);
          const billFields = creditCard && res.status !== 'password'
            ? { billFound: !!bill, bill: bill ? { totalDue: bill.totalDue, minDue: bill.minDue, dueDate: bill.dueDate } : null, breakdown: breakdownFromText(pdfText) }
            : {};
          const product = creditCard ? bill?.product || null : null;
          // Only the bill was wanted from a statement that was already imported
          if (done.has(id)) {
            if (res.status !== 'password') billIds.add(id);
            // Read before Wallet kept a record of each statement: add it now (its transactions are already in)
            if (res.status === 'ok' && res.rows.length) {
              const dates = res.rows.map((r) => r.date).sort();
              await saveStatementRecord(phone, { id, bankId: bank.id, bankName: bank.name, kind: creditCard ? 'card' : 'account', last4, product, state: 'ok', from: dates[0], to: dates[dates.length - 1], rows: res.rows.length, added: 0, at, ...billFields });
            }
            continue;
          }
          billIds.add(id);
          if (res.status === 'ok') {
            const r = await importStatementRows(phone, res.rows, { bankId: bank.id, bankName: bank.name, at, creditCard, last4 });
            added += r.added;
            setStatus(slot, { state: 'ok', at, msgId: id, foundAt: Date.now(), locked, added: r.added, rows: r.rows, from: r.from || '', to: r.to || '', checked: r.checked, extras: r.extras });
            await saveStatementRecord(phone, { id, bankId: bank.id, bankName: bank.name, kind: creditCard ? 'card' : 'account', last4, product, state: 'ok', from: r.from || null, to: r.to || null, rows: r.rows, added: r.added, reason: null, outline: null, missed: res.missed || 0, scanned: !!res.scanned, at, ...billFields });
            done.add(id);
            delete tried[id];
          } else if (res.status === 'password') {
            setStatus(slot, { state: pw ? 'wrong_password' : 'needs_password', at, msgId: id, foundAt: Date.now(), ...(missedNow ? { guessedAt: Date.now() } : {}) });
            tried[id] = { bank: slot, v: passwordVersion(passwords, bank.id) };
          } else {
            const reason = 'reason' in res ? res.reason || null : null;
            // A picture there wasn't time for: next check, when it may have more
            if (reason === 'time' && (errors[id] || 0) < 3) { errors[id] = (errors[id] || 0) + 1; billIds.delete(id); continue; }
            // The bank, the reason and the page's bare layout (words, names and digits hidden)
            console.warn(`Statement not readable: bank=${bank.id} kind=${creditCard ? 'card' : 'account'} reason=${reason || 'broken file'} ${'outline' in res ? res.outline || '' : ''}`);
            // A card's statement read before stays as it was: only account statements could have been read wrong
            if (creditCard && readBefore.has(id)) { done.add(id); continue; }
            setStatus(slot, { state: 'unreadable', at, msgId: id, foundAt: Date.now() });
            await saveStatementRecord(phone, { id, bankId: bank.id, bankName: bank.name, kind: creditCard ? 'card' : 'account', last4, product, state: 'unreadable', reason, outline: ('outline' in res && res.outline) || null, at, ...billFields });
            done.add(id);
          }
        } catch (e) {
          if (e instanceof GmailThrottled) { throttled = true; break; }
          console.warn('Statement PDF skipped:', (e as Error).message);
          errors[id] = (errors[id] || 0) + 1;
          if (errors[id] < 3) continue;
          delete errors[id];
          done.add(id);
          billIds.add(id);
        }
      }
      patch.statementMsgIds = [...done].slice(-200);
      patch.statementBillIds6 = [...billIds].slice(-200);
      const index = (link.statementIndex || []) as FoundStatement[];
      if (kindOf.size && index.some((x) => kindOf.has(x.id) && kindOf.get(x.id) !== x.kind)) {
        patch.statementIndex = index.map((x) => (kindOf.has(x.id) ? { ...x, kind: kindOf.get(x.id)! } : x));
      }
      patch.statementsLeft = waiting.filter((id) => !done.has(id) && !tried[id]).length;
      // Counts only: how far this check got
      if (todo.length) console.info(`Statements: ${todo.length} to open, ${todo.filter((id) => done.has(id)).length} finished, ${todo.filter((id) => tried[id]).length} locked (${[...new Set(todo.filter((id) => tried[id]).map((id) => tried[id].bank))].join(', ')}), ${Object.keys(errors).length} with errors, ${Math.round((deadline - Date.now()) / 1000)} s left`);
      patch.statementTried = tried;
      patch.statementErrors = errors;
      if (guessed) patch.statementGeneratorLast = { used: true, triedCount: guesses, result: guessed, at: Date.now() };
      for (const [b, st] of Object.entries(status)) patch[`statementStatus.${b}`] = st;
    }

    const notes: string[] = [];
    if (throttled) notes.push('Gmail asked Align to slow down; it continues in the next check.');
    if (backfillUntil) {
      const upTo = new Date(backfillUntil).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
      notes.push(`Still reading older bank emails (done back to ${upTo}); the rest is added over the next checks.`);
    }
    const message = notes.join(' ') || undefined;
    // Its own progress on the mailbox; what both share (passwords found, statement states) on the first
    const both = only(patch, (k) => !isMailboxField(k));
    if (Object.keys(both).length) await main.update(both);
    await ref.update({
      ...only(patch, isMailboxField),
      lastSyncAt: Date.now(),
      added: FieldValue.increment(added),
      lastError: throttled ? notes[0] : null,
      syncingSince: null,
    });
    // Saved passwords not yet proven: try them on a statement (a few per check)
    if (Date.now() < deadline - 12_000) await verifySavedPasswords(phone).catch(() => 0);
    return { status: 'ok', added, checked, bills: billsFound, ...(message ? { message } : {}) };
  } catch (e) {
    const message = (e as Error).message;
    console.warn('Gmail sync failed for a user:', message);
    const explained = explain(message);
    await ref.update({ lastSyncAt: Date.now(), lastError: explained, syncingSince: null }).catch(() => {});
    return { status: 'error', added: 0, checked: 0, message: explained };
  }
}

// ---------------------------------------------------------------- which banks to read

const DETECT_DAYS = 180;
const MAX_EXTRA_SENDERS = 10;

export async function bankChoices(phone: string) {
  const d = (await links().doc(phone).get()).data();
  return {
    banks: BANKS.map(({ id, name }) => ({ id, name })),
    selected: Array.isArray(d?.banks) ? (d!.banks as string[]) : null,
    detected: Array.isArray(d?.detectedBanks) ? (d!.detectedBanks as string[]) : null,
    extra: Array.isArray(d?.extraSenders) ? (d!.extraSenders as string[]) : [],
  };
}

// Bank detection: searches only (5 quota units each, nothing is read), so several can run at once.
const DETECT_GROUP = 8;
const DETECT_WIDTH = 6;

/** `fn` over `items`, `width` at a time, results in the same order. */
async function mapLimit<T, R>(items: T[], width: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  return out;
}

/**
 * Which listed banks have sent this person a transaction email in the last six months, in two parallel
 * rounds: banks searched in groups of eight first (most groups have no hits and are ruled out at once), then
 * one search per bank only inside the groups that did. About a dozen searches instead of one per bank.
 */
export async function detectBanks(phone: string, deadline: number): Promise<string[] | null> {
  const ref = links().doc(phone);
  const link = (await ref.get()).data();
  if (!link) return null;
  const boxes = await openMailboxes(phone, link);
  if (!boxes.length) return null;
  const after = (Date.now() - DETECT_DAYS * DAY_MS) / 1000;
  const any = async (senders: string[]) => {
    for (const { token } of boxes) {
      if (Date.now() > deadline) return false;
      const page = await gmail<{ messages?: unknown[] }>(token, `/messages?q=${encodeURIComponent(bankQuery(senders, { after }))}&maxResults=1&fields=messages(id)`);
      if (page.messages?.length) return true;
    }
    return false;
  };

  // "Any other .bank.in bank" matches every .bank.in address (slice's too), so it's never "found".
  const banks = BANKS.filter((b) => b.id !== 'otherbankin');
  const groups: (typeof banks)[] = [];
  for (let i = 0; i < banks.length; i += DETECT_GROUP) groups.push(banks.slice(i, i + DETECT_GROUP));

  let found: string[] = [];
  try {
    const groupHit = await mapLimit(groups, DETECT_WIDTH, (g) => any(g.flatMap((b) => b.senders)));
    const candidates = groups.filter((_, i) => groupHit[i]).flat();
    const bankHit = await mapLimit(candidates, DETECT_WIDTH, (b) => any(b.senders));
    found = candidates.filter((_, i) => bankHit[i]).map((b) => b.id);
  } catch (e) {
    if (!(e instanceof GmailThrottled)) throw e;
    // Gmail asked to slow down: keep what was already known rather than nothing.
    found = Array.isArray(link.detectedBanks) ? link.detectedBanks : [];
  }
  await ref.update({ detectedBanks: found });
  return found;
}

/**
 * Saves the banks/cards to read and any extra sender addresses. Adding a bank (or an address) after the
 * history was read re-reads the last 90 days once so its older emails are included; dedupe keeps that safe.
 */
export async function saveBankChoices(phone: string, banks: unknown, extra: unknown) {
  const ids = Array.isArray(banks) ? [...new Set(banks.map(String).filter((id) => BANKS.some((b) => b.id === id)))] : [];
  const senders = Array.isArray(extra) ? [...new Set(extra.map((x) => normalizeSender(String(x))).filter((x): x is string => !!x))].slice(0, MAX_EXTRA_SENDERS) : [];
  const ref = links().doc(phone);
  return db.runTransaction(async (t) => {
    const [snap, secondSnap] = [await t.get(ref), await t.get(boxRef(phone, 2))];
    const link = snap.data();
    if (!snap.exists || !link) return { ok: false as const };
    const before = new Set(sendersFor(link.banks, link.extraSenders));
    const added = sendersFor(ids, senders).some((s) => !before.has(s));
    const patch: Record<string, unknown> = { banks: ids, extraSenders: senders };
    const reread = (through: unknown) => ({ backfillFrom: Date.now() - BACKFILL_DAYS * DAY_MS, backfillUntil: (Math.floor(Number(through) / 1000) - OVERLAP_SEC) * 1000 });
    if (added && link.syncedThrough) Object.assign(patch, reread(link.syncedThrough));
    t.update(ref, patch);
    if (added && secondSnap.data()?.syncedThrough) t.update(secondSnap.ref, reread(secondSnap.data()!.syncedThrough));
    return { ok: true as const, banks: ids, extra: senders, rereading: added };
  });
}

/** Every connected user, least recently checked first, within the time budget. */
export async function syncAll(deadline: number) {
  // (someone whose first Gmail needs reconnecting may still have a second one to read)
  const [connected, two] = await Promise.all([links().where('status', '==', 'connected').get(), links().where('hasSecond', '==', true).get()]);
  const users = [...new Map([...connected.docs, ...two.docs].map((d) => [d.id, d])).values()]
    .map((d) => ({ phone: d.id, last: Number(d.data().lastSyncAt || 0) }))
    .sort((a, b) => a.last - b.last);
  const results: Record<string, SyncResult['status']> = {};
  for (const u of users) {
    if (Date.now() > deadline - 5000) break;
    results[u.phone.slice(-4)] = (await syncGmail(u.phone, deadline)).status;
  }
  return { users: users.length, checked: Object.keys(results).length };
}

/** Bump when how statements are sorted (account vs card) changes: they're checked again. */
const INDEX_VERSION = 3;

export type FoundStatement = {
  id: string;
  bankId: string;
  bankName: string;
  kind: 'account' | 'card';
  date: number;
  /** The PDF asks for a password; null until Align has checked it. */
  locked: boolean | null;
  /** Which mailbox it's in; missing = the first. */
  box?: Mailbox;
};

/**
 * Statement PDFs from your banks in the chosen window (last 3 months by default) (every bank Align knows, so ones you haven't
 * ticked show up too). Each new one is opened just far enough to see whether it needs a password; the
 * answer is remembered (gmail_links.statementIndex), so later searches only check new emails.
 */
export async function findStatements(phone: string, deadline = Date.now() + 40_000): Promise<{ status: 'ok' | 'not_connected' | 'reconnect'; statements: FoundStatement[] }> {
  const ref = links().doc(phone);
  const link = (await ref.get()).data();
  if (!link) return { status: 'not_connected', statements: [] };
  const boxes = await openMailboxes(phone, link);
  if (!boxes.length) return { status: 'reconnect', statements: [] };
  const senders = sendersFor(null, link.extraSenders);
  const after = statementSince(statementMonthsOf(link)) / 1000;
  // Remembered answers, unless they came from an older way of sorting account vs card statements
  const known = new Map<string, FoundStatement>(link.statementIndexVersion === INDEX_VERSION ? ((link.statementIndex || []) as FoundStatement[]).map((x) => [x.id, x]) : []);
  const out: FoundStatement[] = [];
  for (const [i, { box, token }] of boxes.entries()) {
  const found = ((await gmail<{ messages?: { id: string }[] }>(token, `/messages?q=${encodeURIComponent(statementPdfQuery(senders, after))}&maxResults=100`)).messages || []).map((m) => m.id);
  const until = Date.now() + (deadline - Date.now()) / (boxes.length - i);
  await pool(found, READ_WIDTH, until, async (id) => {
    const prev = known.get(id);
    if (prev && prev.locked !== null) { out.push(prev); return; }
    const msg = await gmail<GmailMessage>(token, `/messages/${id}?format=full`);
    const { subject, text, from } = messageText(msg);
    const bank = bankForSender(from);
    const pdf = pdfAttachments(msg).find((x) => x.size <= 5_000_000);
    if (!bank || !pdf) return; // not a bank statement PDF
    let kind = statementKind(bank.id, subject, text);
    let locked: boolean | null = null;
    try {
      const data = pdf.data || (await gmail<{ data: string }>(token, `/messages/${id}/attachments/${pdf.attachmentId}`)).data;
      const buf = Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      locked = await isLockedPdf(buf);
      // An open PDF says itself whether it's a card or an account statement
      if (locked === false) {
        const res = await readStatement(buf);
        const pdfKind = 'text' in res && res.text ? kindFromPdf(res.text) : null;
        if (pdfKind) kind = pdfKind;
      }
    } catch (e) {
      if (e instanceof GmailThrottled) throw e;
    }
    out.push({ id, bankId: bank.id, bankName: bank.name, kind, date: Number(msg.internalDate || 0), locked, ...(box === 2 ? { box } : {}) });
  });
  }
  const statements = out.sort((a, b) => b.date - a.date);
  // Remember what was learned (newest 100), including statements this search didn't get to
  const merged = new Map<string, FoundStatement>([...known.entries(), ...statements.map((x) => [x.id, x] as const)]);
  await ref.update({ statementIndex: [...merged.values()].sort((a, b) => b.date - a.date).slice(0, 100), statementIndexVersion: INDEX_VERSION, statementIndexAt: Date.now() });
  return { status: 'ok', statements };
}

/**
 * Tries a statement password on the newest locked statement of that bank and kind before it's saved, so a typo is
 * caught straight away. 'unknown' when there's nothing to try it on (or Gmail can't be reached): it's saved as before.
 */
export async function checkStatementPassword(phone: string, bankId: string, kind: 'account' | 'card', password: string): Promise<'ok' | 'wrong' | 'unknown'> {
  try {
    const link = (await links().doc(phone).get()).data();
    if (!link) return 'unknown';
    const boxes = await openMailboxes(phone, link);
    if (!boxes.length) return 'unknown';
    const pdfOf = async (token: string, id: string) => {
      const msg = await gmail<GmailMessage>(token, `/messages/${id}?format=full`);
      const pdf = pdfAttachments(msg).find((a) => a.size <= 5_000_000);
      if (!pdf) return null;
      const data = pdf.data || (await gmail<{ data: string }>(token, `/messages/${id}/attachments/${pdf.attachmentId}`)).data;
      return { msg, buf: Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64') };
    };
    // A locked statement of this bank and kind: from the list Align keeps, else searched for in Gmail now
    let target: Buffer | null = null;
    const known = ((link.statementIndex || []) as FoundStatement[])
      .filter((x) => x.bankId === bankId && x.kind === kind && x.locked === true)
      .sort((a, b) => b.date - a.date)[0];
    const knownIn = known && boxes.find((b) => b.box === (known.box || 1));
    if (known && knownIn) target = (await pdfOf(knownIn.token, known.id))?.buf || null;
    if (!target) {
      const bank = BANKS.find((b) => b.id === bankId);
      const domains = bank ? bank.senders : sendersFor(null, link.extraSenders).filter((d) => bankForSender(`x@${d}`)?.id === bankId);
      if (!domains.length) return 'unknown';
      const q = statementPdfQuery(domains, statementSince(12) / 1000);
      for (const { token } of boxes) {
        const ids = ((await gmail<{ messages?: { id: string }[] }>(token, `/messages?q=${encodeURIComponent(q)}&maxResults=8`)).messages || []).map((m) => m.id);
        for (const id of ids) {
          const got = await pdfOf(token, id);
          if (!got || (await isLockedPdf(got.buf)) !== true) continue;
          const { subject, text } = messageText(got.msg);
          if (statementKind(bankId, subject, text) !== kind) continue;
          target = got.buf;
          break;
        }
        if (target) break;
      }
    }
    if (!target) return 'unknown';
    const res = await readStatement(target, password);
    return res.status === 'password' ? 'wrong' : 'ok';
  } catch {
    return 'unknown';
  }
}

/**
 * Saved statement passwords that haven't been proven yet (saved before passwords were checked, or with no statement to
 * try then) are tried on the bank's latest locked statement: verified when it opens, "wrong password" when it doesn't.
 * Each is tried at most every 6 hours; a few per call.
 */
export async function verifySavedPasswords(phone: string, max = 2): Promise<number> {
  const ref = links().doc(phone);
  const link = (await ref.get()).data();
  if (!link || (link.status !== 'connected' && !link.hasSecond)) return 0;
  const passwords = (link.statementPasswords || {}) as Record<string, StatementPassword & { checkedAt?: number }>;
  const todo = Object.entries(passwords)
    .filter(([, p]) => p && !p.verified && !(p.checkedAt && Date.now() - p.checkedAt < 6 * 3600_000))
    .slice(0, max);
  let done = 0;
  for (const [slot, p] of todo) {
    const kind = slot.endsWith('__card') ? 'card' : 'account';
    const bankId = slot.replace(/__card$/, '');
    const result = await checkStatementPassword(phone, bankId, kind, open(p.sealed));
    const patch: Record<string, unknown> = { [`statementPasswords.${slot}.checkedAt`]: Date.now() };
    if (result === 'ok') patch[`statementPasswords.${slot}.verified`] = true;
    if (result === 'wrong') patch[`statementStatus.${slot}`] = { state: 'wrong_password', at: Date.now() } satisfies StatementState;
    await ref.update(patch);
    done++;
  }
  return done;
}
