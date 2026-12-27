/**
 * Rule-based parser for Indian bank / UPI / card transaction SMS and alert text.
 * Returns null for anything that is not a completed debit or credit (OTPs, reminders, offers, balances).
 */

export type ParsedTransaction = {
  type: 'expense' | 'income';
  amount: number;
  merchant: string;
  category: string;
  /** Bank / UPI reference, used to de-duplicate the same payment arriving twice. */
  ref: string | null;
  /** YYYY-MM-DD if the message carries a date, else null (caller uses "today"). */
  date: string | null;
  /** HH:MM (24-hour) if the message carries a time, else null (caller uses when it arrived). */
  time: string | null;
};

const AMOUNT = /(?:rs\.?|inr|₹)[.:]?\s*([\d,]+(?:\.\d{1,2})?)/i;
const AMOUNT_AFTER = /([\d,]+(?:\.\d{1,2})?)\s*(?:rs\.?|inr|₹)/i;
// SBI-style "debited by 1,499.00" with no currency marker
const AMOUNT_AFTER_VERB = /\b(?:debited|credited|spent|paid)\s+(?:by|for|with|of)\s+([\d,]+(?:\.\d{1,2})?)/i;

const NOT_A_TRANSACTION = [
  /\botp\b/i,
  /one[- ]time password/i,
  /\bwill be (?:debited|deducted|charged)\b/i,
  /\b(?:is|are) due\b/i,
  /\bdue (?:date|on|by)\b/i,
  /\brequest(?:ed)? (?:of|for|money)\b/i,
  /\bhas requested\b/i,
  /\bpayment reminder\b/i,
  /\b(?:failed|declined|unsuccessful|reversed)\b/i,
];

// ---------------------------------------------------------------- ads

// Marketing wording. On its own it proves nothing: real alerts often end with an offer (see `completedPayment`).
const AD = /\b(?:offers?|cashback|rewards?|vouchers?|coupons?|discounts?|\d+\s*% off|congrat\w*|lucky|win|won|jackpot|pre-?approved|eligible|apply now|avail(?!\w|\.?\s*(?:bal|lmt|limit|credit))|(?:shop|buy|order|pay|recharge) now|click|claim|hurry|limited (?:time|period)|exclusive|(?:instant|personal) loan|loan (?:of|up ?to)|t&c|convert\b.{0,80}\bemi|get (?:flat |up ?to |extra )?(?:rs|inr|₹)|(?:purchases?|spends?|orders?|transactions?|payments?) (?:above|over|worth))/i;
// The same words a real alert uses, but about money that hasn't moved
const NOT_YET = /\b(?:get|gets|earn|win|when you|if you (?:pay|spend|shop|use|recharge)|on your next|(?:can|could|may|will|shall|to) be|in (?:just )?\d+ ?(?:min|sec|hour|hr)\w*)\b/i;
const MONEY = String.raw`(?:rs\.?|inr|₹)[.:]?\s*[\d,]+(?:\.\d{1,2})?`;
const MOVED = String.raw`(?:debited|credited|spent|sent|withdrawn|deducted|paid|received|deposited|charged|transferred|refunded)`;
const MONEY_MOVED = new RegExp(String.raw`${MONEY}\s+(?:[a-z]+\s+){0,3}?${MOVED}\b|\b${MOVED}\s+(?:(?:by|with|for|of)\s+)?(?:${MONEY}|[\d,]+\.\d{2})|\bus(?:ed|ing)\b[^.]{0,60}\bfor\b[^.]{0,20}${MONEY}`, 'i');
// Names the account or card by its last digits, or a payment address
const ACCOUNT_NAMED = /(?:[x*•]+\s*-?|\b(?:ending|a\/c|ac|account)\s*(?:no\.?|number|in|with|:)?\s*)\d{3,4}\b|\bvpa\b/i;
// Wallet and UPI app receipts that name no account: "Paid Rs.200 to SHOP"
const RECEIPT = new RegExp(String.raw`^\W*(?:sent|paid|received)\s+${MONEY}\s+(?:to|from)\b`, 'i');

/** The message states that money moved, and on which account or under which reference. */
function completedPayment(t: string): boolean {
  if (RECEIPT.test(t)) return true;
  const moved = t.split(/(?<=[.!?])\s+(?=[A-Z])/).some((s) => MONEY_MOVED.test(s) && !NOT_YET.test(s));
  return moved && (ACCOUNT_NAMED.test(t) || !!parseRef(t));
}

/** Marketing that mentions money ("Rs 500 cashback on your next purchase"), not a payment that happened. */
export function isAd(text: string): boolean {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return AD.test(t) && !completedPayment(t);
}

