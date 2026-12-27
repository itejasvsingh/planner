import { BANKS } from './bankSenders';

/**
 * Account details in bank and card messages (SMS or email text), beyond the transaction itself:
 * the available balance an alert quotes, which account or credit card it's about, and how much a
 * card payment confirmation says was paid. Only these numbers are kept, never the message.
 */

const AMOUNT = String.raw`(?:₹|rs\.?|inr)[.:]?\s*([\d,]+(?:\.\d{1,2})?)`;
// After a balance label the currency is sometimes left out ("Avl Bal: 12,345.67"): then the number must look like
// money (commas or paise), so a date or an account number isn't taken for it
const BAL_AMOUNT = String.raw`(?:(?:₹|rs\.?|inr)[.:]?\s*([\d,]+(?:\.\d{1,2})?)|(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+\.\d{2})(?![\d/-]))`;
// "Avl Bal Rs 12,345.67", "Available Balance: INR 5,000", "A/c balance is Rs.100", "Avbl Bal", "Clr Bal", "Bal: INR 2,000",
// "balance in your account is Rs 50", "Updated Bal:Rs 900", "New Bal", "Total Avail.bal INR", "balance of Rs 10",
// "Avl Bal: 12,345.67" (but not "Avl Lmt" or "minimum balance charges")
const BALANCE = new RegExp(
  String.raw`\b(?:(?:avl|avbl|avlbl|avail|aval|available|a\/c|account|acct|clr|clear|closing|total|ledger|net\s+avl|updated|new|current|curr|effective|total\s+avail)\.?\s*)?bal(?:ance)?\.?(?:\s+(?:in\s+(?:your\s+)?(?:a\/c|account)(?:\s+\S+)?|as\s+on\s+\S+|of|for\s+(?:a\/c|account)\s+\S+))?(?:\s+is)?\s*(?::|-|=)?\s*` + BAL_AMOUNT,
  'i',
);
// "A/c XX1234", "Acct no. 15XXXXX0000", "A/c 074-260***-006", "account ending with 5678", "Acc No. XXXXX111111"
const ACCOUNT = /(?:\ba\/c|\bacct?\b|\baccount\b|\bac\b)\.?(?:\s*(?:no|number)\b)?[\s.:]*(?:ending\s*(?:in|with)?\s*)?((?:[\dx-]*[x*•.]+[-\dx*•.]*|(?!1800|1860)\d{4,6}|(?!1800|1860)\d{9,18}|[\d-]*\d)?\d{3,})\b(?![/:]\d)/gi;
// Banks that leave the word out: Kotak "from XXXXXX9722", Equitas "from Equitas-1234"
const BARE_ACCOUNT = /\bfrom\s+(?:x{2,}|equitas-)(\d{3,4})\b/i;
const CARD_LAST4 = /\b\w*card\b[^\n]{0,30}?(?:ending|no\.?|number)?\s*(?:in|with|:)?\s*(?:x+|\*+|•+)\s*(\d{4})\b|\bcard\b[^\n]{0,30}?\bending\s+(?:in|with)?\s*(\d{4})\b|\b\w*card\s+(?:(?:no\.?|number|ending|in|with)\s*)*(\d{4})\b|\b(?:block\w*)?cc\s+x*(\d{4})\b/i;

const toNumber = (s: string) => parseFloat(s.replace(/,/g, ''));

/** The account's last digits a message mentions ("A/c XX1234", "account ending 1234"). */
export function accountLast4(text: string): string | null {
  for (const m of text.matchAll(ACCOUNT)) {
    // Only what follows the last hidden part: "074-260***-006" is 006
    const digits = m[1].match(/\d+$/)?.[0] || '';
    if (digits.length >= 3) return digits.slice(-4);
  }
  return text.match(BARE_ACCOUNT)?.[1] || null;
}

/** The available balance an account alert quotes, with the account's last digits when given. */
export function availableBalance(text: string): { balance: number; last4: string | null } | null {
  const m = text.match(BALANCE);
  if (!m) return null;
  const balance = toNumber(m[1] || m[2]);
  if (!Number.isFinite(balance)) return null;
  // A credit card's available limit, or a loan's outstanding, isn't a bank balance
  if (/credit\s*card/i.test(text) && !/\ba\/c\b|savings|current\s+a/i.test(text)) return null;
  if (/\b(?:loan|emi|outstanding|minimum\s+balance)\b/i.test(m[0] + text.slice(Math.max(0, (m.index || 0) - 25), m.index || 0))) return null;
  return { balance, last4: accountLast4(text) };
}

