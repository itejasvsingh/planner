/**
 * Turns a bank or card statement into transactions. Pure (no imports) so tests can load it directly
 * (tests/statement-parse.test.cjs); the API route does the file reading and adds categories.
 *
 * Two inputs:
 *  - tableToRows: a spreadsheet/CSV grid. Finds the header row (Date / Narration / Withdrawal / Deposit /
 *    Balance, or Amount + Dr/Cr), then reads each row under it.
 *  - linesToRows: text lines from a PDF. A transaction starts with a date; following lines without a date
 *    continue its description. Money/direction comes from the running balance when there is one
 *    (previous balance − amount = new balance means money went out), else from Cr/Dr markers.
 */

export type StatementRow = {
  date: string; // YYYY-MM-DD
  description: string;
  amount: number;
  type: 'expense' | 'income';
  /** 12-digit UPI/IMPS reference when present (same as bank SMS carry, so the two de-duplicate). */
  ref: string | null;
  balance: number | null;
};

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n: number) => String(n).padStart(2, '0');

function ymd(y: number, m: number, d: number): string | null {
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1990 || y > 2100) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** Day-first dates as Indian banks write them, ISO dates, Excel serial numbers and Date objects. */
export function parseDateCell(v: unknown): string | null {
  if (v instanceof Date && !isNaN(v.getTime())) return ymd(v.getFullYear(), v.getMonth() + 1, v.getDate());
  if (typeof v === 'number' && v > 30000 && v < 80000) {
    // Excel serial day (1900 system)
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    return ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  const s = String(v ?? '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return ymd(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})\b/);
  if (m) return ymd(+m[3], +m[2], +m[1]);
  m = s.match(/^(\d{1,2})[\s/.-]?([A-Za-z]{3,4})[a-z]*[\s/.,'’-]*(\d{4}|\d{2})\b/);
  if (m && MONTHS[m[2].toLowerCase()]) return ymd(+m[3], MONTHS[m[2].toLowerCase()], +m[1]);
  return null;
}

/** "1,23,456.78", "250", "(120.00)", "-75.5", "1,200.00 Dr". Returns the absolute value and any sign/marker. */
export function parseMoney(v: unknown): { value: number; marker: 'cr' | 'dr' | null; negative: boolean } | null {
  if (typeof v === 'number') return Number.isFinite(v) && v !== 0 ? { value: Math.abs(v), marker: null, negative: v < 0 } : null;
  const s = String(v ?? '').trim();
  if (!s) return null;
  // "+ C 8,450.00": HDFC's rupee sign comes out of the PDF as a C, and its plus marks a credit; "51.00(Dr)" is Kotak
  const m = s.match(/^(\()?\s*(-|\+)?\s*(?:₹|`|rs\.?|inr|c(?=\s*\d))?\s*(-)?([\d,]*\d(?:\.\d{1,2})?)\s*(\)(?!\s*\)))?\s*\(?(cr|dr|c|d)?\)?\.?$/i);
  if (!m) return null;
  const value = parseFloat(m[4].replace(/,/g, ''));
  if (!Number.isFinite(value) || value === 0) return null;
  const mk = m[6]?.toLowerCase();
  return { value, marker: mk === 'cr' || mk === 'c' || m[2] === '+' ? 'cr' : mk === 'dr' || mk === 'd' ? 'dr' : null, negative: !!(m[1] || m[2] === '-' || m[3]) };
}

export function extractRef(text: string): string | null {
  const m = text.match(/(?<![\d])(\d{12})(?![\d])/);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------- spreadsheets / CSV

type Columns = { date: number; desc: number; debit: number; credit: number; amount: number; drcr: number; balance: number; ref: number };

const H = {
  date: /^(?:txn\.?|tran\.?|transaction|posting|post|value)?\s*date$|^date\b/i,
  valueDate: /value\s*d(?:a)?t(?:e)?/i,
  desc: /narration|description|particulars|details|remarks|transaction\s*(?:remarks|details|particulars)|merchant/i,
  debit: /withdrawal|debit|\bdr\b|paid\s*out|money\s*out|spent/i,
  credit: /deposit|credit|\bcr\b|paid\s*in|money\s*in|received/i,
  amount: /amount|amt/i,
  drcr: /^(?:dr\s*\/\s*cr|cr\s*\/\s*dr|type|txn\s*type|debit\s*\/\s*credit|d\/c|c\/d)$/i,
  balance: /balance/i,
  ref: /chq|cheque|ref(?:erence)?|utr|txn\s*id/i,
};

function findColumns(row: unknown[]): Columns | null {
  const cells = row.map(c => String(c ?? '').replace(/\s+/g, ' ').trim());
  const col: Columns = { date: -1, desc: -1, debit: -1, credit: -1, amount: -1, drcr: -1, balance: -1, ref: -1 };
  cells.forEach((c, i) => {
    if (!c || c.length > 40) return;
    if (H.balance.test(c)) { if (col.balance < 0) col.balance = i; return; }
    if (H.drcr.test(c)) { col.drcr = i; return; }
    if (H.date.test(c) || H.valueDate.test(c)) {
      // Prefer the transaction date over the value date.
      if (col.date < 0 || (H.valueDate.test(cells[col.date]) && !H.valueDate.test(c))) col.date = i;
      return;
    }
    if (H.desc.test(c)) { if (col.desc < 0) col.desc = i; return; }
    if (H.debit.test(c) && !H.credit.test(c)) { if (col.debit < 0) col.debit = i; return; }
    if (H.credit.test(c) && !H.debit.test(c)) { if (col.credit < 0) col.credit = i; return; }
    if (H.amount.test(c)) { if (col.amount < 0) col.amount = i; return; }
    if (H.ref.test(c)) { if (col.ref < 0) col.ref = i; }
  });
  const hasMoney = col.debit >= 0 || col.credit >= 0 || col.amount >= 0;
  return col.date >= 0 && col.desc >= 0 && hasMoney ? col : null;
}

export function tableToRows(table: unknown[][]): StatementRow[] {
  let col: Columns | null = null;
  let start = 0;
  for (let i = 0; i < Math.min(table.length, 60); i++) {
    col = findColumns(table[i] || []);
    if (col) { start = i + 1; break; }
  }
  if (!col) return [];

  const amountCol = col.amount;
  const signed = amountCol >= 0 && table.slice(start).some(r => parseMoney((r || [])[amountCol])?.negative);

  const rows: StatementRow[] = [];
  for (let i = start; i < table.length; i++) {
    const r = table[i] || [];
    const date = parseDateCell(r[col.date]);
    if (!date) continue;
    const description = String(r[col.desc] ?? '').replace(/\s+/g, ' ').trim();
    const debit = col.debit >= 0 ? parseMoney(r[col.debit]) : null;
    const credit = col.credit >= 0 ? parseMoney(r[col.credit]) : null;
    let amount = 0;
    let type: StatementRow['type'] | null = null;
    if (debit && !credit) { amount = debit.value; type = debit.negative ? 'income' : 'expense'; }
    else if (credit && !debit) { amount = credit.value; type = credit.negative ? 'expense' : 'income'; }
    else if (!debit && !credit && col.amount >= 0) {
      const a = parseMoney(r[col.amount]);
      if (a) {
        amount = a.value;
        const drcr = col.drcr >= 0 ? String(r[col.drcr] ?? '').trim().toLowerCase() : '';
        if (/^(?:cr|c|credit)/.test(drcr) || a.marker === 'cr') type = 'income';
        else if (/^(?:dr|d|debit)/.test(drcr) || a.marker === 'dr') type = 'expense';
        // Signed exports: negative is money out. All-positive exports (card statements) list spends.
        else if (signed) type = a.negative ? 'expense' : 'income';
        else type = /\b(?:refund|reversal|cashback|payment received|thank you)\b/i.test(description) ? 'income' : 'expense';
      }
    }
    if (!type || !(amount > 0)) continue;
    const refCell = col.ref >= 0 ? String(r[col.ref] ?? '') : '';
    const bal = col.balance >= 0 ? parseMoney(r[col.balance]) : null;
    rows.push({
      date,
      description: description || 'Transaction',
      amount: round2(amount),
      type,
      ref: extractRef(refCell) || extractRef(description),
      balance: bal ? (bal.negative || bal.marker === 'dr' ? -bal.value : bal.value) : null,
    });
  }
  return rows;
}

// ---------------------------------------------------------------- PDF text lines

const LEAD_DATE = /^\s*(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{1,2}[\s-]?[A-Za-z]{3,9}[\s,'’-]+\d{2,4}|\d{4}-\d{2}-\d{2})\b/;
// A row number before the date ("1 02/12/2026 …") and a time after it ("| 18:22")
const ROW_NO = /^\s*\d{1,4}[.)]?\s+(?=\d{1,2}[/.\s-]?(?:\d{1,2}[/.-]|[A-Za-z]{3}))/;
const LEAD_TIME = /^[\s|,]*\d{1,2}:\d{2}(?::\d{2})?\s*(?:[ap]m)?[\s|]*/i;
// "28 Dec", "December 4": the year comes from the statement's own dates
const DAY_MONTH = /^\s*(?:(\d{1,2})[\s-]([A-Za-z]{3,9})|([A-Za-z]{3,9})\s(\d{1,2}))(?![\w/.:-]|\s*,?\s*(?:19|20)\d{2}\b)/;
const MONEY = /(?:(?<![\w.])[-+]\s*)?(?:(?:₹|`|\bRs\.?|\bINR|(?<!\S)C)\s*)?(?<![\d.,])(?:-)?(?:\d{1,3}(?:,\d{2,3})+|\d+)\.\d{2}(?![\d])(?:\s*\(?(?:cr|dr|CR|DR|Cr|Dr)\b\)?\.?|\s*[CD](?=\s|$))?/g;
// Whole rupees only count with a rupee sign in front
const WHOLE = /[-+]?\s*(?:₹|\bRs\.?|\bINR)\s*[\d,]*\d(?![\d.,]*\d)(?:\s*(?:cr|dr|CR|DR|Cr|Dr)\b)?/g;
const STOP = /opening balance|closing balance|statement summary|total|balance (?:b\/f|c\/f|brought|carried)|page \d+ of|generated on|^\s*date\b/i;
const ABROAD = /(?:\b(?:USD|EUR|GBP|AED|SGD|THB|AUD|CAD|JPY|CHF|HKD|MYR|SAR)\s*|[$€£]\s*)[\d,]*\d\.\d{2}\b|\b[\d,]*\d\.\d{2}\s*(?:USD|EUR|GBP|AED|SGD|THB|AUD|CAD|JPY|CHF|HKD|MYR|SAR)\b/g;
const BROUGHT = /\bb\/f\b|brought forward|opening balance/i;

type MoneyToken = { text: string; value: number; marker: 'cr' | 'dr' | null; negative: boolean };
function moneyTokens(s: string): MoneyToken[] {
  const read = (re: RegExp) => [...s.matchAll(re)].map(m => {
    const p = parseMoney(m[0].replace(/\s+/g, ' ').trim());
    return { text: m[0].trim(), value: p ? p.value : 0, marker: p ? p.marker : null, negative: !!p?.negative };
  }).filter(t => t.value > 0);
  const exact = read(MONEY);
  return exact.length ? exact : read(WHOLE);
}

/** The last day named in full anywhere in the statement: a row's "28 Dec" is in the year that ends there. */
function lastDay(lines: string[]): string | null {
  let last: string | null = null;
  for (const l of lines) {
    for (const m of l.matchAll(/\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b|\b\d{1,2}[\s-][A-Za-z]{3,9}[\s,'’-]+\d{2,4}\b/g)) {
      const d = parseDateCell(m[0]);
      if (d && (!last || d > last)) last = d;
    }
    for (const m of l.matchAll(/\b([A-Za-z]{3,9}) (\d{1,2}),? (\d{4})\b/g)) {
      const d = parseDateCell(`${m[2]} ${m[1]} ${m[3]}`);
      if (d && (!last || d > last)) last = d;
    }
  }
  return last;
}

/** `card`: a card statement, whose rows have no running balance (the last figure is the rupee amount). */
export function linesToRows(lines: string[], opts: { card?: boolean } = {}): StatementRow[] {
  type Block = { date: string; head: string; rest: string[] };
  type Lead = { date: string; rest: string } | null;
  const full = (line: string): Lead => {
    const l = line.replace(ROW_NO, '');
    const m = l.match(LEAD_DATE);
    const date = m ? parseDateCell(m[1]) : null;
    return date ? { date, rest: l.slice(m![0].length).replace(LEAD_TIME, ' ') } : null;
  };
  const end = lastDay(lines);
  const short = (line: string): Lead => {
    const m = line.match(DAY_MONTH);
    const month = m ? MONTHS[(m[2] || m[3]).slice(0, 3).toLowerCase()] : 0;
    if (!m || !month || !end) return null;
    const day = +(m[1] || m[4]);
    const year = +end.slice(0, 4);
    const date = [ymd(year, month, day), ymd(year - 1, month, day)].find(d => d && d <= end);
    return date ? { date, rest: line.slice(m[0].length) } : null;
  };
  const clean = lines.map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  // Dates without a year are only tried when no row has a full one
  const priced = (lead: (l: string) => Lead) => clean.some(l => { const d = lead(l); return d && moneyTokens(d.rest).length; });
  const leadOf = priced(full) || !priced(short) ? full : short;

  const blocks: Block[] = [];
  let opening: number | null = null;
  let cur: Block | null = null;
  for (const line of clean) {
    const ob = line.match(/opening balance[^\d]*((?:\d{1,3}(?:,\d{2,3})+|\d+)\.\d{2})/i);
    if (ob && opening == null && !blocks.length) opening = parseFloat(ob[1].replace(/,/g, ''));
    const lead = leadOf(line);
    if (lead) {
      if (cur) blocks.push(cur);
      cur = { date: lead.date, head: lead.rest, rest: [] };
    } else if (cur) {
      if (STOP.test(line)) { blocks.push(cur); cur = null; }
      else if (cur.rest.length < 4) cur.rest.push(line);
    }
  }
  if (cur) blocks.push(cur);
  // Newest first: read from the oldest, so each balance follows from the one before
  if (blocks.length > 1 && blocks[0].date > blocks[blocks.length - 1].date) blocks.reverse();

  const rows: StatementRow[] = [];
  let prev: number | null = opening;
  for (const b of blocks) {
    // A second leading date (value date) is not part of the description, nor an amount in another currency ("35.00 USD").
    const head = b.head.replace(LEAD_DATE, '').replace(ABROAD, ' ');
    let tokens = moneyTokens(head);
    if (!tokens.length) tokens = moneyTokens([head, ...b.rest].join(' '));
    if (!tokens.length) continue;
    if (BROUGHT.test(head)) { prev = tokens[tokens.length - 1].value; continue; }
    const withBalance = !opts.card && tokens.length >= 2;
    const amountTok = withBalance ? tokens[tokens.length - 2] : tokens[tokens.length - 1];
    const balTok = withBalance ? tokens[tokens.length - 1] : null;
    const amount = amountTok.value;
    const balance = balTok ? (balTok.marker === 'dr' || balTok.negative ? -balTok.value : balTok.value) : null;

    let type: StatementRow['type'] | null = null;
    if (prev != null && balance != null) {
      if (Math.abs(prev - amount - balance) < 0.011) type = 'expense';
      else if (Math.abs(prev + amount - balance) < 0.011) type = 'income';
    }
    if (!type && amountTok.marker) type = amountTok.marker === 'cr' ? 'income' : 'expense';
    // Money out of an account, but money off a card
    if (!type && amountTok.negative) type = opts.card ? 'income' : 'expense';
    // American Express puts the "CR" on a line of its own
    if (!type && b.rest.some(l => /^cr\.?$/i.test(l))) type = 'income';
    if (!type && opts.card) type = /\b(?:refund|reversal|cashback|payment received|thank you)\b/i.test(head) ? 'income' : 'expense';
    if (!type) type = /\b(?:cr|credit|deposit|salary|refund|reversal|interest|received|by transfer|neft cr|imps cr)\b|\/cr\//i.test(head) ? 'income' : 'expense';
    if (balance != null) prev = balance;

    let description = [head, ...b.rest.filter(l => !/^[cd]r\.?$/i.test(l))].join(' ');
    for (const t of tokens) description = description.replace(t.text, ' ');
    description = description.replace(/\s+/g, ' ').trim();
    rows.push({ date: b.date, description: description || 'Transaction', amount: round2(amount), type, ref: extractRef([b.head, ...b.rest].join(' ')), balance });
  }
  return rows;
}

// ---------------------------------------------------------------- PDF tables (positioned text)

/** A text fragment on a PDF page; y grows upwards (PDF coordinates). */
export type PdfItem = { str: string; x: number; y: number; w: number; page: number };

type ColKey = 'date' | 'desc' | 'debit' | 'credit' | 'amount' | 'balance' | 'skip';
type Col = { key: ColKey; x: number; end: number };

const HEAD: [ColKey, RegExp][] = [
  // Columns whose contents are ignored (value date, cheque/ref no., branch); listed first so "Value Date" isn't the date.
  ['skip', /^(?:value|ref|chq|cheque|instrument|branch|sl\.?\s*no|s\.?\s*no|sr\.?\s*no|ser\.?\s*no|no\.|#$|mode\b|init|intl|reward|merchant category)/i],
  ['balance', /^balance/i],
  ['debit', /^(?:debit|withdrawals?|dr)\b/i],
  ['credit', /^(?:credit|deposits?|cr)\b/i],
  ['amount', /^amount/i],
  ['desc', /^(?:description|narration|particulars|details|remarks|transaction\s*(?:details|remarks))/i],
  ['date', /^(?:txn|tran|transaction|post(?:ing)?)?\.?\s*date$|^date\b|^txn\b/i],
];
const MONEY_ONLY = /^\(?[-+]?\s*(?:₹|rs\.?|inr|c(?=\s))?\s*(?:\d{1,3}(?:,\d{2,3})+|\d+)\.\d{2}\)?\s*\(?(?:cr|dr|c|d)?\)?\.?$/i;

/** Column header positions on a page: the header row holds Balance/Debit/Credit/Amount and Date. */
function headerColumns(items: PdfItem[]): { cols: Col[]; y: number } | null {
  const anchors = items.filter(it => /^(?:balance|debit|credit|withdrawals?|deposits?|amount)\b/i.test(it.str.trim()));
  for (const a of anchors) {
    const band = items.filter(it => Math.abs(it.y - a.y) <= 14);
    const cols: Col[] = [];
    for (const it of band) {
      const t = it.str.trim();
      const hit = HEAD.find(([, re]) => re.test(t));
      if (!hit) continue;
      const key = hit[0];
      if (key === 'skip') { cols.push({ key, x: it.x, end: it.x + it.w }); continue; }
      // The leftmost date header is the transaction date (a second one is usually the value date).
      const prev = cols.find(c => c.key === key);
      if (prev) { if (key === 'date' && it.x < prev.x) Object.assign(prev, { x: it.x, end: it.x + it.w }); continue; }
      cols.push({ key, x: it.x, end: it.x + it.w });
    }
    // A "Date" under "Value" (two-line header) belongs to the value-date column, not a second date column.
    const keys = new Set(cols.map(c => c.key));
    // One of debit/credit alone is a stray word ("CREDIT LIMIT"), which would make every spend income
    const both = keys.has('debit') && keys.has('credit');
    if (keys.has('date') && (both || keys.has('amount'))) {
      return { cols: cols.sort((a, b) => a.x - b.x), y: Math.min(...band.map(it => it.y)) };
    }
  }
  return null;
}

/**
 * Rebuilds table rows from positioned PDF text, for statements whose cells wrap over several lines.
 * Each transaction is anchored on its amount/balance figures; every other fragment joins the nearest anchor.
 */
export function itemsToRows(items: PdfItem[]): StatementRow[] {
  const pages = [...new Set(items.map(it => it.page))].sort((a, b) => a - b);
  let cols: Col[] | null = null;
  const rows: StatementRow[] = [];
  let prev: number | null = null;
  const ob = items.map(it => it.str).join(' ').match(/opening balance[^\d]*((?:\d{1,3}(?:,\d{2,3})+|\d+)\.\d{2})/i);
  if (ob) prev = parseFloat(ob[1].replace(/,/g, ''));

  for (const page of pages) {
    let body = items.filter(it => it.page === page && it.str.trim());
    const head = headerColumns(body);
    if (head) { cols = head.cols; body = body.filter(it => it.y < head.y - 2); }
    if (!cols) continue;
    const c = cols;
    const moneyCols = c.filter(col => col.key !== 'date' && col.key !== 'desc' && col.key !== 'skip');
    const center = (col: Col) => (col.x + col.end) / 2;
    const desc = c.find(col => col.key === 'desc');
    const dateZone = c.filter(col => col.key === 'date' || col.key === 'skip');
    const firstMoney = Math.min(...moneyCols.map(col => col.x));
    const overlaps = (it: PdfItem, col: Col) => Math.min(it.x + it.w, col.end) - Math.max(it.x, col.x) > 0;
    // Description text is left-aligned under a header that may be centred: learn where its lines start.
    const descStarts = desc ? body.filter(it => !MONEY_ONLY.test(it.str.trim()) && overlaps(it, desc)).map(it => it.x) : [];
    const DATE_PART = /^(?:\d{1,2}|\d{4}|jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)\b|^\d{1,2}[/.-]/i;
    const colOf = (it: PdfItem): ColKey | null => {
      const t = it.str.trim();
      if (MONEY_ONLY.test(t) && it.x + it.w > firstMoney - 20) {
        const mid = it.x + it.w / 2;
        // Numbers are right-aligned under their header: compare right edges as well as centres.
        let best: Col | null = null; let dist = Infinity;
        // Columns that aren't read can hold figures too (an amount in dollars): what's under them isn't the rupee amount
        for (const col of [...moneyCols, ...c.filter(k => k.key === 'skip' && (!desc || k.x > desc.x))]) {
          const d = Math.min(Math.abs(center(col) - mid), Math.abs(col.end - (it.x + it.w)));
          if (d < dist) { dist = d; best = col; }
        }
        return best && best.key !== 'skip' ? best.key : null;
      }
      if (descStarts.some(x => Math.abs(x - it.x) < 3)) return 'desc';
      if (DATE_PART.test(t) && dateZone.length) {
        const mid = it.x + it.w / 2;
        const near = dateZone.reduce((a, b) => (Math.abs(center(a) - mid) <= Math.abs(center(b) - mid) ? a : b));
        if (!desc || Math.abs(center(near) - mid) < Math.abs(center(desc) - mid)) return near.key === 'date' ? 'date' : null;
      }
      const over = c.find(col => overlaps(it, col));
      if (over) return over.key === 'skip' ? null : over.key;
      return desc && it.x > Math.max(...dateZone.map(col => col.end), -Infinity) && it.x < firstMoney ? 'desc' : null;
    };
    const placed = body.map(it => ({ it, key: colOf(it) }));
    // Anchor: the balance figure when there's a balance column, else the debit/credit/amount figure.
    const anchorKey: ColKey[] = c.some(col => col.key === 'balance') ? ['balance'] : ['debit', 'credit', 'amount'];
    const anchors = placed.filter(p => p.key && anchorKey.includes(p.key) && MONEY_ONLY.test(p.it.str.trim())).map(p => p.it.y).sort((a, b) => b - a);
    if (!anchors.length) continue;
    const lastAnchor = anchors[anchors.length - 1];
    const groups = anchors.map(() => [] as { it: PdfItem; key: ColKey | null }[]);
    for (const p of placed) {
      // Text far below the last row is footer (totals, notes).
      if (p.it.y < lastAnchor - 40) continue;
      let gi = 0; let gd = Infinity;
      anchors.forEach((ay, i) => { const d = Math.abs(ay - p.it.y); if (d < gd) { gd = d; gi = i; } });
      if (gd <= 40) groups[gi].push(p);
    }
    for (const g of groups) {
      const text = (k: ColKey) => g.filter(p => p.key === k).sort((a, b) => b.it.y - a.it.y || a.it.x - b.it.x).map(p => p.it.str.trim()).join(' ');
      const date = parseDateCell(text('date').replace(/\s+/g, ' '));
      if (!date) continue;
      const debit = parseMoney(text('debit'));
      const credit = parseMoney(text('credit'));
      const amt = parseMoney(text('amount'));
      const bal = parseMoney(text('balance'));
      const balance = bal ? (bal.marker === 'dr' || bal.negative ? -bal.value : bal.value) : null;
      let amount = 0; let type: StatementRow['type'] | null = null;
      if (debit && !credit) { amount = debit.value; type = 'expense'; }
      else if (credit && !debit) { amount = credit.value; type = 'income'; }
      else if (amt) {
        amount = amt.value;
        if (prev != null && balance != null) type = Math.abs(prev - amount - balance) < 0.011 ? 'expense' : Math.abs(prev + amount - balance) < 0.011 ? 'income' : null;
        if (!type) type = amt.marker === 'cr' ? 'income' : amt.marker === 'dr' || amt.negative ? 'expense' : 'expense';
      }
      // The running balance knows which way the money went, whatever column the figure seemed to be in
      if (type && prev != null && balance != null) {
        if (Math.abs(prev - amount - balance) < 0.011) type = 'expense';
        else if (Math.abs(prev + amount - balance) < 0.011) type = 'income';
      }
      if (balance != null) prev = balance;
      if (!type || !(amount > 0)) continue;
      const description = text('desc').replace(/\s+/g, ' ').replace(/-\s+(?=\S)/g, '-').trim();
      const all = g.map(p => p.it.str).join(' ');
      rows.push({ date, description: description || 'Transaction', amount: round2(amount), type, ref: extractRef(description) || extractRef(all), balance });
    }
  }
  return rows;
}

/** A text fragment as the PDF library gives it: `transform` is its matrix (direction in the first two, place in the last). */
export type RawText = { str: string; transform: number[]; width?: number };

/**
 * Fragments placed as a person sees the page. Wide statements are often drawn sideways, with
 * rows running up the page; a fragment with no width gets an estimate.
 */
export function upright(raw: RawText[], page: number): PdfItem[] {
  // The way most of the text runs, in quarter turns
  const turns = new Map<number, number>();
  for (const it of raw) {
    const q = (((Math.round(Math.atan2(it.transform[1], it.transform[0]) / (Math.PI / 2)) % 4) + 4) % 4);
    turns.set(q, (turns.get(q) || 0) + it.str.length);
  }
  const text = [...turns.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  const q = text;
  return raw.map((it) => {
    const [x, y] = [it.transform[4], it.transform[5]];
    const size = Math.hypot(it.transform[0], it.transform[1]) || 9;
    const [ux, uy] = q === 1 ? [y, -x] : q === 2 ? [-x, -y] : q === 3 ? [-y, x] : [x, y];
    return { str: it.str, x: ux, y: uy, w: it.width || it.str.length * size * 0.5, page };
  });
}

/** Rows of fragments on one baseline (cells of a row can sit a little higher or lower), top to bottom, left to right. */
function baselines(all: PdfItem[], slack: number): PdfItem[][] {
  const out: PdfItem[][] = [];
  for (const page of [...new Set(all.map(it => it.page))].sort((a, b) => a - b)) {
    let row: PdfItem[] = [];
    const flush = () => { if (row.length) out.push(row.sort((a, b) => a.x - b.x)); row = []; };
    for (const it of all.filter(x => x.page === page).sort((a, b) => b.y - a.y || a.x - b.x)) {
      if (row.length && Math.abs(row[0].y - it.y) > slack) flush();
      row.push(it);
    }
    flush();
  }
  return out;
}

/** The page's text as lines: fragments on the same baseline, left to right. */
export function linesFromItems(all: PdfItem[], slack = 3): string[] {
  return baselines(all, slack).map(row => {
    let s = '';
    let end = -Infinity;
    for (const it of row) {
      s += s && it.x - end > 1 ? ' ' : '';
      s += it.str;
      end = it.x + it.w;
    }
    return s;
  });
}

/** Cells put back together, for PDFs that place every word or letter on its own. */
function joinedCells(all: PdfItem[], slack: number): PdfItem[] {
  const out: PdfItem[] = [];
  for (const row of baselines(all, slack)) {
    let cell: PdfItem | null = null;
    for (const it of row) {
      const letter: number = cell ? Math.max(cell.w / cell.str.length, it.w / it.str.length) : 0;
      const gap: number = cell ? it.x - (cell.x + cell.w) : Infinity;
      if (cell && gap <= letter * 1.4) {
        cell.str += (gap > letter * 0.35 ? ' ' : '') + it.str;
        cell.w = it.x + it.w - cell.x;
      } else {
        cell = { ...it, y: row[0].y };
        out.push(cell);
      }
    }
  }
  return out;
}

/** How believable a reading is: how many rows, and whether each running balance follows from the one before. */
function believable(rows: StatementRow[]): number {
  let follows = 0;
  let checked = 0;
  for (let i = 1; i < rows.length; i++) {
    const [a, b] = [rows[i - 1].balance, rows[i].balance];
    if (a == null || b == null) continue;
    checked++;
    if (Math.abs(a + (rows[i].type === 'income' ? 1 : -1) * rows[i].amount - b) < 0.011) follows++;
  }
  return rows.length * (checked ? 0.3 + 0.7 * (follows / checked) : 0.65);
}

const NOTHING = /\bno (?:transactions?|activity|records?)\b(?! (?:fees?|charges?|limit))|\b(?:not|n't) (?:have|had|made|find|found) any transactions?\b/i;

/**
 * Every transaction in a statement PDF, from its text and where it sits on the page. Read as a table (cells that wrap,
 * separate withdrawal and deposit columns) and as plain lines (no usable header), keeping whichever holds together.
 * `empty`: it's a statement, for a time with no transactions.
 */
export function readRows(items: PdfItem[]): { rows: StatementRow[]; lines: string[]; empty: boolean } {
  const lines = linesFromItems(items);
  const text = lines.join('\n');
  const card = kindFromPdf(text) === 'card';
  let rows: StatementRow[] = [];
  const consider = (found: StatementRow[]) => { if (believable(found) > believable(rows) + 0.01) rows = found; };
  // Words or letters placed one by one, and cells of a row that aren't quite level
  const loose = [3, 5].map((slack) => ({ cells: joinedCells(items, slack), slack }));
  const tables = () => { consider(itemsToRows(items)); for (const l of loose) consider(itemsToRows(l.cells)); };
  const plain = () => { for (const l of [...loose].reverse()) consider(linesToRows(linesFromItems(l.cells, l.slack), { card })); consider(linesToRows(lines, { card })); };
  // Of equals the first is kept. A card has no balance to check by, and its lines carry the Dr/Cr mark beside the amount
  if (card) { plain(); tables(); } else { tables(); plain(); }
  if (rows.length) return { rows, lines, empty: false };
  const amount = (label: string) => {
    const m = text.match(new RegExp(`${label} balance[^\\d\\n]*((?:\\d{1,3}(?:,\\d{2,3})+|\\d+)\\.\\d{2})`, 'i'));
    return m ? parseFloat(m[1].replace(/,/g, '')) : null;
  };
  const [from, to] = [amount('opening'), amount('closing')];
  return { rows, lines, empty: /statement/i.test(text) && (NOTHING.test(text) || (from !== null && from === to)) };
}

// ---------------------------------------------------------------- names

const CODES = new Set([
  'upi', 'dr', 'cr', 'p2m', 'p2a', 'p2p', 'neft', 'imps', 'rtgs', 'ach', 'nach', 'ecs', 'mob', 'mb', 'ib', 'inb', 'net', 'pos', 'ecom', 'bil', 'onl',
  'to', 'by', 'transfer', 'trf', 'payment', 'pay', 'paid', 'sent', 'using', 'via', 'na', 'null', 'pvt', 'ltd', 'txn', 'ref', 'no', 'upiintent',
  'collect', 'request', 'debit', 'credit', 'card', 'a', 'c', 'd', 'tpt', 'fund', 'funds', 'vps', 'vpa', 'sbin', 'hdfc', 'icici', 'axis', 'kotak',
  'yesb', 'utib', 'mmt', 'bbps', 'si', 'kkbk', 'icic', 'pytm', 'ybl', 'okaxis', 'okhdfcbank', 'oksbi', 'okicici', 'paytm', 'phonepe', 'gpay', 'bank', 'others',
]);

const title = (s: string) => s.toLowerCase().replace(/\b[a-z]/g, ch => ch.toUpperCase());

/** "UPI/427512345678/ZOMATO/zomato@hdfc/Pay" → "Zomato". Falls back to a trimmed description. */
export function cleanNarration(desc: string): string {
  const d = desc.replace(/\s+/g, ' ').trim();
  if (/\batm\b|cash wdl|cash withdrawal|\bnwd\b|\bawb\b/i.test(d)) return 'ATM withdrawal';
  if (/\bint(?:erest)?\.?\s*(?:pd|paid|credit|cr)\b|^interest\b/i.test(d)) return 'Interest';
  if (/payment received|thank you|autopay|card ?payment|cc payment/i.test(d)) return 'Card payment';
  if (/\bsalary\b|\bsal\b/i.test(d)) {
    const who = d.match(/(?:neft|imps|rtgs)[^a-z]*(?:cr)?[-/ ]+(?:[A-Z]{4}0[A-Z0-9]{6}[-/ ]+)?([A-Za-z][A-Za-z .&]{2,30})/i);
    return who ? `Salary · ${title(who[1].trim())}` : 'Salary';
  }
  const parts = d.split(/[/|\\]+|\s+-\s+|-(?=[A-Za-z0-9])/);
  for (const part of parts) {
    const words = part
      .split(/\s+/)
      .filter(w => w && !w.includes('@') && !/\d{4,}/.test(w) && !/x{2,}/i.test(w) && !/^[A-Z]{4}0[A-Z0-9]{6}$/i.test(w) && !CODES.has(w.toLowerCase().replace(/[^a-z0-9]/g, '')));
    const name = words.join(' ').replace(/[^\w &.'-]/g, '').replace(/\s+(?:in|ind)$/i, '').trim();
    if (name.length >= 2 && /[a-z]{2}/i.test(name)) return title(name).slice(0, 40).trim();
  }
  return d.slice(0, 40) || 'Transaction';
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * What the statement itself says it is, once it's open: a card statement has dues, a minimum due and a credit limit;
 * an account statement has withdrawals, deposits and a closing balance. The email's words can mislead (a bank
 * account email mentioning a credit card, one subject for both), so a clear answer here wins. Null when unclear.
 */
export function kindFromPdf(text: string): 'account' | 'card' | null {
  const hits = (res: RegExp[]) => res.filter((r) => r.test(text)).length;
  const card = hits([/credit\s*card\s*statement|card\s+statement/i, /total\s+(?:amount\s+)?dues?\b/i, /minimum\s+(?:amount\s+)?due/i, /credit\s+limit/i, /reward\s*points|available\s+credit/i]);
  const account = hits([/statement\s+of\s+account|account\s+statement/i, /withdrawal(?:\s*amt|s)?\b/i, /\bdeposit(?:\s*amt|s)?\b/i, /closing\s+balance/i, /\b(?:savings|current)\s+account\b|\bifsc\b/i]);
  if (card >= 2 && card > account) return 'card';
  if (account >= 2 && account > card) return 'account';
  return null;
}


/**
 * A card statement's summary (total due, minimum due, due date), read by position and by meaning rather than by
 * any one bank's wording, so a bank Align has never seen usually works:
 *  - a label is recognised by its words ("total" + "due"/"payable"/"outstanding", "min" + "due", "due" + "date"/"by"),
 *    including labels wrapped over two lines, and decoys ("previous statement dues", "current dues", limits) are skipped;
 *  - its value is the nearest amount/date below it in the same column, or beside it on the same line;
 *  - when several candidates exist, the combination that makes sense wins: minimum not above the total, a due date
 *    within about two months of `now`, preferring the topmost on the first pages.
 * Returns plain "Label: value" lines (empty when nothing credible is found), which parseCardBill reads first.
 */
export function summaryFromItems(items: PdfItem[], now = Date.now()): string {
  const MONEY = /(\d{1,3}(?:,\d{2,3})*(?:\.\d{2})|\d+\.\d{2})/;
  const DATE = /\b\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}\b|\b\d{1,2}[ -][A-Za-z]{3,9}\.?,?[ -]\d{2,4}\b|\b[A-Za-z]{3,9}\.? \d{1,2},? \d{4}\b/;
  type Phrase = { str: string; x0: number; x1: number; y: number; page: number };
  const phrases: Phrase[] = [];
  const sorted = [...items].sort((a, b) => a.page - b.page || b.y - a.y || a.x - b.x);
  for (const it of sorted) {
    const last = phrases[phrases.length - 1];
    if (last && last.page === it.page && Math.abs(last.y - it.y) <= 2 && it.x - last.x1 <= 8) {
      last.str += (it.x - last.x1 > 1 ? ' ' : '') + it.str;
      last.x1 = Math.max(last.x1, it.x + it.w);
    } else phrases.push({ str: it.str, x0: it.x, x1: it.x + it.w, y: it.y, page: it.page });
  }
  const words = (s: string) => s.toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const has = (w: string, re: RegExp) => re.test(` ${w} `);
  // The statement's own breakdown (HDFC: previous dues − payments/credits + purchases + finance charges = total)
  const PARTS: { kind: 'previous' | 'payments' | 'purchases' | 'charges'; re: RegExp }[] = [
    { kind: 'previous', re: /\b(?:previous|prior|opening|last) (?:statement )?(?:dues?|balance|outstanding)\b|\bbalance brought forward\b/ },
    { kind: 'payments', re: /\bpayments?(?: credits?)?(?: received)?\b|\bcredits? received\b/ },
    { kind: 'purchases', re: /\bpurchases?\b|\bdebits?\b|\bnew (?:charges|purchases|spends?)\b|\bspends?\b/ },
    { kind: 'charges', re: /\bfinance charges?\b|\binterest charges?\b|\bfees? (?:and|&) (?:other )?charges\b|\bother charges\b/ },
  ];
  const DECOY = /\b(previous|prior|last|opening|credit limit|available|cash limit|past|over limit|current dues|finance|charges|reward|points|payments?\s+(?:credits|received))\b/;

  type Kind = 'total' | 'min' | 'date' | 'previous' | 'payments' | 'purchases' | 'charges';
  const kindOf = (text: string): Kind | null => {
    const w = words(text);
    if (!w || w.length > 40) return null;
    const part = PARTS.find((x) => x.re.test(` ${w} `) && !/\b(?:minimum|min|limit|reward|points|total|date|by|on)\b/.test(w) && (x.kind === 'previous' || !/\b(?:due|dues|payable)\b/.test(w)));
    if (part) return part.kind;
    if (has(w, DECOY)) return null;
    if (has(w, /\bmin(?:imum)?\b/) && has(w, /\b(?:due|dues|payable|amount|amt|payment)\b/)) return 'min';
    if (has(w, /\b(?:due|pay)\b/) && has(w, /\b(?:date|by|on|before)\b/) && !has(w, /\b(?:amount|amt|total|min|minimum)\b/)) return 'date';
    if (has(w, /\blast date\b/) && has(w, /\bpayment\b/)) return 'date';
    if ((has(w, /\btotal\b/) && has(w, /\b(?:due|dues|payable|outstanding)\b/)) || has(w, /\b(?:amount payable|payable amount|net payable|amount to be paid|total outstanding|new balance|closing balance|total balance due|balance due|statement balance|total payment|total amount)\b/)) return 'total';
    return null;
  };

  type Cand = { kind: Kind; value: string; y: number; page: number; order: number };
  const cands: Cand[] = [];
  phrases.forEach((at, order) => {
    // The label may wrap over two lines: try it alone, and with the phrase just under it in the same column
    const under = phrases.find((q) => q !== at && q.page === at.page && q.y < at.y && at.y - q.y <= 16 && q.x1 >= at.x0 - 6 && q.x0 <= at.x1 + 6 && !MONEY.test(q.str) && !DATE.test(q.str));
    const tries: { text: string; bottom: Phrase }[] = [{ text: at.str, bottom: at }];
    if (under) tries.push({ text: `${at.str} ${under.str}`, bottom: under });
    for (const t of tries) {
      const kind = kindOf(t.text);
      if (!kind) continue;
      const lo = Math.min(at.x0, t.bottom.x0), hi = Math.max(at.x1, t.bottom.x1), mid = (lo + hi) / 2;
      const pick = (re: RegExp, near: Phrase[]) => near
        .map((p) => ({ p, v: p.str.replace(/\s+/g, ' ').match(re)?.[0] }))
        .filter((c): c is { p: Phrase; v: string } => !!c.v);
      const below = pick(kind === 'date' ? DATE : MONEY, phrases.filter((p) => p.page === at.page && p.y < t.bottom.y - 2 && t.bottom.y - p.y < 90 && p.x1 >= lo - 30 && p.x0 <= hi + 30))
        .sort((a, b) => {
          const dy = (t.bottom.y - a.p.y) - (t.bottom.y - b.p.y);
          if (Math.abs(dy) > 6) return dy;
          return Math.abs((a.p.x0 + a.p.x1) / 2 - mid) - Math.abs((b.p.x0 + b.p.x1) / 2 - mid);
        })[0];
      const beside = below ? undefined : pick(kind === 'date' ? DATE : MONEY, phrases.filter((p) => p.page === at.page && Math.abs(p.y - at.y) <= 4 && p.x0 >= at.x1 - 2 && p.x0 - at.x1 < 260)).sort((a, b) => a.p.x0 - b.p.x0)[0];
      const found = below || beside;
      if (found) cands.push({ kind, value: found.v, y: at.y, page: at.page, order });
    }
  });

  const toNum = (v: string) => parseFloat(v.replace(/,/g, ''));
  const dayMs = 86_400_000;
  const dateOk = (v: string) => {
    const d = Date.parse(v.replace(/(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})/, (_, a, b, y) => `${y.length === 2 ? 2000 + +y : y}-${String(b).padStart(2, '0')}-${String(a).padStart(2, '0')}`).replace(/,/g, ''));
    return Number.isFinite(d) && d >= now - 20 * dayMs && d <= now + 75 * dayMs;
  };
  const best = (kind: Kind) => cands.filter((c) => c.kind === kind).sort((a, b) => a.page - b.page || a.order - b.order);
  const totals = best('total').filter((c) => toNum(c.value) > 0);
  const mins = best('min');
  // A total with a minimum no larger than it, in that order of preference
  let total = totals[0];
  let min = mins[0];
  for (const t of totals) { const m = mins.find((x) => toNum(x.value) <= toNum(t.value)); if (m) { total = t; min = m; break; } }
  const dates = best('date');
  const date = dates.find((d) => dateOk(d.value)) || (dates.length ? undefined : undefined);

  // The statement's own breakdown, kept only when it adds up to the total (previous − payments + purchases + charges)
  const part = (kind: Kind) => { const c = best(kind)[0]; return c ? toNum(c.value) : null; };
  const [prev, pay, buy, chg] = [part('previous'), part('payments'), part('purchases'), part('charges')];
  const parts: string[] = [];
  if (total && (prev !== null || buy !== null)) {
    const sum = (prev ?? 0) - (pay ?? 0) + (buy ?? 0) + (chg ?? 0);
    if (Math.abs(sum - toNum(total.value)) <= 1) {
      if (prev !== null) parts.push(`Previous Balance: Rs. ${prev.toFixed(2)}`);
      if (pay !== null) parts.push(`Payments Received: Rs. ${pay.toFixed(2)}`);
      if (buy !== null) parts.push(`Purchases: Rs. ${buy.toFixed(2)}`);
      if (chg !== null) parts.push(`Finance Charges: Rs. ${chg.toFixed(2)}`);
    }
  }

  const out: string[] = [];
  if (total) out.push(`Total Amount Due: Rs. ${total.value}`);
  if (min && (!total || toNum(min.value) <= toNum(total.value))) out.push(`Minimum Amount Due: Rs. ${min.value}`);
  if (date) out.push(`Payment Due Date: ${date.value.replace(/,/g, '')}`);
  return [...out, ...parts].join('\n');
}

/** The breakdown lines summaryFromItems wrote into a statement's text, as numbers (each only if present). */
export function breakdownFromText(text: string): { previous?: number; payments?: number; purchases?: number; charges?: number } | null {
  const grab = (label: string) => { const m = text.match(new RegExp(`^${label}: Rs\\. ([\\d.]+)$`, 'm')); return m ? parseFloat(m[1]) : undefined; };
  const out = { previous: grab('Previous Balance'), payments: grab('Payments Received'), purchases: grab('Purchases'), charges: grab('Finance Charges') };
  const clean = Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as { previous?: number; payments?: number; purchases?: number; charges?: number };
  return Object.keys(clean).length ? clean : null;
}