const DEBIT = /\b(?:debited|spent|paid|sent|withdrawn|deducted|purchase|txn of|charged|dr\b|debit(?:ed)? (?:by|for|with)|thank you for using|(?:has been )?used for a? ?transaction)/i;
const CREDIT = /\b(?:credited|received|deposited|refund(?:ed)?|cashback|cr\b)/i;

const CATEGORY_KEYWORDS: [string, RegExp][] = [
  ['Food & Dining', /swiggy|zomato|eatsure|domino|pizza|kfc|mcdonald|starbucks|cafe|restaurant|food/i],
  ['Groceries', /blinkit|zepto|bigbasket|instamart|dmart|grofers|jiomart|grocery|supermarket/i],
  ['Transport', /uber|\bola\b|rapido|irctc|redbus|metro|fastag|petrol|fuel|indigo|air ?india|vistara|makemytrip|goibibo/i],
  ['Shopping', /amazon|flipkart|myntra|ajio|nykaa|meesho|tata ?cliq|croma|reliance digital/i],
  ['Bills & Recharge', /airtel|jio|\bvi\b|vodafone|bsnl|recharge|electricity|bescom|tata ?power|broadband|act fibernet|bill ?desk|billpay/i],
  ['Entertainment', /netflix|spotify|hotstar|prime video|youtube|bookmyshow|pvr|inox|steam|playstation/i],
  ['Health', /pharm|apollo|medplus|1mg|practo|hospital|clinic|cult\.?fit|gym/i],
  ['Education', /udemy|coursera|byju|unacademy|school|college|university|tuition/i],
];

function parseAmount(text: string): number | null {
  const m = text.match(AMOUNT) || text.match(AMOUNT_AFTER) || text.match(AMOUNT_AFTER_VERB);
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function cleanMerchant(raw: string): string {
  let s = raw
    .replace(/@[\w.-]+/g, '') // VPA handle suffix
    .replace(/\b(?:upi|imps|neft|rtgs|pos|ecom|ref|on|via|using|txn|a\/c|ac)\b.*$/i, '')
    .replace(/[^\w &'.-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  s = s.replace(/^(?:mr|mrs|ms)\.?\s+/i, '');
  s = s.replace(/\s+(?:private limited|pvt\.? ?ltd\.?|limited|ltd\.?)$/i, '');
  if (!s) return '';
  // ALL-CAPS bank text → "Isthara Parks"
  if (s === s.toUpperCase()) s = s.toLowerCase();
  return s.length > 40 ? s.slice(0, 40).trim() : s.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

// Email alerts laid out as a table ("To | ISTHARA PARKS PRIVATE LIMITED", "RRN | 6275…") read as
// "To ISTHARA PARKS PRIVATE LIMITED RRN 6275…" once flattened: an upper-case name followed by the next label.
const NEXT_LABEL = String.raw`(?=\s+(?:RRN|UTR|Ref(?:erence)?|UPI|Txn|Transaction|Date|Amount|Account|A\/c|Best|Regards|Thank)\b|\s*$)`;
const LABELLED_TO = new RegExp(String.raw`\bTo\s*:?\s+([A-Z][A-Z0-9&.'-]*(?:\s+[A-Z0-9&.'-]+){0,6}?)` + NEXT_LABEL);
const LABELLED_FROM = new RegExp(String.raw`\bFrom\s*:?\s+([A-Z][A-Z0-9&.'-]*(?:\s+[A-Z0-9&.'-]+){0,6}?)` + NEXT_LABEL);

function parseMerchant(text: string, type: 'expense' | 'income'): string {
  const labelled = text.match(type === 'expense' ? LABELLED_TO : LABELLED_FROM);
  if (labelled) {
    const name = cleanMerchant(labelled[1]);
    if (name && !/^(?:your|a\/c|ac|account|xx)/i.test(name)) return name;
  }
  const patterns: RegExp[] =
    type === 'expense'
      ? [
          /\btrf to\s+([^.\n]+?)(?:\s+refno|\s+ref|\.|$)/i,
          /\bto\s+vpa\s+([\w.@-]+)/i,
          /;\s*([A-Za-z][^;.\n]+?)\s+credited/i, // "...debited; MERCHANT credited"
          /\b(?:at|to|towards|for)\s+(?!(?:rs|inr|using|your|the|a)\b)([A-Za-z][^.\n]{1,40}?)(?:\s+on\s|\s+via\s|\s+using\s|\s+ref|\s+upi|\.|,|$)/i,
          /\binfo:?\s*(?:upi\/)?(?:p2[am]\/)?(?:\d+\/)?([A-Za-z][\w &.-]{1,40})/i,
        ]
      : [
          /\bfrom\s+vpa\s+([\w.@-]+)/i,
          /\b(?:from|by)\s+([A-Za-z][^.\n]{1,40}?)(?:\s+on\s|\s+via\s|\s+ref|\s+upi|\.|,|$)/i,
        ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      const name = cleanMerchant(m[1]);
      if (name && !/^(?:your|a\/c|ac|account|xx|\*)/i.test(name)) return name;
    }
  }
  return '';
}

function parseRef(text: string): string | null {
  const m =
    text.match(/\b(?:upi\s*)?ref(?:erence)?\.?\s*(?:no\.?|number|id)?\s*(?:is\s*)?[:.\-]?\s*(\d{6,})/i) ||
    text.match(/\b(?:rrn|utr)\b\s*(?:no\.?|number)?\s*[:.\-]?\s*(\d{6,})/i) ||
    // must contain a digit, so "transaction reference" isn't read as an id
    text.match(/\b(?:txn|transaction)\s*(?:id|no\.?)?\s*[:.\-]?\s*((?=[A-Z0-9]*\d)[A-Z0-9]{8,})/i) ||
    text.match(/\bimps\s*(?:ref)?\s*[:.\-]?\s*(\d{6,})/i);
  return m ? m[1] : null;
}

export function parseDate(text: string): string | null {
  const months: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const pad = (n: number) => String(n).padStart(2, '0');
  const fullYear = (y: number) => (y < 100 ? 2000 + y : y);
  let m = text.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/);
  if (m) {
    const d = +m[1], mo = +m[2], y = fullYear(+m[3]);
    if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) return `${y}-${pad(mo)}-${pad(d)}`;
  }
  // "08 Nov 2026", "08-Nov-26", "08 Nov, 2026"
  m = text.match(/\b(\d{1,2})[- ]?([A-Za-z]{3})[a-z]*\.?(?:[- ]|, ?)?(\d{2,4})\b/);
  if (m && months[m[2].toLowerCase()]) {
    const d = +m[1], y = fullYear(+m[3]);
    if (d >= 1 && d <= 31) return `${y}-${pad(months[m[2].toLowerCase()])}-${pad(d)}`;
  }
  // Month first, as many card emails write it: "Sep 29, 2026", "October 2 2026"
  m = text.match(/\b([A-Za-z]{3})[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})\b/);
  if (m && months[m[1].toLowerCase()]) {
    const d = +m[2];
    if (d >= 1 && d <= 31) return `${m[3]}-${pad(months[m[1].toLowerCase()])}-${pad(d)}`;
  }
  // ISO "2026-10-02"
  m = text.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (m && +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1 && +m[3] <= 31) return `${m[1]}-${m[2]}-${m[3]}`;
  return null;
}

