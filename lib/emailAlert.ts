import { alertKind, cleanMerchant, guessCategory, parseDate, parseTime, isAd, readTransactionSms, type ParsedTransaction } from './smsParse';

/**
 * Reads bank and card alert emails from any bank. They state the transaction in a sentence ("₹20 debited
 * from your account…"), in labelled rows ("Amount | ₹20", "To | NAME", "RRN | 6275…"), or both, surrounded
 * by greetings, disclaimers ("never share your OTP") and offers that would make the SMS rules reject the
 * whole message. Only imports the SMS parser (tests load both).
 */

const AMOUNT = /(?:rs\.?|inr|₹)\s*[\d,]+(?:\.\d{1,2})?|[\d,]+(?:\.\d{1,2})?\s*(?:rs\.?|inr|₹)|\b(?:debited|credited)\s+(?:by|with|for)\s+[\d,]+(?:\.\d{1,2})?/i;
const MONEY_WORD = /debit|credit|spent|paid|sent|transferred|refund|reversal|added|received|withdrawn|deducted|purchase|transaction|used for|you(?:'ve| have) made|thank you for using/i;
// Sentences that are never part of the transaction itself.
const NOISE = /\botp\b|one[- ]time password|\boffer\b|\bget (?:rs|inr|₹|flat|up ?to)|\bcashback on\b|limited period|\bvoucher\b|\bcoupon\b|pre-?approved|\bis due\b|due date|\bminimum (?:amount )?due\b|do not reply|unsubscribe|disclaimer|this is a system generated/i;
// "A/c no. XX1234" and "Rs. 250" are not sentence ends.
const NOT_AN_END = /(?:\bno|\brs|\bnos|\ba\/c|\bac|\bvs|\bdt|\bref)\.$/i;

function sentences(text: string): string[] {
  // The subject is a sentence of its own ("A charge on your card without OTP" says nothing about the one below it)
  const parts = text.trim().replace(/([^.!?\s])\s*\n/, '$1. ').replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+(?=[A-Z0-9*])/);
  const out: string[] = [];
  for (const p of parts) {
    if (out.length && NOT_AN_END.test(out[out.length - 1])) out[out.length - 1] += ` ${p}`;
    else out.push(p);
  }
  return out;
}

/** The transaction sentence and the one or two after it (date, ref, merchant), or null if there is none. */
export function alertWindow(text: string): string | null {
  const s = sentences(text);
  const i = s.findIndex(x => AMOUNT.test(x) && MONEY_WORD.test(x) && !NOISE.test(x));
  if (i < 0) return null;
  const picked = [s[i]];
  for (const next of s.slice(i + 1, i + 3)) {
    if (NOISE.test(next) || /^(?:warm )?regards|^sincerely|^if you (?:did not|have not)/i.test(next)) break;
    picked.push(next);
  }
  return picked.join(' ').slice(0, 500);
}

// ---------------------------------------------------------------- labelled rows

type Fields = { amount?: number; date?: string; time?: string; payee?: string; payer?: string; ref?: string };

