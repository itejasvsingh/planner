import { NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import { db } from '../../../../lib/firebase';
import { generateJson } from '../../../../lib/ai';
import { consumeRateLimit } from '../../../../lib/rateLimit';
import { alertKind, parseTransactionSms, readTransactionSms, isAd, guessCategory, type ParsedTransaction } from '../../../../lib/smsParse';
import { alertWindow, isAdEmail, parseBankEmail, readBankEmail } from '../../../../lib/emailAlert';
import { accountLast4, availableBalance, bankFromText as bankNamed, cardPaymentAmount, creditCardOf } from '../../../../lib/accountParse';
import { saveUnparsed } from '../../../../lib/unparsed';
import { looksLikeTransaction } from '../../../../lib/unparsedText';
import { recordCardPayment, saveBalance } from '../../../../lib/moneyAccounts';
import { markBillsPaid } from '../../../../lib/cardBills';
import { logMessage } from '../../../../lib/messageLog';
import { istParts, plausibleDate, recordTransaction, transactionDocId } from '../../../../lib/recordTransaction';
import { parseInvestment } from '../../../../lib/investParse';
import { recordInvestment } from '../../../../lib/investTrack';

export const dynamic = 'force-dynamic';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function dateIST(at: Date) {
  const now = new Date(at.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function todayIST() {
  return dateIST(new Date());
}

/** The email's own date (sent by the Gmail script) when the alert text has none; ignored if implausible. */
function sentDate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const at = new Date(raw);
  const age = Date.now() - at.getTime();
  return Number.isFinite(age) && age > -86400000 && age < 400 * 86400000 ? dateIST(at) : null;
}

/** Fallback for bank formats the rules don't know. Only called for text that looks like a completed transaction. */
async function parseWithAi(text: string): Promise<ParsedTransaction | null> {
  try {
    const prompt = `Extract the completed bank/UPI/card transaction from this SMS. If it is not a completed debit or credit
(OTP, reminder, request, offer, failed, scheduled), return {"type":null}.
Return JSON: {"type":"expense"|"income"|null,"amount":number,"merchant":"short payee/payer name","ref":"reference number or null","date":"YYYY-MM-DD or null"}
SMS: """${text.slice(0, 600)}"""`;
    const out = (await generateJson(prompt, () => true, ['gemini', 'anthropic']))?.json;
    if (!out) return null;
    if ((out.type !== 'expense' && out.type !== 'income') || !(Number(out.amount) > 0)) return null;
    const merchant = String(out.merchant || '').slice(0, 40) || (out.type === 'expense' ? 'Card / UPI payment' : 'Money received');
    return {
      type: out.type,
      amount: Number(out.amount),
      merchant,
      category: guessCategory(`${merchant} ${text}`, out.type),
      ref: out.ref ? String(out.ref) : null,
      date: /^\d{4}-\d{2}-\d{2}$/.test(out.date || '') ? out.date : null,
      time: null,
    };
  } catch (e) {
    console.warn('SMS AI fallback failed:', (e as Error).message);
    return null;
  }
}

/**
 * Receives bank SMS (Android app, iOS Shortcut) and bank alert emails (the user's Gmail Apps Script, with
 * source: 'email') and records the transaction.
 * Auth: per-user secret token (body.token or Authorization: Bearer), mapped to the user via
 * planner_settings/ingest_<sha256(token)>.
 */
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({} as any));
  const auth = req.headers.get('authorization');
  // Key from the body, a Bearer header, or ?k= (the one-link iPhone Shortcut setup; the key only allows adding SMS)
  const queryKey = new URL(req.url).searchParams.get('k');
  const token = String(body.token || (auth?.startsWith('Bearer ') ? auth.slice(7) : '') || queryKey || '').trim();
  const source: 'sms' | 'email' = body.source === 'email' ? 'email' : 'sms';
  // The SMS sender id ("VM-HDFCBK-S"), sent by the Android app: says which bank when the text doesn't
  const sender = typeof body.sender === 'string' ? body.sender.slice(0, 20) : null;
  const bankFromText = (t: string) => bankNamed(t, sender);
  const raw = typeof body.text === 'string' ? body.text.trim().slice(0, 8000) : '';
  // Emails wrap the transaction in greetings and disclaimers; keep just the transaction sentences.
  const text = source === 'email' ? alertWindow(raw) || raw.slice(0, 1500) : raw;

  if (token.length < 20) return NextResponse.json({ status: 'error', message: 'Missing or invalid token' }, { status: 401 });
  if (!raw) return NextResponse.json({ status: 'error', message: 'No message text' }, { status: 400 });

  const tokenHash = sha256(token);
  try {
    if (!(await consumeRateLimit(`ingest_${tokenHash.slice(0, 32)}`, 600, 60 * 60 * 1000))) {
      return NextResponse.json({ status: 'error', message: 'Too many messages this hour' }, { status: 429 });
    }
  } catch {
    // Rate limiter unavailable: continue; the token check below still applies
  }

  const link = await db.collection('planner_settings').doc(`ingest_${tokenHash}`).get();
  const phone = link.exists ? String(link.data()?.phone || '') : '';
  if (!phone) return NextResponse.json({ status: 'error', message: 'Unknown token. Create a new one in Align Settings.' }, { status: 401 });

  // A mutual fund purchase or redemption confirmation: kept as a holding (fund and numbers only), not as a spend
  let investOutcome: string | null = null;
  const inv = text && source === 'sms' ? parseInvestment(text) : null;
  if (inv && body.dryRun !== true) {
    const at = typeof body.date === 'string' && sentDate(body.date) ? new Date(body.date).getTime() : Date.now();
    investOutcome = await recordInvestment(phone, inv, at).catch(() => 'ignored' as const);
  }

  // Understood, and not something to record. Asked before the AI fallback, which could still make a payment of it
  const kind = source === 'sms' ? alertKind(text) : null;
  if (kind && body.dryRun !== true) {
    const at = typeof body.date === 'string' && sentDate(body.date) ? new Date(body.date).getTime() : Date.now();
    const bank = bankFromText(text);
    if (kind === 'card_payment') {
      // The card named in the text, not the sender: Kotak's app says "your ICICI card bill was paid"
      const issuer = bankNamed(text) || bank;
      // You paid your card's bill: less owed on the card, not income
      const paid = cardPaymentAmount(text);
      if (issuer && paid) {
        await recordCardPayment(phone, issuer.id, paid, at);
        await markBillsPaid(phone, issuer.id).catch(() => 0);
      }
      return NextResponse.json({ status: 'card_payment', message: 'Card bill payment noted' });
    }
    if (kind === 'foreign') {
      await saveUnparsed(phone, { source: 'sms', text, bank: bank?.name || null, at }).catch(() => {});
      return NextResponse.json({ status: 'unread', message: 'Spent in another currency: add the rupee amount yourself' });
    }
    // Money between your own accounts isn't recorded from the receiving side, but the balance it quotes still counts
    const quoted = /\botp/i.test(text) ? null : availableBalance(text);
    if (quoted && bank) await saveBalance(phone, { bankId: bank.id, bankName: bank.name, last4: quoted.last4, balance: quoted.balance, at }).catch(() => {});
    return NextResponse.json(investOutcome === 'added' ? { status: 'investment', message: `Investment updated: ${inv!.name}` } : { status: 'ignored', message: 'Not a transaction' });
  }

  let tx = source === 'email' ? parseBankEmail(raw) : text ? parseTransactionSms(text) : null;
  // Marketing that mentions money is never recorded, nor sent to the AI fallback. If it would have counted, it's
  // listed in the message log, where the person can say it was a payment after all.
  if (!tx && text && (source === 'email' ? isAdEmail(raw) : isAd(text))) {
    const wouldBe = source === 'email' ? readBankEmail(raw) : readTransactionSms(text);
    if (wouldBe && body.dryRun !== true) {
      const at = typeof body.date === 'string' && sentDate(body.date) ? new Date(body.date).getTime() : Date.now();
      await logMessage(phone, { key: text, source, outcome: 'ad', at, tx: wouldBe, itemId: transactionDocId(phone, wouldBe, text), bank: bankFromText(text), text: source === 'sms' ? text : undefined }).catch(() => {});
    }
    return NextResponse.json({ status: 'ignored', message: 'Looks like an ad, not a payment' });
  }
  // Emails never go to the AI fallback (see /privacy); only SMS text does.
  if (!tx && !kind && text && source === 'sms' && /(?:rs\.?|inr|₹)[.:]?\s*[\d,]/i.test(text) && /debit|credit|spent|paid|sent|received/i.test(text)) {
    tx = await parseWithAi(text);
  }
  if (!tx) {
    // A balance update without a transaction ("Your A/c XX1234 balance is Rs 5,000"): keep just the balance
    const onlyBal = text ? availableBalance(text) : null;
    if (onlyBal && body.dryRun !== true) {
      const bank = bankFromText(text) || { id: 'bank', name: 'Bank account' };
      const at = typeof body.date === 'string' && sentDate(body.date) ? new Date(body.date).getTime() : Date.now();
      await saveBalance(phone, { bankId: bank.id, bankName: bank.name, last4: onlyBal.last4, balance: onlyBal.balance, at }).catch(() => {});
      return NextResponse.json({ status: 'balance', message: `Balance updated: ₹${onlyBal.balance.toLocaleString('en-IN')}` });
    }
    // Looked like a payment but wasn't understood: kept (digits masked) so it shows in Wallet → Couldn't read
    if (text && source === 'sms' && body.dryRun !== true && looksLikeTransaction(text)) {
      const arrived = typeof body.date === 'string' && sentDate(body.date) ? new Date(body.date).getTime() : Date.now();
      await saveUnparsed(phone, { source: 'sms', text, bank: bankFromText(text)?.name || null, at: arrived }).catch(() => {});
      return NextResponse.json({ status: 'unread', message: 'Could not read this message' });
    }
    if (investOutcome === 'added') return NextResponse.json({ status: 'investment', message: `Investment updated: ${inv!.name}` });
    return NextResponse.json({ status: 'ignored', message: 'Not a transaction' });
  }
  // Settings "Test" button: confirm the key works and show what would be recorded, without saving
  if (body.dryRun === true) {
    return NextResponse.json({ status: 'test', message: `Works! Would add ₹${tx.amount.toLocaleString('en-IN')} · ${tx.merchant} · ${tx.category}`, ...tx });
  }

  const date = plausibleDate(tx.date, sentDate(body.date) || todayIST(), sentDate(body.date) ? 60 : 400);
  // When the SMS/email arrived (the app sends it for older SMS), used if the text has no time
  const arrivedMs = typeof body.date === 'string' && sentDate(body.date) ? new Date(body.date).getTime() : Date.now();
  // The balance the alert quotes (only the number) and the credit card it was spent on, if any
  const bal = availableBalance(text);
  const bank = bal ? bankFromText(text) || { id: 'bank', name: 'Bank account' } : null;
  if (bal && bank) await saveBalance(phone, { bankId: bank.id, bankName: bank.name, last4: bal.last4, balance: bal.balance, at: arrivedMs }).catch(() => {});
  const outcome = await recordTransaction(phone, tx, { source, dedupText: text, date, time: istParts(arrivedMs).time, card: creditCardOf(text), account: accountLast4(text), bank: bankFromText(text), text });
  const created = outcome === 'added';
  await logMessage(phone, { key: text, source, outcome, at: arrivedMs, tx, itemId: transactionDocId(phone, tx, text), bank: bankFromText(text) }).catch(() => {});

  const label = `₹${tx.amount.toLocaleString('en-IN')} ${tx.type === 'expense' ? 'to' : 'from'} ${tx.merchant}`;
  return created
    ? NextResponse.json({ status: 'added', message: `Added: ${label}`, type: tx.type, amount: tx.amount, merchant: tx.merchant, category: tx.category })
    : NextResponse.json({ status: 'duplicate', message: `Already recorded: ${label}` });
}