// A card that has a limit, or that's blocked as a "CC", is a credit card even when the alert just says "Card"
const CREDIT_CARD = /credit\s*card|\bcc\b|\b(?:bob|one)card\b|\bcard\b.*\b(?:avl|avlb|avail|available)\.?\s*(?:credit\s+)?(?:lmt|limit)\b|\bblock\w*cc\b/i;

/** The credit card a spend alert is about (its last four digits), or null for bank accounts and debit cards. */
export function creditCardOf(text: string): { last4: string } | null {
  const t = text.normalize('NFKC').replace(/\s+/g, ' ');
  if (!CREDIT_CARD.test(t) || /(?:debit|prepaid)\s*card/i.test(t)) return null;
  const m = t.match(CARD_LAST4);
  const last4 = m ? m[1] || m[2] || m[3] || m[4] : null;
  return last4 ? { last4 } : null;
}

/** "Thank you for your payment of Rs 12,450.50 towards your card": the amount paid. */
export function cardPaymentAmount(text: string): number | null {
  const m = text.match(new RegExp(String.raw`\bpayment\b[^.\n]{0,40}?` + AMOUNT, 'i')) || text.match(new RegExp(AMOUNT + String.raw`[^.\n]{0,60}?\b(?:payment|received|credited)\b`, 'i'));
  const n = m ? toNumber(m[1]) : NaN;
  return n > 0 ? n : null;
}

// How banks name themselves in SMS, for messages that have no sender address
const SMS_NAMES: Record<string, string[]> = {
  hdfc: ['HDFC'], icici: ['ICICI'], sbi: ['SBI', 'State Bank', 'State Bank of India'], sbicard: ['SBI Card'], axis: ['Axis'], kotak: ['Kotak'],
  yes: ['YES Bank'], idfc: ['IDFC'], indusind: ['IndusInd'], au: ['AU Bank', 'AU Small Finance'], federal: ['Federal Bank'],
  bob: ['Bank of Baroda', 'BOB', 'BOBCARD'], pnb: ['PNB', 'Punjab National'], canara: ['Canara'], union: ['Union Bank', 'Union Bank of India'],
  boi: ['Bank of India', 'BOI'], idbi: ['IDBI'], rbl: ['RBL'], bandhan: ['Bandhan'], iob: ['IOB'], indian: ['Indian Bank'],
  sc: ['StanChart', 'SCB', 'Standard Chartered'], hsbc: ['HSBC'], citi: ['Citi'], dbs: ['DBS'], amex: ['Amex', 'American Express'],
  onecard: ['OneCard'], slice: ['slice'], jupiter: ['Jupiter'], fi: ['Fi Money'], dcb: ['DCB'],
};