const ROWS: [keyof Fields, RegExp][] = [
  ['ref', /^(?:upi\s+)?(?:rrn|utr(?:\s*no\.?)?|ref(?:erence)?(?:\s*(?:no\.?|number|id))?|transaction\s*(?:id|ref(?:erence)?(?:\s*no\.?)?)|txn\s*(?:id|ref(?:\s*no\.?)?))\b\s*[:#-]?\s*(.+)$/i],
  ['amount', /^(?:transaction\s+|txn\s+|debit(?:ed)?\s+|credit(?:ed)?\s+)?(?:amount|amt)(?:\s*\([^)]*\))?\b\s*[:-]?\s*(.+)$/i],
  ['date', /^(?:transaction\s+|txn\s+)?date(?:\s*(?:&|and)\s*time)?\b\s*[:-]?\s*(.+)$/i],
  ['time', /^(?:transaction\s+|txn\s+)?time\b\s*[:-]?\s*(.+)$/i],
  ['payee', /^(?:to|paid\s+to|payee(?:\s+name)?|beneficiary(?:\s+name)?|merchant(?:\s+name)?|sent\s+to|transferred\s+to|recipient|at|info)\b\s*[:-]?\s*(.+)$/i],
  ['payer', /^(?:from|received\s+from|sender(?:\s+name)?|remitter(?:\s+name)?|paid\s+by|credited\s+by)\b\s*[:-]?\s*(.+)$/i],
];

/** Labelled rows anywhere in the email, one per line ("Amount ₹20.00", "To ISTHARA PARKS", "RRN 6275…"). */
export function alertFields(text: string): Fields {
  const f: Fields = {};
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+/g, ' ').trim().replace(/^[a-z]\.\s+/, ''); // "b. Sender: …"
    if (!line || line.length > 120) continue;
    for (const [key, re] of ROWS) {
      if (f[key] !== undefined) continue;
      const m = line.match(re);
      if (!m) continue;
      const value = m[1].trim();
      if (key === 'amount') {
        const a = value.match(/(?:₹|rs\.?|inr)?\s*([\d,]+(?:\.\d{1,2})?)/i);
        const n = a ? parseFloat(a[1].replace(/,/g, '')) : NaN;
        if (n > 0) f.amount = n;
      } else if (key === 'date') {
        const d = parseDate(value);
        if (d) f.date = d;
        const t = parseTime(value);
        if (t && !f.time) f.time = t;
      } else if (key === 'time') {
        const t = parseTime(value);
        if (t) f.time = t;
      } else if (key === 'ref') {
        const r = value.match(/\b([A-Za-z0-9]*\d[A-Za-z0-9]{5,})\b/);
        if (r) f.ref = r[1];
      } else if (!/^(?:your|my|the|a\/c|ac\b|account|xx|\*|\d)/i.test(value)) {
        f[key] = value.replace(/\s*\((?:vpa|upi)\b.*$/i, '').slice(0, 60);
      }
      break;
    }
  }
  return f;
}

// Not a completed transaction, even if amounts and "credit" appear (statements, OTPs, reminders, offers).
const NOT_A_TRANSACTION = /\botp\b|one[- ]time password|statement (?:is|for)|e-?statement|is due|due date|payment reminder|minimum (?:amount )?due|\boffer\b|pre-?approved|\bdeclined\b|\bfailed\b|\bunsuccessful\b/i;
const DEBIT_VERB = /\b(?:debited|spent|paid|sent|withdrawn|deducted|purchase|used for a? ?transaction|thank you for using)\b/i;
const CREDIT_VERB = /\b(?:credited|received|deposited|refunded|refund|cashback)\b/i;

/** Money out or in, from whichever verb comes first ("credit card" is not a credit). */
function direction(text: string): 'expense' | 'income' | null {
  const t = text.replace(/credit\s*card/gi, 'card');
  let d = t.search(DEBIT_VERB);
  let c = t.search(CREDIT_VERB);
  if (d < 0 && c < 0) {
    // "A debit transaction has been made…"
    d = t.search(/\bdebit\b/i);
    c = t.search(/\bcredit\b/i);
  }
  if (d < 0 && c < 0) return null;
  if (c < 0 || (d >= 0 && d < c)) return 'expense';
  return 'income';
}

const GENERIC_NAME = /^(?:card \/ upi payment|money received|refund)$/i;

/**
 * The transaction in a bank or card alert email, from any bank, or null. The sentence reader runs first; the
 * labelled rows fill in what it couldn't (payee, reference, date) or stand in when the email has no sentence.
 */
export function parseBankEmail(text: string): ParsedTransaction | null {
  return isAdEmail(text) ? null : readBankEmail(text);
}

/**
 * Marketing from a bank or card sender. Only the subject and the transaction sentence are judged (alerts often
 * carry an offer in the footer), and an email with a bank reference in its rows is never an ad.
 */
export function isAdEmail(text: string): boolean {
  const subject = (text.split('\n')[0] || '').trim();
  return isAd(`${subject}${/[.!?]$/.test(subject) ? '' : '.'} ${alertWindow(text) || ''}`) && !alertFields(text).ref;
}

