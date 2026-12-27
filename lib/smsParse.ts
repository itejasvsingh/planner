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

// ---------------------------------------------------------------- tidying the text

const CUR = String.raw`(?:(?<![a-z])rs\.?|(?<![a-z])inr|₹)`;
const MONEY = CUR + String.raw`\s*[.:-]?\s*\d[\d,]*(?:\.\d{1,2})?`;

/** One line of plain letters: styled Unicode, "Rs..50", "INR Rs.500" and "Rs.1100credited" written the usual way. */
export function normalizeAlert(text: string): string {
  return String(text || '')
    .normalize('NFKC')
    .replace(/[\u200b-\u200f\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\binr\s*rs\b\.?\s*|\brs\.?\s*inr\b\s*/gi, 'Rs ')
    .replace(/\b(rs\.?|inr|₹)[. ]*(?:\.| \.)(\d{1,2})\b(?![\d,.]*\d)/gi, (all, cur, paise) => (/\.\.|\s\./.test(all) ? `${cur} 0.${paise}` : all))
    .replace(/(\d)(credited|debited)\b/gi, '$1 $2')
    .trim();
}

// "Never share your OTP with anyone" at the end of a real alert
const OTP_WARNING = /(?:\b(?:never|do not|don'?t|dont)\s+(?:ever\s+)?(?:share|disclose|reveal)\b[^.!]*|\b(?:bank|we)\b[^.!]{0,30}\b(?:never|not|doesn'?t)\s+asks?\b[^.!]*)[.!]?/gi;
// What to do if it wasn't you: phone numbers and words that aren't part of the payment
const HELP = /(?:\bnot (?:you|u)\b\s*[?,.]|\bif (?:this (?:transaction )?(?:was |is )?|you have )?not (?:done|you|u|initiated|authori[sz]ed|transacted)\b|\bfraud\s*\?|\bto dispute\b|\bfor (?:any )?(?:dispute|details|assistance|(?:further )?quer(?:y|ies))\b|\bcall\s*[\d<+]|\bsms\s*(?:block|blk|stop|no\b)|\bblock a\/c\b|\bto block (?:upi|card|your|\+)|\bto block\+|\b(?:fwd|forward) (?:this )?sms\b|\bhelpline\b|\bto report\b|\bto manage\b|\breport (?:at|immediately)\b).*$/i;

/** The alert without its safety advice, unless that would leave nothing. */
function withoutHelp(t: string): string {
  const s = t.replace(OTP_WARNING, ' ').replace(/\s+/g, ' ').trim();
  const head = s.replace(HELP, '').trim();
  return head.length >= 15 ? head : s;
}

// Balances and limits ("Avl Bal Rs 9,000", "Avlbl Amt:Rs.500.00CR", "(CLR BAL 1250.63CR)") aren't the amount paid
const KIND_OF_BALANCE = String.raw`(?:avl|avbl|avb|avlb|aval|avlbl|avail|available|total|updated|current|curr|new|final|remaining|clear|clr|closing|ledger|credit|cash)`;
const BALANCES = new RegExp(
  String.raw`\b(?:${KIND_OF_BALANCE}[. ]*){0,4}(?:bal(?:ance)?|limit|lmt|(?:avl|avlbl|avail)[. ]*amt|avlb|avl)\b\.?(?:\s+(?:in|of|on|as|for|your|the|a\/c|account|card|is|[x*]+\d*|\d{1,2}-\w{2,3}-\d{2,4}))*\s*[:=-]?\s*(?:${CUR})?\s*[.:]?\s*-?\d[\d,]*(?:\.\d+)?(?:\s*cr\b)?`,
  'gi',
);
// The most an autopay may take, or what it was set up for
const CEILING = new RegExp(String.raw`\b(?:up ?to|max(?:imum)?\.?(?: amount)?(?: of)?)\s*${MONEY}|\b(?:activated|registered|set up)\b[^.]{0,80}?\bfor\s*${MONEY}`, 'gi');

const statement = (t: string) => withoutHelp(t).replace(BALANCES, ' ; ').replace(CEILING, ' ').replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------- ads

// Marketing wording. On its own it proves nothing: real alerts often end with an offer (see `completedPayment`).
const AD = /\b(?:offers?|cashback|rewards?|vouchers?|coupons?|discounts?|\d+\s*% off|congrat\w*|lucky|win|won|jackpot|pre-?approved|eligible|apply now|avail(?!\w|\.?\s*(?:bal|lmt|limit|credit))|(?:shop|buy|order|pay|recharge) now|click|claim|hurry|limited (?:time|period)|exclusive|(?:instant|personal) loan|loan (?:of|up ?to)|t&c|convert\b.{0,120}\b(?:smart ?)?emi|get (?:flat |up ?to |extra )?(?:rs|inr|₹)|(?:purchases?|spends?|orders?|transactions?|payments?) (?:above|over|worth))/i;
// The same words a real alert uses, but about money that hasn't moved
const NOT_YET = /\b(?:get|gets|earn|win|when you|if you (?:pay|spend|shop|use|recharge)|on your next|(?:can|could|may|will|shall|to) be|in (?:just )?\d+ ?(?:min|sec|hour|hr)\w*)\b|\bconvert\b.{0,80}?(?:\brs|\binr|₹)/i;
const MOVED = String.raw`(?:debited|credited|spent|sent|withdrawn|deducted|paid|received|deposited|charged|transferred|refunded|added|used|dr|cr)`;
const MONEY_MOVED = new RegExp(
  String.raw`${MONEY}(?:\/-)?\s+(?:[a-z]+\s+){0,3}?${MOVED}\b|\b${MOVED}\b[.:;]?\s*(?:(?:by|with|for|of)\s+)?(?:${MONEY}|[\d,]+\.\d{1,2}\b)|\b(?:debit|credit)(?:\s+transaction)?\s*(?::|of|for|with amount)\s*${MONEY}|\bus(?:ed|ing)\b[^.]{0,60}\bfor\b[^.]{0,20}${MONEY}`, 'i');
// Card and wallet companies that say it their own way: "Your txn of ₹450 at SHOP on your … card", "Payment of Rs 150
// using … Balance successful at SHOP", "You've fueled up for Rs. 200 at SHOP on card ending XX1234"
const SAID_DONE = new RegExp(
  String.raw`\b(?:payment|transaction|txn|purchase)\b[^.]{0,40}?${MONEY}.{0,120}?\b(?:successful(?:ly)?|success|was made|done at|confirmed)\b|\b(?:payment|transaction|txn)\s+success(?:ful)?\b.{0,30}?${MONEY}|\byour\s+(?:txn|transaction)\s+of\s+${MONEY}\s+(?:at|on)\s.{1,60}?\bon your\b.{1,40}?\bcard\b|${MONEY}\s+(?:at|on)\s.{1,60}?\bon card ending\b|\byou(?:'ve| have) made\b.{0,60}?\b(?:payment|transfer|transaction)\b.{0,10}?${MONEY}`, 'i');
const CARD_APP = new RegExp(String.raw`\byour\s+(?:txn|transaction)\s+of\s+${MONEY}\s+(?:at|on)\s.{1,60}?\bon your\b.{1,40}?\bcard\b`, 'i');
const NOT_DONE = /\b(?:failed|declined|unsuccessful|not (?:be )?processed|pending|could not)\b/i;
// Names the account or card by its last digits, or a payment address
const ACCOUNT_NAMED = /(?:[x*•]+\s*-?|\b(?:ending|a\/c|acct?|account|card|cc)\s*(?:no\.?|number|in|with|:)?\s*)\d{3,4}\b|\bvpa\b|\baccount as cashback\b/i;
// Wallet and UPI app receipts that name no account: "Paid Rs.200 to SHOP"
const RECEIPT = new RegExp(String.raw`^\W*(?:you(?:'|’)?(?:ve| have)\s+)?(?:sent|paid|received)\s+${MONEY}\s+(?:to|from|via)\b`, 'i');

const sentencesOf = (t: string) => t.split(/(?<=[.!?])\s+(?=[A-Z])/);

/** Some sentence says the money has already moved. */
const saysMoved = (t: string) =>
  sentencesOf(t).some((s) => MONEY_MOVED.test(s) && !NOT_YET.test(s)) || (SAID_DONE.test(t) && !NOT_DONE.test(t));

/** The message states that money moved, and on which account or under which reference. */
function completedPayment(t: string): boolean {
  if (RECEIPT.test(t) || CARD_APP.test(t)) return true;
  return saysMoved(t) && (ACCOUNT_NAMED.test(t) || !!parseRef(t));
}

/** Marketing that mentions money ("Rs 500 cashback on your next purchase"), not a payment that happened. */
export function isAd(text: string): boolean {
  const t = normalizeAlert(text);
  return AD.test(t) && !completedPayment(t);
}

// ---------------------------------------------------------------- bank messages that aren't a payment of yours

const OTP = /\botp\d*\b|one[- ]time password/i;
// Counted only when nothing in the message says money has moved ("debited for the EMI due on 05-10" has)
const NOT_COMPLETED = [
  /\b(?:will|shall|to) be (?:auto-?\s?)?(?:debited|deducted|charged|processed)\b/i,
  /\b(?:is|are) due\b/i,
  /\bdue (?:date|on|by)\b/i,
  /\brequest(?:ed)? (?:of|for|money)\b/i,
  /\bhas requested\b/i,
  /\bpayment reminder\b/i,
];
const FAILED = /\b(?:failed|declined|unsuccessful)\b/i;
const NOTICES = [
  // Money you sent, reaching the other person: the debit has its own message
  /\bcredited to (?:the )?beneficiary\b/i,
  /\b(?:neft|rtgs|imps) transaction with reference number\b.{0,120}\bcredited to\b/i,
  /\bhas received\b.{0,40}\bfrom your (?:a\/c|acct?|account)\b/i,
  // Set up, blocked or skipped, not paid
  /\bmandate\b.{0,160}\breceived\b.{0,20}\bfor processing\b/i,
  /\b(?:auto ?-?(?:debit|pay)|payment|bill)\b.{0,120}\bnot processed\b/i,
  /\bis blocked in your\b/i,
  /^\W*reminder\b|\bto avoid (?:service )?charges\b/i,
  // Between your own accounts, seen from the receiving side: the debit is recorded as a transfer
  /\bcredited to your\b.{0,40}\bfrom your\b|\bcredited\b.{0,40}\bsweep\b/i,
  // Fund house confirmations (kept as investments), and interest that stays in a deposit
  /\b(?:sip|purchase|redemption)\b.{0,160}\b(?:nav|folio|units?)\b|\b(?:folio|units? (?:have been )?allot)/i,
  /\binterest\b.{0,40}\bon your\b.{0,30}\bdeposit no\b/i,
  // Receipts from an app or payment company for money taken from a bank account or card, which the bank reports itself
  /\bvia upi from your bank account\b/i,
  /\bpowered by cashfree\b/i,
];
const FOREIGN = /(?:\b(?:usd|eur|gbp|aed|sgd|thb|aud|cad|jpy|chf|hkd|myr|sar|qar|nzd|lkr|npr|bdt|idr|vnd|krw|cny|zar|try|omr|kwd|bhd|sek|nok|dkk|php)\s?|[$€£]\s?)\.?\d|\d\s?(?:usd|eur|gbp|aed|sgd|thb)\b/i;
const YOUR_CARD = String.raw`(?:towards|against|for|on|to|in)\s+(?:your\s+|the\s+)?(?:[\w&]+\s+){0,6}?\w*(?:card|pay later)\b`;
const CARD_PAID = [
  new RegExp(String.raw`\b(?:re)?payment\b.{0,60}?\b(?:received|credited|posted)\b(?:\s+\w+){0,2}?\s+${YOUR_CARD}`, 'i'),
  new RegExp(String.raw`\breceived\s+(?:a\s+|your\s+|the\s+)?payment\b.{0,40}?${YOUR_CARD}`, 'i'),
  new RegExp(String.raw`\breceived\b.{0,30}\bas payment\s+${YOUR_CARD}`, 'i'),
  new RegExp(String.raw`\breceived\b.{0,30}\bcredited to your\b.{0,30}\bcredit card\b`, 'i'),
  new RegExp(String.raw`\bpayment\s+of\b.{0,20}?${YOUR_CARD}.{0,20}?\bhas been received\b`, 'i'),
  /\bcredit card bill (?:was|has been|is) paid\b/i,
  /\bthank you for (?:your |the )?payment\b.{0,80}\bcard\b/i,
];

/**
 * A message that is understood and is not a payment to record: a card company confirming your bill payment
 * ('card_payment': not income), a notice ('notice': codes, confirmations of money already reported, set-ups), or a
 * spend in another currency ('foreign': its rupee amount isn't in the message, so it's shown as unread, never guessed).
 */
export function alertKind(text: string): 'card_payment' | 'notice' | 'foreign' | null {
  const t = normalizeAlert(text);
  if (OTP.test(t.replace(OTP_WARNING, ' '))) return 'notice';
  const s = withoutHelp(t);
  if (!/\b(?:refund|reversal|reversed|cashback|debited|spent)\b/i.test(s) && CARD_PAID.some((re) => re.test(s))) return 'card_payment';
  if (NOTICES.some((re) => re.test(s)) && !/\bdebited (?:with|by|for|from)\b/i.test(s)) return 'notice';
  const body = statement(t);
  if (FOREIGN.test(body) && !AMOUNT.test(body) && /\b(?:spent|debited|used|charged|transaction|txn|purchase)\b/i.test(body)) return 'foreign';
  return null;
}

const AMOUNT = new RegExp(CUR + String.raw`\s*[.:-]?\s*(\d[\d,]*(?:\.\d{1,2})?)`, 'i');
const AMOUNT_AFTER = /(\d[\d,]*(?:\.\d{1,2})?)\s*(?:rs\b\.?|inr\b|₹)/i;
// SBI-style "debited by 1,499.00" with no currency marker
const AMOUNT_AFTER_VERB = /\b(?:debited|credited|spent|paid)\s+(?:by|for|with|of)\s+(\d[\d,]*(?:\.\d{1,2})?)/i;

const OUT = /\b(?:debited|spent|paid|sent|withdrawn|deducted|transferred|charged|used|dr)\b/i;
const IN = /\b(?:credited|received|deposited|refunded|added|cr)\b/i;

/** Money out or in: whichever the message says first ("A/c X is credited … and debited from A/c Y" is money in). */
function directionOf(body: string): 'expense' | 'income' | null {
  const t = body
    .replace(/\b(?:credit|debit)\s*card/gi, 'card')
    .replace(/\binterest\s+paid\b/gi, 'interest')
    .replace(/\bcheque deposits?\b/gi, '')
    .replace(/\bthank you for using\b/gi, 'spent')
    .replace(/\bsent you\b|\btransferred to your\b(?!.*\bfrom your\b)/gi, (m, at: number, all: string) => (OUT.test(all.slice(0, at)) ? m : 'received'));
  if (/\b(?:refund|reversal|reversed|cashback)\b/i.test(t) && /\b(?:credited|received|initiated|reversed|refunded|added|processed|sent to your)\b/i.test(t) && !/\b(?:debited|spent|paid|withdrawn)\b/i.test(t)) return 'income';
  const first = (re: RegExp) => { const i = t.search(re); return i < 0 ? Infinity : i; };
  let out = first(OUT);
  let into = first(IN);
  if (out === into) [out, into] = [first(/\bdebit\b/i), first(/\bcredit\b/i)];
  if (out !== into) return out < into ? 'expense' : 'income';
  return /\bpurchase\b/i.test(t) || SAID_DONE.test(t) ? 'expense' : null;
}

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
    .replace(/(?!^)\b(?:upi|imps|neft|rtgs|pos|ecom|ref|on(?=\s+(?:\d|$))|via|using|txn|a\/c|ac)\b.*$/i, '')
    .replace(/^(?:raz|pay|payu|pyu|ccav|ing|billdesk|www)\*/i, '') // payment company's prefix ("RAZ*SHOP")
    .replace(/[^\w &'.-]|_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  s = s.replace(/^(?:mr|mrs|ms)\.?\s+/i, '');
  s = s.replace(/\s+(?:private limited|pvt\.? ?ltd\.?|limited|ltd\.?)$/i, '');
  s = s.replace(/^[\s.&'-]+|[\s.&'-]+$/g, '');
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

// Where a name stops
const NAME_END = String.raw`(?=\s*(?:[;,(|\n"/]|\.\.|\.\s*(?:[A-Z][a-z]|\d|$)|$)|\.?\s+(?:on\s+(?:\d|date|your|card|[A-Z][a-z]{2}\s\d)|at\s+\d|dt\b|via\b|with\b|using\b|thru\b|through\b|for\s+(?:autopay|emi)|by\s+upi|ref(?:no)?\b|upi\b|rrn\b|utr\b|value\b|bal\b|avl\b|avail|is\b|was\b|has\b|from your\b|linked\b|\d{1,2}[-/]\w{2,3}[-/]\d))`;
const NAME = String.raw`([A-Za-z0-9*][^;,"\n]{0,60}?)`;
const re = (before: string, flags = 'i') => new RegExp(before + NAME + NAME_END, flags);
// A line in the bank's own shorthand: UPI/P2M/427…/SHOP, UPI/DR/D123…/SHOP, IMPS/FDRL/528…/NAME, NEFT/AXP…/NAME
const SLASHED = /\b(?:UPI|IMPS|NEFT|RTGS)(?:\/(?:[A-Z]{2,5}|P2[AMPV]))?\/\s*[A-Z]{0,8}\d{6,}\/\s*([A-Za-z][^/]{1,40}?)(?=\/|\s+(?:on|value|not|avl|bal|for)\b|\.\s|\.?$|\s*\()/i;
const HYPHENED = /\b(?:NEFT|RTGS|IMPS|FT)(?:\s*Cr)?-\s*(?:[A-Z]{0,8}\d[A-Z0-9]*-(?:BSE-[X\d]+\s*-)?)?\s*([A-Za-z][^-]{2,40}?)(?=-|\.\s|\.[A-Z]|$|\s+Avl)/i;
// "VPA shop@ybl THE SHOP on 01-10-26", "VPA shop@ybl (The Shop)": the name after the UPI address
const VPA_NAMED = /\bvpa\s+[\w.-]+@\w+(?:\s*\(\s*|\s+)(?!on\b|ref\b|\(?upi\b|is\b|via\b)([A-Za-z][^()]{1,50}?)\)?(?=\s+on\s+\d|\s*\(|\.|$)/i;
const VPA = /\b(?:to|towards|from|by|at|linked(?: to)?)\s+(?:a\/c linked to\s+)?(?:vpa\s+)?\**([\w.-]+)@/i;
const OUT_NAMES = [
  VPA_NAMED,
  /\bmerchant(?: name)?\s*:\s*([A-Za-z][^:]{1,40}?)(?=\s+\w+(?:\s+\w+)?\s*:|\s+sihub\b|$)/i,
  SLASHED,
  /[;.]\s*(?:rs\.?\s*)?([A-Za-z][^;.\n]+?)\s+credited\b/i, // "...debited; MERCHANT credited"
  re(String.raw`\btrf to\s+`),
  /\bupi-\d{6,}-([A-Za-z][^.]{1,40})/i,
  HYPHENED,
  VPA,
  /@UPI_([A-Za-z][^\d]{1,40}?)(?=\s+\d)/, // YES Bank cards
  re(String.raw`(?:\bat|(?<![\w.])@)\s*\.*\s*(?!merchant site)(?=[A-Za-z0-9]*[A-Za-z])`),
  re(String.raw`\bon\s+\d{1,2}[-/]\w{2,3}[-/]\d{2,4}\s+(?:on|at)\s+(?=[A-Za-z])`),
  /(?:\bIST|\d{2}:\d{2}:\d{2})\s+(?!IST\b)([A-Za-z][^/;]{1,40}?)\s*[/;.\s]*$/, // Axis cards: "… 09:43:27 IST SHOP Avl Limit"
  /\b[Aa]\/[Cc] no\. \S+ on ([A-Z][A-Za-z0-9 &.*'-]{1,40}?)\s+\d{2}-\d{2}-\d{4}/,
  re(String.raw`\binfo\s*[:-]?\s*(?:n?ach\*|bil\*|inf\*)?(?!upi|imps|neft)`),
  /\bby mb \d+\s+([A-Za-z][^,]{1,40})/i,
  re(String.raw`\b(?:trf |transferred )?(?:towards|to)\b\s*:?\s*(?!(?:rs|inr|using|your|the|a|be|a\/c|ac|acct)\b)(?=[A-Za-z0-9*.]*[A-Za-z@])`),
  re(String.raw`\bsuccessful (?:at|to)\s+`),
  re(String.raw`${MONEY}\s+(?:for|on)\s+(?=[A-Za-z])(?!(?:your|a\/c|ac|acct|txn|upi)\b)`),
  re(String.raw`\btxn\s+\w+\s+on\s+`),
  re(String.raw`\bwallet for\s+`),
  re(String.raw`\bon\s+(?=[A-Za-z][\w.*-]*\.(?:com|in|org|net)\b)`),
  re(String.raw`\bfor\s+(?!(?:rs|inr|using|your|the|a|an|upi|txn|any|emi|order)\b)(?=[A-Za-z])`),
  re(String.raw`\bdebit:\s*${MONEY}\s+(?!a\/c)`),
];
const IN_NAMES = [
  VPA_NAMED,
  SLASHED,
  HYPHENED,
  /\blinked to (?:mobile|vpa)\s+[xX*\d]*\s*[-–]\s*([A-Za-z][^()]{1,40}?)(?=\s*\()/i,
  VPA,
  /--\s*(?!credit of)([A-Za-z][^/(]{2,40}?)(?=\s*(?:\(|$))/i,
  /\bfrom account \S+?\/([A-Za-z][^(]{1,40}?)(?=\s*\()/i,
  /\bfrom\s+\S+\s+a\/c\s+\S+\s+of\s+([A-Za-z][A-Za-z .]{1,40}?)(?=\s*\.|$)/i,
  /\bsent by\s+([A-Za-z][^.]{1,40}?)(?=\s+on\b|\.)/i,
  /\bfrom merchant\s*:?\s*([A-Za-z][^.]{1,40}?)(?=\s+(?:on|date|please)\b|\.|$)/i,
  re(String.raw`\bfrom\s*:?\s*(?:beneficiary\s+)?(?!(?:your|a\/c|ac|acct|account|cash|rs|inr|the|neft)\b)(?=[A-Za-z0-9.*-]*[A-Za-z@])`),
  /\d\/([A-Za-z][A-Za-z ]{2,40}?)(?=\s*(?:\.|$))/,
  re(String.raw`\bby\.?\s*(?!(?:your|a\/c|ac|acct|an|rs|inr|neft|imps|rtgs|upi|cash|transfer|\d|you)\b)(?=[A-Za-z])`),
  re(String.raw`\bach\*`),
  re(String.raw`\bach credit:`),
  re(String.raw`\bpurchase of .{3,30}? at\s+`),
];
const NOT_A_NAME = /^(?:your|you\b|a\/c|ac\b|acct?\b|account|xx|x+\d|\*|the$|rs\b|inr\b|an?$|block\s+(?:upi|card|your)|report|dispute|upi\b|imps\b|neft\b|rtgs\b|si$|beneficiary|mobile|linked|card(?:\s|$)|debit ?card|be\b|atm$|\d{1,9}$|\d{11,}$|sms\b|call\b|s\.?i\.?$|rrn\b|ref\b|mob bk\b|by\b|any\b|[a-z]{2,4}\d+$)/i;

/** What to call it when no person or shop is named. */
function plainName(t: string, type: 'expense' | 'income'): string {
  if (type === 'expense') {
    if (/\bwithdrawn\b|\batm\b|cash\s*wdl\b|\bcam\*|\bcash withdrawal\b/i.test(t)) return 'ATM withdrawal';
    const to = t.match(/\b(?:a\/c|acct|account)\b(?:\s*no\.?)?\s*[x*]+(\d{3,5})\s+(?:is\s+)?credited\b|\bcredited to\s+(?:a\/c|acct|account)\b(?:\s*no\.?)?\s*[x*]+(\d{3,5})/i);
    if (!to && /\bapay (?:wallet|balance)\b/i.test(t)) return 'Amazon Pay';
    return to ? `Transfer to A/c ${(to[1] || to[2]).slice(-4)}` : '';
  }
  if (/\binterest\b/i.test(t)) return 'Interest';
  if (/\bcash\b(?!back).{0,20}\bdeposit|\bdeposited\b.{0,12}\bcash\b|\bvia cdm\b|\bcash acceptor\b/i.test(t)) return 'Cash deposit';
  if (/\bcashback\b/i.test(t)) return 'Cashback';
  if (/\b(?:refund|reversal|reversed)\b/i.test(t)) return 'Refund';
  if (/\bsalary\b|\bsal\b/i.test(t)) return 'Salary';
  return '';
}

function parseMerchant(text: string, type: 'expense' | 'income'): string {
  const labelled = text.match(type === 'expense' ? LABELLED_TO : LABELLED_FROM);
  if (labelled) {
    const name = cleanMerchant(labelled[1]);
    if (name && !NOT_A_NAME.test(name)) return name;
  }
  // Interest and cash have no other side: "for Interest paid till…", "using cash deposit machine at…"
  const plain = plainName(text, type);
  if (/^(?:Interest|Cash deposit|ATM withdrawal)$/.test(plain)) return plain;
  for (const p of type === 'expense' ? OUT_NAMES : IN_NAMES) {
    const m = text.match(p);
    if (!m) continue;
    const raw = m[1].trim();
    if (NOT_A_NAME.test(raw)) continue;
    const name = cleanMerchant(raw);
    if (name && !NOT_A_NAME.test(name)) return name;
  }
  return plain;
}

function parseRef(text: string): string | null {
  const m =
    text.match(/\b(?:upi\s*)?ref(?:erence)?\.?\s*(?:no\.?|number|id)?\s*(?:is\s*)?[:.\-]?\s*(\d{6,})/i) ||
    text.match(/\b(?:rrn|utr)\b\s*(?:no\.?|number)?\s*[:.\-]?\s*(\d{6,})/i) ||
    // must contain a digit, so "transaction reference" isn't read as an id
    text.match(/\b(?:txn|transaction)\s*(?:id|no\.?)?\s*[:.\-]?\s*((?=[A-Z0-9]*\d)[A-Z0-9]{8,})/i) ||
    text.match(/\bimps\s*(?:ref)?\s*[:.\-]?\s*(\d{6,})/i) ||
    // "UPI:568069174081", "via UPI 0000…", "UPI/DR/651122781360/", "IMPS/P2A/510048508040/", "RRN-0000…"
    text.match(/\bupi\s*[:-]?\s*(\d{12})\b/i) ||
    text.match(/\b(?:upi|imps)(?:\/[a-z0-9]{2,5})?\/\s*(\d{12})\b/i) ||
    text.match(/\brrn\s*[:.-]*\s*(\d{6,})/i);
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
  const t = normalizeAlert(text);
  if (!t || alertKind(t)) return null;
  const body = statement(t);
  if (FAILED.test(body) || (NOT_COMPLETED.some((re) => re.test(body)) && !saysMoved(body))) return null;

  const type = directionOf(body);
  if (!type) return null;
  const amount = parseAmount(body);
  if (!amount) return null;

  const merchant = parseMerchant(body, type);
  return {
    type,
    amount,
    merchant: merchant || (type === 'expense' ? 'Card / UPI payment' : 'Money received'),
    category: guessCategory(`${merchant} ${t}`, type),
    ref: parseRef(t),
    // Not the day an EMI is due or an offer ends
    date: parseDate(body.replace(/\b(?:due (?:on|by)|till|until|valid (?:till|up ?to)|pay by)\s+\S+/gi, ' ')),
    time: parseTime(body),
  };
}