// Banks with no entry in BANKS (their emails come through ".bank.in"): the id only has to stay the same
const OTHER_BANKS: Record<string, string[]> = {
  'Bank of Maharashtra': ['Bank of Maharashtra', 'MAHABK'], 'Central Bank of India': ['Central Bank of India', 'CBoI', 'CENTBK'],
  'UCO Bank': ['UCO Bank', 'UCOBNK'], 'Punjab & Sind Bank': ['Punjab & Sind Bank', 'Punjab&Sind Bank', 'PSBANK'],
  'South Indian Bank': ['South Indian Bank', 'SIBSMS'], 'Karnataka Bank': ['Karnataka Bank', 'KBLBNK'], 'Karur Vysya Bank': ['Karur Vysya Bank', 'KVBANK'],
  'City Union Bank': ['City Union Bank', 'CUB', 'CUBANK'], 'J&K Bank': ['J&K Bank', 'JK BANK', 'JKBANK'], 'Tamilnad Mercantile Bank': ['Tamilnad Mercantile Bank', 'TMB', 'TMBANK'],
  'Dhanlaxmi Bank': ['Dhanlaxmi Bank', 'DhanlaxmiBank', 'DHANBK'], 'CSB Bank': ['CSB Bank', 'CSBBNK'], 'Saraswat Bank': ['Saraswat Bank', 'SARBNK'], 'SVC Bank': ['SVC Bank', 'SVCBNK'],
  'Equitas Small Finance Bank': ['Equitas', 'EQUTAS'], 'Ujjivan Small Finance Bank': ['Ujjivan', 'UJJIVN'], 'Jana Small Finance Bank': ['JANA SFB', 'JSFB', 'JANABK'],
  'Suryoday Small Finance Bank': ['Suryoday', 'SSFBNK'], 'Utkarsh Small Finance Bank': ['Utkarsh', 'UTKSFB'], 'ESAF Small Finance Bank': ['ESAF', 'ESAFBK'],
  'Kerala Gramin Bank': ['Kerala Gramin', 'KGBANK'], 'Airtel Payments Bank': ['Airtel Payments Bank', 'AIRBNK'], 'India Post Payments Bank': ['India Post Payments', 'IPPB', 'IPBMSG'],
  'NSDL Payments Bank': ['NSDLPB', 'NSDL Payments'], 'Paytm Payments Bank': ['Paytm Payments Bank', 'PAYTMB'], 'Post Office': ['DOPBNK'],
};
// The name in an SMS sender id ("VM-HDFCBK-S"), for messages that don't name their bank
const SENDERS: [RegExp, string][] = [
  [/HDFC/, 'hdfc'], [/ICICI/, 'icici'], [/SBICRD|SBICAR|SBCARD/, 'sbicard'], [/SBI|SBIUPI/, 'sbi'], [/AXIS/, 'axis'], [/KOTAK/, 'kotak'], [/YESB/, 'yes'], [/IDFC/, 'idfc'],
  [/INDUS/, 'indusind'], [/AUBANK|AUBSMS/, 'au'], [/FEDBNK|FEDSMS|FEDFIB|FEDSCP/, 'federal'], [/BOBCRD|BOBTXN|BOBSMS|BARODA/, 'bob'], [/PNBSMS|PNBBNK/, 'pnb'], [/CANBNK|CNRB/, 'canara'],
  [/UNIONB|UBOI/, 'union'], [/BOIIND/, 'boi'], [/IDBI/, 'idbi'], [/RBLBNK|RBLCRD/, 'rbl'], [/BANDHN|BDNSMS/, 'bandhan'], [/IOBCHN|IOBBNK/, 'iob'], [/INDBNK|INDBMK/, 'indian'],
  [/SCBANK|SCBNK/, 'sc'], [/HSBC/, 'hsbc'], [/CITIBK|CITIBA/, 'citi'], [/DBSBNK|DIGIBK/, 'dbs'], [/AMEXIN|AMEX/, 'amex'], [/ONECRD/, 'onecard'], [/SLICE|SLCEIT|SLICEI/, 'slice'], [/JUPITR|JTEDGE/, 'jupiter'], [/DCBBNK|DCBANK/, 'dcb'],
];
const otherId = (name: string) => `in_${name.toLowerCase().replace(/ bank$| small finance bank$/, '').replace(/[^a-z0-9]/g, '')}`;
const named = (id: string) => { const b = BANKS.find((x) => x.id === id); return b ? { id: b.id, name: b.name } : null; };
const escape = (n: string) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');

/** The bank a message names (longest match wins, so "SBI Card" beats "SBI"), else the one its SMS sender id belongs to. */
export function bankFromText(text: string, sender?: string | null): { id: string; name: string } | null {
  let best: { bank: { id: string; name: string }; len: number } | null = null;
  const look = (bank: { id: string; name: string } | null, names: string[]) => {
    for (const n of names) if (bank && (!best || n.length > best.len) && new RegExp(String.raw`(?<![a-z0-9])${escape(n)}(?![a-z0-9])`, 'i').test(text)) best = { bank, len: n.length };
  };
  for (const [id, names] of Object.entries(SMS_NAMES)) look(named(id), names);
  for (const [name, names] of Object.entries(OTHER_BANKS)) look({ id: otherId(name), name }, names);
  const from = String(sender || '').toUpperCase().replace(/^[A-Z]{2}-/, '').replace(/-[A-Z]$/, '');
  if (from) {
    // The sender is surer than the text, which may name the other side's bank
    const known = SENDERS.find(([re]) => re.test(from));
    if (known) return named(known[1]);
    const other = Object.entries(OTHER_BANKS).find(([, names]) => names.includes(from));
    if (other) return { id: otherId(other[0]), name: other[0] };
  }
  return (best as { bank: { id: string; name: string }; len: number } | null)?.bank ?? null;
}
