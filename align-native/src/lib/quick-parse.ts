/**
 * Reads quick-add text on the phone, without the AI or the network. Pure (no imports) so tests can load it directly
 * (see tests/quick-parse.test.cjs).
 *
 * `parseInstant` answers only when it is sure ("chai 20", "lunch 250 yesterday"); anything else is left to the AI.
 * `parseOffline` always answers: it's the fallback when the server can't be reached.
 */

export type ExpenseDraft = { type: 'expense'; title: string; amount: number; date: string; category: string; tags: string[]; splits: [] };
export type QuickDraft =
  | ExpenseDraft
  | { type: 'task'; title: string; dueDate: string; done: false; priority: 'none'; subtasks: [] };

const CURRENCY_AMOUNT = /(?:₹|\brs\.?|\binr)\s*([\d,]+(?:\.\d{1,2})?)|([\d,]+(?:\.\d{1,2})?)\s*(?:₹|rs\b|rupees\b|inr\b)/i;
const SPEND_WORDS = /\b(spent|paid|pay|bought|buy|cost|bill|for|on)\b/i;
const TRAILING_AMOUNT = /(?:^|\s)([\d,]{2,}(?:\.\d{1,2})?)\s*$/;
const LEADING_AMOUNT = /^\s*([\d,]{2,}(?:\.\d{1,2})?)\s+(?=\D)/;

const clean = (s: string) => s.replace(/\s+/g, ' ').replace(/^[\s,:-]+|[\s,:-]+$/g, '');
const capitalize = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** Everyday words and the category they belong to (built-in names; the app shows the user's own name for each). */
const WORDS: [string, string][] = [
  ['Bills & Recharge', 'electricity|recharge|wifi|internet|broadband|airtel|jio|bsnl|electricity bill|water bill|gas bill|phone bill|mobile bill|light bill|gas cylinder'],
  ['Food & Dining', 'chai|tea|coffee|breakfast|lunch|dinner|brunch|snack|snacks|food|meal|meals|tiffin|juice|biryani|pizza|burger|dosa|idli|samosa|momos|maggi|sandwich|ice cream|icecream|sweets|cake|thali|lassi|vada pav|pav bhaji|canteen|mess|water|water bottle|cold drink|swiggy|zomato|dominos|kfc|mcdonalds|starbucks|restaurant|cafe'],
  ['Groceries', 'grocery|groceries|vegetables|veggies|sabzi|sabji|fruit|fruits|milk|eggs|bread|atta|kirana|ration|blinkit|zepto|bigbasket|instamart|dmart'],
  ['Transport', 'auto|rickshaw|cab|taxi|uber|ola|rapido|bus|metro|train|petrol|diesel|fuel|cng|parking|toll|fastag|flight|flights|bus ticket|train ticket|metro card'],
  ['Shopping', 'clothes|shoes|shirt|jeans|shopping|amazon|flipkart|myntra|ajio|meesho|nykaa'],
  ['Home & Help', 'rent|maid|cook|laundry|dhobi|plumber|electrician'],
  ['Health', 'medicine|medicines|medical|doctor|pharmacy|hospital|gym|gym fees'],
  ['Education', 'books|book|stationery|tuition|xerox|photocopy|school fees|college fees|tuition fees|exam fees'],
  ['Entertainment', 'movie|movies|movie ticket|movie tickets|netflix|spotify|hotstar'],
  ['Gifts', 'gift|gifts|donation'],
];
const CATEGORY_OF = new Map(WORDS.flatMap(([category, words]) => words.split('|').map((w) => [w, category] as [string, string])));

const wordsOf = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{M}\s]/gu, ' ').split(/\s+/).filter(Boolean);

/**
 * The category a name clearly belongs to, or null. What was bought comes last ("office lunch") or before a small word
 * ("auto to office"); a word that only describes it ("coffee table") says nothing.
 */
export function knownCategory(title: string): string | null {
  const words = wordsOf(title);
  const joint = words.findIndex((w) => /^(?:to|from|for|at|in|near)$/.test(w));
  const head = joint > 0 ? words.slice(0, joint) : words;
  return CATEGORY_OF.get(head.slice(-2).join(' ')) || CATEGORY_OF.get(head[head.length - 1] || '') || null;
}