/** "14:22:11", "9:15 AM", "09.15 pm" → "14:22" / "09:15" / "21:15". */
export function parseTime(text: string): string | null {
  const m = String(text || '').match(/\b([01]?\d|2[0-3])[:.]([0-5]\d)(?::[0-5]\d)?\s*(am|pm|a\.m\.|p\.m\.)?(?![\d.])/i);
  if (!m) return null;
  let h = +m[1];
  const mer = m[3]?.toLowerCase().replace(/\./g, '');
  if (mer) {
    if (h < 1 || h > 12) return null;
    if (mer === 'pm' && h < 12) h += 12;
    if (mer === 'am' && h === 12) h = 0;
  } else if (!/:/.test(m[0])) {
    return null; // "09.15" without am/pm is more likely an amount than a time
  }
  return `${String(h).padStart(2, '0')}:${m[2]}`;
}

export function guessCategory(text: string, type: 'expense' | 'income'): string {
  if (type === 'income') {
    if (/salary|payroll/i.test(text)) return 'Salary';
    if (/refund|cashback|reversal/i.test(text)) return 'Refund';
    return 'Money Received';
  }
  for (const [name, re] of CATEGORY_KEYWORDS) if (re.test(text)) return name;
  return 'Other';
}

export function parseTransactionSms(text: string): ParsedTransaction | null {
  return isAd(text) ? null : readTransactionSms(text);
}

/** Without the ad check: what an ad would have been recorded as, for the message log. */
export function readTransactionSms(text: string): ParsedTransaction | null {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t || NOT_A_TRANSACTION.some((re) => re.test(t))) return null;

  const isDebit = DEBIT.test(t);
  const isCredit = CREDIT.test(t);
  // "Rs 500 debited ... MERCHANT credited" is a debit; plain "credited to your a/c" is income
  let type: 'expense' | 'income' | null = null;
  if (isDebit) type = 'expense';
  else if (isCredit) type = 'income';
  if (!type) return null;

  const amount = parseAmount(t);
  if (!amount) return null;

  const merchant = parseMerchant(t, type);
  return {
    type,
    amount,
    merchant: merchant || (type === 'expense' ? 'Card / UPI payment' : 'Money received'),
    category: guessCategory(`${merchant} ${t}`, type),
    ref: parseRef(t),
    date: parseDate(t),
    time: parseTime(t),
  };
}
