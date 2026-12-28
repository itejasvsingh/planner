import {
  baselines, joinedCells, kindFromPdf, linesFromItems, linesToRows, itemsToRows, parseDateCell,
  type PdfItem, type StatementRow,
} from './statementParse';

/**
 * Every transaction in a statement PDF, from its text and where it sits on the page. Pure, no AI; layouts are tested in
 * tests/statement-layouts.test.cjs.
 *
 * Banks print the same things in their own ways: a date, some details, an amount (or a withdrawal and a deposit
 * column) and, for an account, the balance after it. So several readings are tried, and the running balance decides:
 * a row counts only when the balance before it, plus or minus its amount, gives the balance after it. A figure that
 * can't be proved (a balance taken for an amount, say) is never recorded; the statement is "couldn't read" instead.
 */

// ---------------------------------------------------------------- figures

const CURRENCY = String.raw`(?:₹|${'`'}|\brs\.?|\binr|(?<!\S)c(?=\s*\d))`;
const FIGURE = new RegExp(
  String.raw`(?<sign>(?<![\w.])[-+]\s*)?(?<cur>${CURRENCY}\s*)?(?<sign2>-\s*)?(?<=(?:[₹${'`'}]|rs\.?|inr|c)[\s-]*|(?<![\w.])[-+]\s*|(?<![\d.,/:-]))(?<num>\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)(?![\d,]*\d|\.\d|\s*%|[/:]\d|-\d)(?<mark>\s*\(?(?:cr|dr)\b\.?\)?|\s*[CD](?=\s|$))?`, 'gi');

/** `sure`: written as money (a rupee sign, paise or commas), not just a number. */
type Figure = { value: number; sign: 1 | -1 | 0; sure: boolean; x0: number; x1: number; y: number };

/** The figures in a cell, each with its own place in it. */
function figures(cell: PdfItem): Figure[] {
  const letter = cell.w / Math.max(1, cell.str.length);
  return [...cell.str.matchAll(FIGURE)].map((m) => {
    const g = m.groups!;
    const mark = (g.mark || '').toLowerCase();
    const minus = /-/.test(`${g.sign || ''}${g.sign2 || ''}`);
    const sign: Figure['sign'] = /d/.test(mark) || minus ? -1 : /c/.test(mark) || /\+/.test(g.sign || '') ? 1 : 0;
    const end = m.index + m[0].length - (g.mark || '').length;
    return { value: parseFloat(g.num.replace(/,/g, '')), sign, sure: !!g.cur || /[.,]/.test(g.num), x0: cell.x + m.index * letter, x1: cell.x + end * letter, y: cell.y };
  });
}

const near = (a: number, b: number) => Math.abs(a - b) < 0.011;

/** Balances printed beside or under a label ("Opening balance", "Your Closing Balance on 30-11-26:"), wherever they are. */
export function labelledBalances(cells: PdfItem[], label: RegExp): number[] {
  const out: number[] = [];
  const last = (list: Figure[]) => { const f = list.filter((x) => x.sure).pop(); return f ? (f.sign < 0 ? -f.value : f.value) : null; };
  for (const c of cells) {
    const at = c.str.search(label);
    if (at < 0) continue;
    // In the same cell, after the label
    const own = last(figures({ ...c, str: c.str.slice(at) }));
    if (own !== null) { out.push(own); continue; }
    // The next cell on the line, when it's a figure (another label there means the values are underneath)
    const line = cells.filter((o) => o.page === c.page && Math.abs(o.y - c.y) <= 4 && o.x > c.x + 1).sort((a, b) => a.x - b.x);
    const beside = line.map((o) => last(figures(o))).find((v) => v !== null);
    if (line.length && !/[a-z]{4}/i.test(line[0].str) && beside !== undefined && beside !== null) { out.push(beside); continue; }
    const under = cells.filter((o) => o.page === c.page && o.y < c.y - 2 && c.y - o.y <= 40 && o.x < c.x + c.w + 12 && o.x + o.w > c.x - 12)
      .sort((a, b) => b.y - a.y).map((o) => last(figures(o))).find((v) => v !== null);
    if (under !== undefined && under !== null) out.push(under);
    else if (beside !== undefined && beside !== null) out.push(beside);
  }
  return [...new Set(out)];
}
const OPENING = /\b(?:opening|op\.?)\s*bal(?:ance)?\b|\bb(?:alance)?\s*\/\s*f\b|\b(?:balance\s+)?brought\s+forward\b/i;
const CLOSING = /\b(?:closing|cl\.?)\s*bal(?:ance)?\b|\bc\s*\/\s*f\b|\b(?:balance\s+)?carried\s+forward\b/i;

// ---------------------------------------------------------------- the table

type Key = 'date' | 'value' | 'desc' | 'debit' | 'credit' | 'amount' | 'balance' | 'mark' | 'skip';
type Column = { key: Key; x0: number; x1: number };
type Table = { cols: Column[]; y: number };

const HEADINGS: [Key, RegExp][] = [
  ['mark', /^(?:dr\s*\/\s*cr|cr\s*\/\s*dr|d\s*\/\s*c|c\s*\/\s*d)\b/i],
  ['value', /^(?:value|val\.?|eff(?:ective)?)\s*(?:date|dt)?\.?$/i],
  ['skip', /^(?:ref|chq|cheque|instrument|utr|branch|init|sl\b|s\.?\s*no|sr\b|ser|no\.|#|tran(?:saction)?\s*(?:type|id)|txn\s*(?:type|id|no)|type|mode|channel|code)/i],
  ['balance', /^(?:running|closing|available|avail\.?|ledger|book|current|total|a\/c|account)?\s*bal(?:ance)?s?\b/i],
  ['amount', /^(?:(?:txn|tran|transaction)\s*)?(?:amount|amt)\b(?!.*\b(?:dr|cr|debit|credit)\b)|^(?:withdrawals?|debits?)\b.*\/.*\b(?:deposits?|credits?)\b/i],
  ['debit', /^(?:withdrawals?|withdrawn|debits?|dr\b|paid\s*out|money\s*out|payments?$|amount\s*\(?(?:dr|debit))/i],
  ['credit', /^(?:deposits?|deposited|credits?|cr\b|paid\s*in|money\s*in|receipts?$|amount\s*\(?(?:cr|credit))/i],
  ['desc', /^(?:description|narration|particulars|details|remarks|naration|transaction\s*(?:details|remarks|description|particulars|reference|narration)|transactions?$)/i],
  ['date', /^(?:(?:txn|tran|trans|transaction|post(?:ing)?)\.?\s*)?(?:date|dt\.?)\b|^txn$/i],
];

/** The heading row: a date, a balance, and a withdrawal/deposit pair or an amount, within a line or two of each other. */
function headings(cells: PdfItem[]): Table[] {
  const found: Table[] = [];
  for (const a of cells) {
    if (HEADINGS.find(([, re]) => re.test(a.str.trim()))?.[0] !== 'balance') continue;
    const band = cells.filter((c) => Math.abs(c.y - a.y) <= 14);
    const cols: Column[] = [];
    for (const c of [...band].sort((p, q) => Math.abs(p.y - a.y) - Math.abs(q.y - a.y) || p.x - q.x)) {
      const key = HEADINGS.find(([, re]) => re.test(c.str.trim()))?.[0];
      if (!key) continue;
      const same = cols.find((k) => k.key === key);
      if (same && key !== 'skip') continue;
      cols.push({ key, x0: c.x, x1: c.x + c.w });
    }
    const has = (k: Key) => cols.some((c) => c.key === k);
    if (!has('date') || !(has('amount') || (has('debit') && has('credit')))) continue;
    // "Value" printed first with its "Date" under it isn't the transaction date
    if (!found.some((t) => Math.abs(t.y - a.y) < 20)) found.push({ cols, y: Math.min(...band.filter((c) => HEADINGS.some(([, re]) => re.test(c.str.trim()))).map((c) => c.y)) });
  }
  return found.sort((p, q) => q.y - p.y);
}

type Entry = StatementRow & { /** Recognised from a picture: what the amount and the balance could be */ could?: { amount: number[]; balance: number[] }; /** The amount came from a column or carried a sign that says which way it went */ clear?: boolean };

/** Rows of a table with a balance column. Null when no page has one. */
function readTable(cells: PdfItem[], slack: number, scanned: boolean): { rows: Entry[]; tables: number } {
  const rows: Entry[] = [];
  let table: Table | null = null;
  let tables = 0;
  for (const page of [...new Set(cells.map((c) => c.page))].sort((a, b) => a - b)) {
    const here = cells.filter((c) => c.page === page);
    const heads = headings(here);
    tables += heads.length;
    // A page can hold several tables (one per account); one without headings carries on from the last
    const parts: { table: Table; from: number; to: number }[] = heads.map((t, i) => ({ table: t, from: t.y - 1, to: heads[i + 1]?.y ?? -Infinity }));
    if (table && !heads.length) parts.push({ table, from: Infinity, to: -Infinity });
    for (const part of parts) {
      table = part.table;
      rows.push(...tableRows(here.filter((c) => c.y < part.from && c.y > part.to), part.table.cols, slack, scanned));
    }
  }
  return { rows, tables };
}

const DATE_TEXT = /^(?:\d{1,4}[/.-]|\d{1,2}[\s-]?[A-Za-z]{3})/;

// What follows the last row: totals, notes, the page's footer
const END = /\b(?:closing balance|carried forward|statement summary|transaction overview|all dates are|abbreviations|grand total|page total|need help|customer care|grievance|helpline|toll ?free|registered office|computer.generated|disclaimer|end of statement|does not require)\b|^\s*(?:total|page)\b/i;

/** "2 Dec" with "2026" printed under it is one date. */
function wholeDates(cells: PdfItem[]): PdfItem[] {
  const used = new Set<PdfItem>();
  const out = cells.map((c) => {
    if (!/^\d{1,2}[\s-][A-Za-z]{3}$/.test(c.str.trim())) return c;
    const year = cells.find((o) => !used.has(o) && o.page === c.page && /^20\d\d$/.test(o.str.trim()) && Math.abs(o.x - c.x) <= 8 && c.y - o.y > 0 && c.y - o.y <= 18);
    if (!year) return c;
    used.add(year);
    return { ...c, str: `${c.str.trim()} ${year.str.trim()}` };
  });
  return out.filter((_, i) => !used.has(cells[i]));
}

function tableRows(all: PdfItem[], cols: Column[], slack: number, scanned: boolean): Entry[] {
  const cells = wholeDates(all);
  const money = cols.filter((c) => ['debit', 'credit', 'amount', 'balance'].includes(c.key));
  const others = cols.filter((c) => c.key === 'skip' || c.key === 'desc');
  const dateCol = cols.find((c) => c.key === 'date')!;
  const mid = (c: { x0: number; x1: number }) => (c.x0 + c.x1) / 2;
  /** Which column a figure is under: figures line up with the right edge or the middle of their heading. */
  const columnOf = (f: Figure): Column | null => {
    const off = (c: Column) => Math.min(Math.abs(c.x1 - f.x1), Math.abs(mid(c) - mid(f)));
    const best = [...money, ...others].sort((a, b) => off(a) - off(b))[0];
    if (!best || !money.includes(best)) return null;
    // A bare number is only money right under its heading
    return f.sure || off(best) <= 8 ? best : null;
  };

  type Line = { y: number; date: string | null; text: string[]; figs: { col: Key; f: Figure }[]; mark: string };
  const lines: Line[] = baselines(cells, slack).map((row) => {
    const line: Line = { y: row[0].y, date: null, text: [], figs: [], mark: '' };
    for (const c of row) {
      const s = c.str.trim();
      const date = DATE_TEXT.test(s) ? parseDateCell(s) : null;
      if (date && c.x < dateCol.x1 + 14) {
        // Value date, when it's the one on the left, still says the day
        if (!line.date) line.date = date;
        // "03/12/26 UPI-GREEN LEAF": the details share the cell
        const rest = s.replace(/^\S+(?:\s+[A-Za-z]{3,9}[\s,'’-]+\d{2,4})?\s*/, '');
        if (rest && /[a-z]{2}/i.test(rest) && !parseDateCell(rest)) line.text.push(rest);
        continue;
      }
      if (date && s.length <= 12) continue;
      const mark = s.match(/^\(?(cr|dr)\)?\.?$/i)?.[1].toLowerCase();
      if (mark) {
        // Belongs to the figure just before it, when it was split from it
        const last = line.figs[line.figs.length - 1];
        if (last && last.f.sign === 0 && c.x - last.f.x1 <= 12) last.f.sign = mark === 'dr' ? -1 : 1;
        else if (last?.col === 'balance' || !last) line.mark = mark;
        continue;
      }
      if (/^[-–—]$|^(?:na|nil)$/i.test(s)) continue;
      const placed = figures(c).map((f) => ({ f, col: columnOf(f) })).filter((x) => x.col);
      if (placed.length && !/[a-z]{3}/i.test(s.replace(/\b(?:inr|rs)\b/gi, ''))) {
        for (const p of placed) line.figs.push({ col: p.col!.key, f: p.f });
        continue;
      }
      const left = c.x < dateCol.x0 - 2 && /^\d{1,4}\.?$/.test(s); // row number
      const ref = !/\s/.test(s) && cols.some((k) => k.key === 'skip' && Math.min(c.x + c.w, k.x1) - Math.max(c.x, k.x0) > 0 && (/\d/.test(s) || c.x >= k.x0 - 4));
      const time = /^\d{1,2}:\d{2}/.test(s);
      if (!left && !ref && !time) line.text.push(s);
    }
    return line;
  });

  const anchors = lines.filter((l) => l.figs.some((x) => x.col === 'balance'));
  if (!anchors.length) return [];
  // Each row's date: on its own line, else the nearest one not used by another row
  const free = lines.filter((l) => l.date && !anchors.includes(l));
  const dated = anchors.map((a, i) => {
    if (a.date) return { a, date: a.date, start: a.y };
    const above = anchors[i - 1]?.y ?? Infinity;
    const below = anchors[i + 1]?.y ?? -Infinity;
    // Above it first: a date further down is the next row's, unless there's none above
    const best = free.filter((l) => l.y < above && l.y > below && Math.abs(l.y - a.y) <= 60).sort((p, q) => Number(p.y < a.y) - Number(q.y < a.y) || Math.abs(p.y - a.y) - Math.abs(q.y - a.y))[0];
    if (best) free.splice(free.indexOf(best), 1);
    return { a, date: best?.date ?? null, start: Math.max(a.y, best?.y ?? -Infinity) };
  });

  // Details either start on the row's first line and run down, or are centred around it
  const runsDown = dated.filter((d) => lines.some((l) => l.text.length && Math.abs(l.y - d.start) <= 1)).length >= dated.length * 0.6;
  const text = dated.map(() => [] as string[]);
  if (runsDown) {
    let at = -1;
    let lastY = Infinity;
    let ended = false;
    for (const l of lines) {
      if (END.test(l.text.join(' '))) { ended = true; continue; }
      const next = dated.findIndex((d, i) => i > at && Math.abs(d.start - l.y) <= 1);
      if (next >= 0) { at = next; lastY = l.y; ended = false; }
      if (at < 0 || ended || !(l.text.length || l === dated[at].a)) continue;
      // A gap ends the row: what follows is the page's footer
      if (lastY - l.y > 24) continue;
      lastY = l.y;
      text[at].push(...l.text);
    }
  } else {
    for (const l of lines) {
      const i = dated.map((d, k) => [Math.abs(d.a.y - l.y), k]).sort((p, q) => p[0] - q[0])[0];
      if (l.text.length && i[0] <= 30) text[i[1]].push(...l.text);
    }
  }

  const rows: Entry[] = [];
  let day: string | null = null;
  dated.forEach((d, i) => {
    // No date of its own: some banks print the day once for several rows. On a picture it's more likely smudged, and is
    // only known when the rows around it are of one day
    const unsure = scanned && !d.date && day !== (dated.slice(i + 1).find((n) => n.date)?.date ?? null);
    day = d.date || day;
    if (!day) return;
    const figs = d.a.figs;
    const get = (k: Key) => figs.find((x) => x.col === k && x.f.value > 0)?.f;
    const bal = figs.find((x) => x.col === 'balance')!.f;
    const [out, into, amt] = [get('debit'), get('credit'), get('amount')];
    const description = text[i].join(' ').replace(/\s+/g, ' ').trim();
    const amount = out && !into ? out : into && !out ? into : amt;
    if (!amount) {
      // Brought forward, closing balance… or, on a picture, an amount that couldn't be made out
      if (scanned && d.date && description && !OPENING.test(description) && !CLOSING.test(description)) rows.push({ date: day, description, amount: 0, type: 'expense', ref: refOf(description), balance: bal.sign < 0 ? -bal.value : bal.value, could: { amount: [], balance: couldBe(bal.value) } });
      return;
    }
    // A mark on the figure itself ("51.00(Dr)") says more than the column it seems to be in
    const type = amount.sign ? (amount.sign < 0 ? 'expense' : 'income') : out && !into ? 'expense' : 'income';
    rows.push({
      date: day, description: description || 'Transaction', amount: amount.value, type, ref: refOf(description),
      balance: bal.sign < 0 || d.a.mark === 'dr' ? -bal.value : bal.value,
      clear: !!(out || into) || amount.sign !== 0,
      could: { amount: unsure ? [] : couldBe(amount.value), balance: couldBe(bal.value) },
    });
  });
  return rows;
}

/** Which way the details themselves say the money went, or null: banks' own codes ("WDL TFR", "BY TRANSFER", "/CR/"). */
export function wayOf(description: string): 'expense' | 'income' | null {
  const d = ` ${description.replace(/[_*]/g, ' ')} `;
  const out = /[\s/-](?:dr|debit|wdl|withdrawal|withdrawn|atm|atw|nwd|eaw|atl|nfs|pos|pur|pcd|ecom|emi|chrgs?|charges?|chgs?|fees?|gst|tds|sent|paid to)[\s/:-]|\bto (?:transfer|trf|upi)\b|\bach d\b|\bach ?dr\b|\bupi-?out\b/i.test(d);
  const into = /[\s/-](?:cr|credit|dep|deposit|salary|sal|refund|reversal|cashback|dividend|received|interest|int)[\s/:.-]|\bby (?:transfer|trf|upi|cash|clg)\b|\bach c\b|\bach ?cr\b|\bupi-?in\b|\bint\.? ?(?:pd|paid)\b/i.test(d);
  return out === into ? null : out ? 'expense' : 'income';
}

/** The 12-digit UPI/IMPS number, as SMS and emails carry it; also when the line broke in the middle of it. */
const refOf = (s: string) => s.match(/(?<!\d)\d{12}(?!\d)/)?.[0] ?? null;

// ---------------------------------------------------------------- proving it

type Proof = { rows: StatementRow[]; proved: number; total: number; spared?: number };

/**
 * What a figure recognised from a picture could be. The rupee sign is often taken for a digit ("₹2.05" read as
 * "32.05"), so the figure without its first digit is a candidate too; only the running balance picks between them.
 */
function couldBe(value: number): number[] {
  const s = String(value);
  const rest = /^\d{2}/.test(s) ? parseFloat(s.slice(1)) : NaN;
  return rest > 0 ? [value, rest] : [value];
}

/** `prove`, for a picture: finds the one reading of every figure in which each balance follows from the one before. */
function proveScanned(found: Entry[], openings: number[]): Proof {
  /** `jump`: how far balances moved where a row couldn't be proved; the smallest is the likeliest reading. */
  type Path = { at: number; score: number; jump: number; gap: boolean; rows: StatementRow[] };
  const none: Path = { at: 0, score: 0, jump: 0, gap: false, rows: [] };
  const better = (a: Path, b: Path) => a.score > b.score || (a.score === b.score && a.jump < b.jump);
  const run = (list: Entry[]): Proof => {
    let paths: Path[] = openings.flatMap(couldBe).map((at) => ({ at, score: 0, jump: 0, gap: false, rows: [] }));
    list.forEach((r, i) => {
      const { clear, could, ...row } = r;
      const signs = r.balance! < 0 ? -1 : 1;
      const next = new Map<number, Path>();
      const offer = (p: Path) => { const have = next.get(p.at); if (!have || better(p, have)) next.set(p.at, p); };
      for (const b of could!.balance) {
        const at = signs * b;
        for (const p of paths) for (const a of could!.amount) {
          const type = near(p.at - a, at) ? 'expense' as const : near(p.at + a, at) ? 'income' as const : null;
          // After a gap the balance could be either reading of itself, so it's not kept as the account's balance
          if (type) offer({ ...p, at, score: p.score + 1, rows: [...p.rows, { ...row, amount: a, balance: p.gap ? null : at, type }] });
        }
        // Not proved: left out, and the next row starts from this balance
        for (const p of paths.length ? paths : [none]) offer({ at, score: p.score, jump: p.jump + Math.abs(at - p.at), gap: p.gap || i > 0, rows: p.rows });
      }
      void clear;
      paths = [...next.values()];
    });
    const best = paths.reduce<Path>((x, y) => (better(y, x) ? y : x), none);
    return { rows: best.rows, proved: best.score, total: list.length };
  };
  const down = run(found);
  const up = run([...found].reverse());
  return up.proved > down.proved ? up : down;
}

/** Keeps the rows the running balance proves, with the direction it shows; oldest first. */
function prove(found: Entry[], openings: number[]): Proof {
  const run = (list: Entry[]): Proof => {
    const step = (before: number, r: Entry) => (near(before - r.amount, r.balance!) ? 'expense' as const : near(before + r.amount, r.balance!) ? 'income' as const : null);
    const kept: StatementRow[] = [];
    let proved = 0;
    let total = 0;
    let spared = 0; // a first row left out for want of a direction says nothing against the rest
    list.forEach((r, i) => {
      const { clear, could, ...row } = r;
      void could;
      if (r.balance === null) { total++; return; }
      const prev = list.slice(0, i).reverse().find((x) => x.balance !== null)?.balance;
      const type = (prev !== undefined && prev !== null ? step(prev, r) : null) || openings.map((o) => step(o, r)).find(Boolean) || null;
      total++;
      if (type) { proved++; kept.push({ ...row, type }); return; }
      // The first row of an account whose opening balance isn't printed: its own column says which way, and the next row
      // following from its balance shows that figure is a balance
      const next = list[i + 1];
      const follows = !next || next.balance === null || !!step(r.balance, next);
      // …but which way it went must come from its column, its sign or its details. With none of those it's left out
      const said = clear ? r.type : wayOf(r.description);
      if (i === 0 && follows && said) { proved += openings.length ? 0.9 : 1; kept.push({ ...row, type: said }); return; }
      if (i === 0 && follows && !openings.length) spared = 1;
      // A second account in the same table starts from its own balance
      else if (clear && next && follows && list.length > 8) { proved += 0.9; kept.push(row); }
    });
    return { rows: kept, proved, total, spared };
  };
  const down = run(found);
  const up = run([...found].reverse());
  return up.proved > down.proved ? up : down;
}

const NOTHING = /\bno\s+(?:transactions?|activity|records?|entries)\b(?!\s+(?:fees?|charges?|limit))|\b(?:not|n't)\s+(?:have|had|made|find|found)\s+any\s+transactions?\b/i;

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const DATED_LINE = new RegExp(`^\\s*(?:\\d{1,4}[.)]?\\s+)?(?:\\d{1,2}[\\s/.-]+(?:\\d{1,2}[\\s/.-]|${MONTH}\\b)|\\d{4}[/-]\\d{1,2}[/-]\\d{1,2}(?!\\d)|${MONTH}\\s+\\d{1,2}(?!\\d))`, 'i');
const LIST_HEADING = /\bdate\b.*\b(?:narration|particulars|description|details|remarks|reference|withdrawals?|deposits?|debits?|credits?|amount|balance)\b/i;

/**
 * Balances, but no dated line and no heading of a list: some SBI e-statements hold only summaries. That isn't the same as "no transactions":
 * what their summary columns mean isn't known, so nothing is claimed about the month.
 */
const onlySummary = (lines: string[]) => /\baccount\b/i.test(lines.join('\n')) && lines.some((l) => /\bbalance\b/i.test(l)) && lines.some((l) => /\d\.\d{1,2}(?![\d.])/.test(l)) &&
  !lines.some((l) => DATED_LINE.test(l) || LIST_HEADING.test(l));

export type Reading = {
  rows: StatementRow[]; lines: string[];
  /** It's a statement, for a time with no transactions. */
  empty: boolean;
  /** Its text has balances but no list of transactions at all (which may still be in a picture). */
  bare?: boolean;
  card: boolean;
  /** Rows the balance proved, of the rows found (account statements). */
  proved: number; total: number;
};

/** A picture's text: the rupee sign comes out as one of these when it stands before a figure. */
const unsmudge = (items: PdfItem[]) => items.map((c) => ({ ...c, str: c.str.replace(/^([-+—–]?)\s*[*X%#=&¥€£zZF]\s*(?=\d)/, (_, s: string) => `${s ? s.replace(/[—–]/, '-') : ''}₹`).replace(/^UP[1I]1?(?=[/-])/, 'UPI').replace(/[‘’`´“”"]/g, "'").replace(/^(\d{1,2})['.,](?=[A-Za-z]{3})/, '$1 ') }));

export function readRows(given: PdfItem[], opts: { /** Text recognised from a picture: figures may be misread */ scanned?: boolean; /** What the email called it, for a PDF that doesn't say */ card?: boolean } = {}): Reading {
  const items = opts.scanned ? unsmudge(given) : given;
  const lines = linesFromItems(items);
  const text = lines.join('\n');
  const kind = kindFromPdf(text);
  const card = kind ? kind === 'card' : !!opts.card;
  const loose = [3, 5].map((slack) => ({ slack, cells: joinedCells(items, slack) }));
  const openings = [...new Set(loose.flatMap((l) => labelledBalances(l.cells, OPENING)))];
  const closings = [...new Set(loose.flatMap((l) => labelledBalances(l.cells, CLOSING)))];
  let best: Proof = { rows: [], proved: 0, total: 0 };
  let tables = 0;
  let unbalanced: StatementRow[] = [];
  const consider = (found: Entry[]) => {
    const withBalance = found.filter((r) => r.balance !== null);
    if (!withBalance.length) { if (found.length > unbalanced.length) unbalanced = found; return; }
    const p = opts.scanned ? proveScanned(withBalance, openings) : prove(found, openings);
    // Mostly unproved means the columns were misread: nothing from it is trusted
    // (From a picture the first row may have nothing to be proved by)
    if (opts.scanned ? p.proved < 2 || p.proved < (p.total - 1) * 0.75 : p.proved < (p.total - (p.spared || 0)) * 0.8) return;
    if (p.proved > best.proved + 0.01 || (p.proved > best.proved - 0.2 && p.rows.length > best.rows.length)) best = p;
  };
  for (const v of [...loose, { slack: 3, cells: items }]) {
    const t = readTable(v.cells, v.slack, !!opts.scanned);
    tables = Math.max(tables, t.tables);
    consider(t.rows);
  }
  if (!opts.scanned) {
    for (const v of [items, ...loose.map((l) => l.cells)]) consider(itemsToRows(v));
    for (const l of [linesFromItems(items), ...loose.map((v) => linesFromItems(v.cells, v.slack))]) consider(linesToRows(l, { openings }));
  }
  // Called a card statement, but its rows follow a running balance: it's an account's. Read as a card's, each balance
  // would be taken for an amount
  if (card && best.proved < 2) return readCard(items, loose, lines, !!opts.scanned);
  let rows = best.rows;
  // No balance printed at all (some wallets and apps): nothing to prove against, so only when the statement has none
  if (!rows.length && !opts.scanned && unbalanced.length && !/\bbalance\b/i.test(text)) rows = unbalanced;

  const same = closings.some((c) => openings.includes(c));
  const empty = !rows.length && /statement|account|transactions?/i.test(text) && (NOTHING.test(text) || (same && !best.total && !movesMoney(loose[0].cells, tables)));
  return { rows, lines, empty, bare: !rows.length && !empty && onlySummary(lines), card: false, proved: Math.floor(best.proved), total: best.total };
}

/** Some dated line carries two different figures: there are transactions, whether or not they could be read. */
function movesMoney(cells: PdfItem[], tables: number): boolean {
  if (!tables) return false;
  return baselines(cells, 4).some((row) => row.some((c) => DATE_TEXT.test(c.str.trim()) && parseDateCell(c.str)) && new Set(row.flatMap(figures).filter((f) => f.sure && f.value > 0).map((f) => f.value)).size > 1);
}

/** A card statement has no running balance; its rows are checked against the totals it prints, where it does. */
function readCard(items: PdfItem[], loose: { slack: number; cells: PdfItem[] }[], lines: string[], scanned: boolean): Reading {
  let rows: StatementRow[] = [];
  const consider = (found: StatementRow[]) => { if (found.length > rows.length) rows = found; };
  for (const l of [...loose].reverse()) consider(linesToRows(linesFromItems(l.cells, l.slack), { card: true }));
  consider(linesToRows(lines, { card: true }));
  consider(itemsToRows(items));
  for (const l of loose) consider(itemsToRows(l.cells));
  if (scanned && rows.length) {
    // Figures may be misread: they count only when what they add up to is printed on the statement as well
    const printed = items.flatMap(figures).filter((f) => f.sure).map((f) => f.value);
    const adds = (type: StatementRow['type']) => {
      const own = rows.filter((r) => r.type === type).map((r) => r.amount);
      const sum = own.reduce((a, b) => a + b, 0);
      return !own.length || printed.filter((v) => near(v, sum)).length > own.filter((v) => near(v, sum)).length;
    };
    if (!adds('expense') || !adds('income')) rows = [];
  }
  return { rows, lines, empty: !rows.length && NOTHING.test(lines.join('\n')), card: true, proved: 0, total: rows.length };
}

// Words that belong to the form, not to the person: all that an outline may show
const FORM = new Set(('date txn tran transaction transactions value post posting description narration particulars details remarks reference ref no chq cheque number utr branch init type mode id ' +
  'withdrawal withdrawals deposit deposits debit debits credit credits amount amt balance bal running closing opening available total totals brought carried forward statement account summary period from to of ' +
  'nil dr cr inr rs upi neft imps rtgs ach page savings current minimum due payment limit points reward sl sr').split(' '));

/**
 * How an unread statement is laid out, for the log: letters become "x" except the form's own words, every digit "9" (a bare zero "nil").
 * No name, number or amount can be told from it.
 */
export function outline(lines: string[], max = 28): string {
  const hide = (l: string) => l.replace(/(?<![\p{N}.,/:-])0(?:\.0+)?(?![\p{N}.,/:-])/gu, 'nil').replace(/\p{N}+/gu, (d) => '9'.repeat(Math.min(d.length, 4))).replace(/[\p{L}\p{M}]+/gu, (w) => (FORM.has(w.toLowerCase()) ? w.toLowerCase() : /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*$/i.test(w) ? 'Mon' : 'x')).replace(/(?:x[^\w]*){3,}/g, 'x… ').trim();
  const telling = lines.filter((l) => /\d[.,]\d|\d[/-]\d|balance|debit|credit|withdraw|deposit|date|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\W{0,3}\d/i.test(l)).map(hide);
  return telling.slice(0, max).map((l) => l.slice(0, 90)).join(' ¶ ');
}