const shiftDay = (key: string, days: number) => {
  const [y, m, d] = key.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
};
const DAY_WORDS: [RegExp, number][] = [
  [/\bday before yesterday\b/i, -2],
  [/\b(?:yesterday(?:'s)?(?:\s+(?:morning|afternoon|evening|night))?|last night)\b/i, -1],
  [/\b(?:today(?:'s)?|this (?:morning|afternoon|evening)|just now)\b/i, 0],
];

// A task, a plan, money coming in or shared, a repeat, a measure: the AI reads those better
const NOT_SIMPLE = /\b(?:remind\w*|call|meet|meeting|tomorrow|tonight|next|due|by|before|after|am|pm|o'?clock|pay|buy|order|cancel|renew|return\w*|send|sent|transfer\w*|receiv\w*|got|refund\w*|cashback|credited|salary|income|earned|lent|lend|loan|emi|borrow\w*|owe\w*|split|shared?|with|each|every|daily|weekly|monthly|yearly|per|times|need|want|plan|check|not|if|minus|less|more|km|kg|kgs|gm|litres?|liters?|mins?|minutes|hours?|hrs?|days?|weeks?|months?|years?|mon|monday|tue|tues|tuesday|wed|wednesday|thu|thurs|thursday|fri|friday|sat|saturday|sun|sunday|jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)\b|^\s*book\s+\p{L}|[?:!@#%=*]|\bdon'?t\b/iu;
// "dinner 8" is a time; "gym 7" too
const HAS_A_TIME = /\b(?:breakfast|lunch|dinner|brunch|movies?|gym|doctor|party|class)\b/i;
// "train 12951" is more likely the train than its fare
const HAS_A_NUMBER = /\b(?:flights?|train)\b(?!\s+tickets?)/i;

const AMOUNT = /(?<![\p{L}\d.,])(?:(₹|rs\.?|inr)\s*)?(\d[\d,]*(?:\.\d{1,2})?)(k(?![\p{L}\d]))?\s*(₹|\/-?|(?:rs|rupees|inr)(?!\p{L}))?(?![\p{L}\d.])/iu;

/** One "thing amount" phrase, or null when it could mean anything else. */
function readOne(text: string, today: string, known: (title: string) => string | null): ExpenseDraft | null {
  let rest = text;
  let shift: number | null = null;
  for (const [re, days] of DAY_WORDS) {
    if (re.test(rest)) { shift = days; rest = rest.replace(re, ' '); break; }
  }
  if (NOT_SIMPLE.test(rest)) return null;
  const m = rest.match(AMOUNT);
  if (!m) return null;
  const digits = m[2].replace(/,/g, '');
  const amount = Math.round(Number(digits) * (m[3] ? 1000 : 1) * 100) / 100;
  const before = rest.slice(0, m.index);
  const after = rest.slice((m.index || 0) + m[0].length);
  // Two numbers, or a number in the middle ("flight 302 snacks"), could each mean something
  if (/\d/.test(before + after) || (before.trim() && after.trim() && !/^\s*(?:for|on|at|in)\s/i.test(after))) return null;
  if (!(amount > 0) || amount > 10_000_000) return null;
  const said = !!(m[1] || m[4] || m[3]);
  if (!said) {
    // "2 coffees", "lunch at 1", a phone number, a year
    if ((!before.trim() || HAS_A_TIME.test(rest)) && amount <= 12) return null;
    if (HAS_A_NUMBER.test(rest) || /\bat\s*$/i.test(before) || (/^\d{7,}$/.test(digits) && !m[2].includes(',')) || (/^20\d\d$/.test(digits) && !m[2].includes(',') && Math.abs(Number(digits) - Number(today.slice(0, 4))) <= 2 && Number(digits) % 100 !== 0)) return null;
  }
  const title = clean(`${before} ${after}`).replace(/^(?:i\s+)?(?:have\s+)?(?:spent|paid|bought|gave)\b/i, '').trim()
    .replace(/^(?:for|on|at|in)\s+/i, '').replace(/\s+(?:for|on|at|of|in|cost|costs|was)$/i, '').replace(/^(?:a|an|the|some|my)\s+/i, '').trim();
  if (!/^\p{L}[\p{L}\p{M}'’&.\- ]*$/u.test(title) || title.split(' ').length > 5) return null;
  const category = known(title) || knownCategory(title);
  if (!category) return null;
  return { type: 'expense', title: capitalize(title), amount, date: shiftDay(today, shift || 0), category, tags: [category], splits: [] };
}

/**
 * Plain expenses, read at once: "chai 20", "₹60 auto", "lunch 250 yesterday", "chai 20, auto 60". Null when any part of it
 * isn't certain. `known` gives the category of a name the user has used before.
 */
export function parseInstant(text: string, today: string, known: (title: string) => string | null = () => null): ExpenseDraft[] | null {
  const raw = clean(text);
  if (!raw || raw.length > 120) return null;
  const one = readOne(raw, today, known);
  if (one) return [one];
  const parts = raw.split(/\s*[,;\n+]\s+|\s+and\s+/i).map(clean).filter(Boolean);
  // Does "yesterday" go with one of them or all? Not for us to say
  if (parts.length < 2 || parts.length > 6 || DAY_WORDS.some(([re]) => re.test(raw))) return null;
  const all = parts.map((p) => readOne(p, today, known));
  return all.every((d) => d) ? (all as ExpenseDraft[]) : null;
}

export function parseOffline(text: string, today: string): QuickDraft {
  const raw = clean(text);
  const [sure, second] = parseInstant(raw, today) || [];
  if (sure && !second) return sure;
  let amount: number | null = null;
  let rest = raw;

  const cur = raw.match(CURRENCY_AMOUNT);
  if (cur) {
    amount = Number((cur[1] || cur[2]).replace(/,/g, ''));
    rest = raw.replace(cur[0], ' ');
  } else {
    // "lunch 250" / "250 lunch": a bare number counts as money only next to other words.
    const tail = raw.match(TRAILING_AMOUNT);
    const head = raw.match(LEADING_AMOUNT);
    const hit = tail && raw.slice(0, tail.index).trim() ? tail : head && raw.slice(head[0].length).trim() ? head : null;
    if (hit && (SPEND_WORDS.test(raw) || raw.split(' ').length <= 4)) {
      amount = Number(hit[1].replace(/,/g, ''));
      rest = raw.replace(hit[0], ' ');
    }
  }

  if (amount && amount > 0) {
    const title = capitalize(clean(rest.replace(/\b(spent|paid|on|for)\b/gi, ' '))) || 'Expense';
    const category = knownCategory(title) || 'Other';
    return { type: 'expense', title, amount, date: today, category, tags: [category], splits: [] };
  }
  return { type: 'task', title: capitalize(raw) || 'Task', dueDate: today, done: false, priority: 'none', subtasks: [] };
}
