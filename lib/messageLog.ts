import { createHash } from 'node:crypto';
import { db } from './firebase';
import type { ParsedTransaction } from './smsParse';
import { maskDigits } from './unparsedText';
import { istParts, recordTransaction } from './recordTransaction';

/**
 * SMS & Gmail log: what Align made of each money message in the last 30 days (counted, already counted, or skipped
 * as an ad), server-only in money_accounts/<phone>/message_log. Holds the amount, name, bank and time; the text only
 * for a skipped SMS ad (long numbers hidden), never for an email.
 */
export type LogOutcome = 'added' | 'duplicate' | 'matched' | 'ad';
export type LoggedMessage = {
  id: string; source: 'sms' | 'email' | 'gmail'; outcome: LogOutcome; at: number; bank: string | null;
  type: 'expense' | 'income'; amount: number; merchant: string; preview: string | null;
  /** The transaction it was (or would have been) saved as, so the app can open or remove it. */
  itemId: string;
};
type Stored = Omit<LoggedMessage, 'id'> & { tx: ParsedTransaction };

const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const SHOWN = 200;
const col = (phone: string) => db.collection('money_accounts').doc(phone).collection('message_log');

/** `key`: the message itself or its Gmail id. The first outcome stays: re-reading a message doesn't change its entry. */
export async function logMessage(phone: string, m: {
  key: string; source: LoggedMessage['source']; outcome: LogOutcome; at: number; tx: ParsedTransaction; itemId: string;
  bank?: { name: string } | null; text?: string;
}) {
  if (Date.now() - m.at > KEEP_MS) return;
  const id = createHash('sha256').update(`${m.source}|${m.key}`).digest('hex').slice(0, 24);
  const entry: Stored = {
    source: m.source, outcome: m.outcome, at: m.at, bank: m.bank?.name || null,
    type: m.tx.type, amount: m.tx.amount, merchant: m.tx.merchant, preview: m.text ? maskDigits(m.text) : null,
    itemId: m.itemId, tx: m.tx,
  };
  await col(phone).doc(id).create(entry).catch((e: { code?: number }) => {
    if (e.code !== 6) throw e; // 6 = already logged
  });
}

export async function listMessages(phone: string, now = Date.now()): Promise<LoggedMessage[]> {
  const old = await col(phone).where('at', '<', now - KEEP_MS).limit(300).get();
  await Promise.all(old.docs.map((d) => d.ref.delete()));
  const snap = await col(phone).where('at', '>=', now - KEEP_MS).orderBy('at', 'desc').limit(SHOWN).get();
  return snap.docs.map((d) => {
    const { tx: _tx, ...x } = d.data() as Stored;
    return { id: d.id, ...x };
  });
}

/** "It was a payment": records a message that was skipped as an ad. */
export async function addSkipped(phone: string, id: string): Promise<'added' | 'duplicate' | 'matched' | 'missing'> {
  const ref = col(phone).doc(id);
  const x = (await ref.get()).data() as Stored | undefined;
  if (!x || x.outcome !== 'ad') return 'missing';
  const arrived = istParts(x.at);
  const outcome = await recordTransaction(phone, x.tx, { source: x.source, dedupText: '', docId: x.itemId, date: x.tx.date || arrived.date, time: arrived.time });
  await ref.update({ outcome, preview: null });
  return outcome;
}