/** Without the ad check: what an ad would have been recorded as, for the message log. */
export function readBankEmail(text: string): ParsedTransaction | null {
  const subject = text.split('\n')[0] || '';
  const window = alertWindow(text);
  const fromSentence = window ? readTransactionSms(window) : null;
  const fields = alertFields(text);
  // Understood, and not a payment of yours (the rows would repeat the same amount)
  if (window && alertKind(window)) return null;
  // Axis and others send the same table again when a card spend is undone
  const status = text.match(/\btransaction\s+status\s*:?\s*(\w+)/i)?.[1] || '';
  if (/^(?:declin|fail|unsuccess|pend|reject)/i.test(status)) return null;

  let type = fromSentence?.type ?? null;
  let amount = fromSentence?.amount ?? null;
  if (!fromSentence) {
    // Rows only: needs an amount, a direction and something that ties it to a payment.
    if (NOT_A_TRANSACTION.test(subject) || NOT_A_TRANSACTION.test(text.slice(0, 600))) return null;
    if (!fields.amount || !(fields.ref || fields.payee || fields.payer)) return null;
    // A card's table of amount and merchant is a spend
    type = direction(text) || (fields.payee && /credit\s*card/i.test(text) ? 'expense' : null);
    amount = fields.amount;
    if (!type) return null;
  }

  if (/^revers/i.test(status)) type = 'income';

  const named = type === 'expense' ? fields.payee : fields.payer;
  let merchant = fromSentence?.merchant || '';
  if ((!merchant || GENERIC_NAME.test(merchant)) && (named || fields.payee)) merchant = cleanMerchant(named || fields.payee!);
  if (!merchant) merchant = type === 'expense' ? 'Card / UPI payment' : 'Money received';

  return {
    type: type!,
    amount: amount!,
    merchant,
    category: guessCategory(`${merchant} ${text.slice(0, 1500)}`, type!),
    ref: fromSentence?.ref || fields.ref || null,
    date: fromSentence?.date || fields.date || null,
    time: fromSentence?.time || fields.time || null,
  };
}

// ---------------------------------------------------------------- card bills

export type CardBill = { totalDue: number; minDue: number | null; dueDate: string; last4: string | null; /** Co-brand name found in the text ("Swiggy", "Regalia"…) */ product?: string };

const MONEY = String.raw`(?:₹|rs\.?|inr)?\s*([\d,]+(?:\.\d{1,2})?)`;
const TOTAL_DUE = new RegExp(String.raw`\b(?:total\s+(?:amount\s+|amt\.?\s*|payment\s+)?(?:due|dues|payable)|(?<!min(?:imum)?\.?\s{0,2})amount\s+(?:due|payable)|total\s+outstanding|new\s+balance)\b[^\d₹]{0,25}?` + MONEY, 'i');
const MIN_DUE = new RegExp(String.raw`\bmin(?:imum)?\.?\s*(?:amount\s+|amt\.?\s*|payment\s+)?(?:due|dues|payable)\b[^\d₹]{0,25}?` + MONEY, 'i');
const DUE_DATE = /\b(?:(?:payment\s+)?due\s+(?:date|by|on)|pay\s+by)\b\s*(?:is|:|-)?\s*([^\n]{6,40})/i;
const CARD_LAST4 = /\b(?:card|a\/c|account)\b[^\n]{0,30}?(?:ending|no\.?|number)?\s*(?:in|with|:)?\s*(?:x+|\*+|•+)\s*(\d{4})\b|\bending\s+(?:in|with)?\s*(\d{4})\b/i;

/**
 * A credit card bill or statement email: total due, minimum due, due date and the card's last four digits,
 * from sentences or table rows. Null for anything else (alerts, offers) or when the amounts aren't in the email.
 */
export function parseCardBill(text: string): CardBill | null {
  const flat = text.replace(/[ \t]+/g, ' ');
  if (!/statement|\bbill\b/i.test(flat) || !/\bdue\b/i.test(flat)) return null;
  const money = (re: RegExp) => {
    const m = flat.match(re);
    const n = m ? parseFloat(m[1].replace(/,/g, '')) : NaN;
    return n > 0 ? n : null;
  };
  // Statement PDFs (HDFC and others) print the labels on one line and their values on the next
  const table = billTable(flat);
  const totalDue = table?.totalDue ?? money(TOTAL_DUE);
  const dueDate = table?.dueDate ?? parseDate(flat.match(DUE_DATE)?.[1] || '');
  if (!totalDue || !dueDate) return null;
  const card = flat.match(CARD_LAST4);
  const product = flat.match(PRODUCT)?.[1];
  return {
    totalDue, minDue: table?.minDue ?? money(MIN_DUE), dueDate, last4: card ? card[1] || card[2] : null,
    ...(product ? { product: product.replace(/\b\w/g, (c) => c.toUpperCase()) } : {}),
  };
}

/** Co-brand cards ("Swiggy HDFC Bank Credit Card"): the name before the issuer, so the card isn't just "HDFC Bank". */
const PRODUCT = /\b(swiggy|regalia(?: gold| first)?|millennia|moneyback\+?|infinia|diners club(?: privilege| black)?|tata neu(?: infinity| plus)?|indianoil|freedom|pixel|biz power|marriott bonvoy|irctc|shoppers stop|6e rewards|amazon pay|flipkart|myntra)\b[^\n]{0,30}credit card/i;

const BILL_LABELS: { key: 'due' | 'total' | 'min'; re: RegExp }[] = [
  { key: 'min', re: /min(?:imum)?\.?\s+(?:amount\s+)?(?:due|dues|payable)/i },
  { key: 'total', re: /total\s+(?:amount\s+)?(?:due|dues|payable|outstanding)|(?<!min(?:imum)?\.?\s+)amount\s+due/i },
  { key: 'due', re: /(?:payment\s+)?due\s+date/i },
];
const VALUE_TOKEN = /(\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}|\d{1,2}[ -](?:[A-Za-z]{3,9})[ ,.-]+\d{2,4})|(\d[\d,]*\.\d{2})/g;

/** A line with two or more of the bill labels, followed by a line with their values in the same order. */
function billTable(flat: string): { totalDue: number | null; minDue: number | null; dueDate: string | null } | null {
  const lines = flat.split('\n').map((l) => l.trim());
  for (let i = 0; i < lines.length - 1; i++) {
    const found: { key: 'due' | 'total' | 'min'; at: number }[] = [];
    for (const l of BILL_LABELS) {
      // Labels overlap ("Due Date" sits inside "Payment Due Date"); the minimum label contains "due" too
      const m = lines[i].match(l.re);
      if (m && m.index !== undefined) found.push({ key: l.key, at: m.index });
    }
    if (found.length < 2 || /\d/.test(lines[i].replace(/\b(?:\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4})\b/g, ''))) continue;
    found.sort((a, b) => a.at - b.at);
    const values = lines.slice(i + 1, i + 3).find((l) => l && (l.match(VALUE_TOKEN) || []).length >= found.length);
    if (!values) continue;
    const tokens = [...values.matchAll(VALUE_TOKEN)];
    const out = { totalDue: null as number | null, minDue: null as number | null, dueDate: null as string | null };
    found.forEach((f, k) => {
      const t = tokens[k];
      if (!t) return;
      if (f.key === 'due') out.dueDate = t[1] ? parseDate(t[1]) : null;
      else {
        const n = t[2] ? parseFloat(t[2].replace(/,/g, '')) : NaN;
        if (n > 0) { if (f.key === 'total') out.totalDue = n; else out.minDue = n; }
      }
    });
    if (out.totalDue && out.dueDate) return out;
  }
  return null;
}

/** A card company confirming it received your bill payment ("payment … successful at SHOP using your card" isn't one). */
export function isCardPaymentReceived(text: string) {
  return sentences(text).some((s) => alertKind(s) === 'card_payment');
}

/** A spend in another currency: the email doesn't say what it cost in rupees, so it can't be recorded. */
export function isForeignSpend(text: string) {
  return sentences(text).some((s) => alertKind(s) === 'foreign');
}
