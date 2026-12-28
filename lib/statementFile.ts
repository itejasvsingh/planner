import * as XLSX from 'xlsx';
import { getDocumentProxy } from 'unpdf';
import { outline, readRows, type Reading } from './statementLedger';
import { recognisePages } from './statementOcr';
import { summaryFromItems, upright, tableToRows, type PdfItem, type RawText, type StatementRow } from './statementParse';

export type ReadResult =
  | { status: 'ok'; /** Empty: a statement for a time with no transactions */ rows: StatementRow[]; text?: string; /** Rows seen but not proved by the balance, so left out */ missed?: number; /** Read from a picture */ scanned?: boolean }
  | { status: 'password'; incorrect: boolean }
  | {
    status: 'unreadable'; message: string; text?: string;
    /** 'scan': a picture that couldn't be read; 'time': a picture, not reached yet; 'layout': nothing in it could be proved; 'summary': no list of transactions, neither in its text nor in its pictures */
    reason?: 'scan' | 'time' | 'layout' | 'summary';
    /** For the log: how the page is laid out, with every name, word and digit hidden */
    outline?: string;
  };

/** Positioned text of a PDF. */
async function pdfItems(data: Uint8Array, password?: string): Promise<PdfItem[]> {
  const pdf = await getDocumentProxy(data, password ? { password } : {});
  const items: PdfItem[] = [];
  for (let p = 1; p <= Math.min(pdf.numPages, 60); p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const raw = (content.items as RawText[]).filter((it) => it.str && it.transform && it.str.trim());
    items.push(...upright(raw, p));
  }
  return items;
}

function asResult(items: PdfItem[], read: Reading): Extract<ReadResult, { status: 'ok' | 'unreadable' }> {
  // The summary boxes (total due, minimum, due date) read by position come first, so they're found before stray numbers
  const summary = summaryFromItems(items);
  const text = (summary ? `${summary}\n` : '') + read.lines.join('\n');
  if (text.replace(/\s/g, '').length < 40) {
    return { status: 'unreadable', reason: 'scan', message: 'This PDF is a picture whose text couldn’t be read. Download the statement as Excel or CSV from your bank instead.' };
  }
  const rows = withoutBalanceLines(read.rows);
  if (rows.length || read.empty) return { status: 'ok', rows, text, missed: read.card ? 0 : Math.max(0, read.total - read.rows.length) };
  return { status: 'unreadable', reason: 'layout', outline: outline(read.lines), message: 'The transactions in this PDF couldn’t be read for certain, so none were added.', text };
}

/** "Opening balance", "Closing balance", "B/F" lines state a balance; they aren't transactions. */
function withoutBalanceLines(rows: StatementRow[]) {
  return rows.filter((r) => !/^\s*(?:opening|closing)\s+bal(?:ance)?\b|\bbalance\s+(?:brought|carried)\s+forward\b|^\s*(?:b\/f|c\/f)\b/i.test(r.description));
}

/** Whether a PDF needs a password to open (opens it without reading any pages). */
export async function isLockedPdf(buf: Buffer): Promise<boolean | null> {
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') return null;
  try {
    await getDocumentProxy(new Uint8Array(buf));
    return false;
  } catch (e) {
    return (e as { name?: string })?.name === 'PasswordException' ? true : null;
  }
}

/** Reads a statement file (PDF, XLSX, XLS, CSV or the HTML-as-.xls some banks send) into transactions. */
/** `ocrUntil`: a statement that is only a picture may be read with text recognition until then (it takes seconds a page). */
export async function readStatement(buf: Buffer, password?: string, opts: { ocrUntil?: number; /** The email said it's a credit card's */ card?: boolean } = {}): Promise<ReadResult> {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') {
    let items: PdfItem[];
    try {
      items = await pdfItems(new Uint8Array(buf), password);
    } catch (e) {
      const err = e as { name?: string; code?: number };
      if (err?.name === 'PasswordException') return { status: 'password', incorrect: err.code === 2 };
      return { status: 'unreadable', message: 'This PDF could not be opened.' };
    }
    const first = readRows(items, { card: opts.card });
    const typed = asResult(items, first);
    if (typed.status === 'ok') return typed;
    const bare = !!first.bare;
    // A picture, or letters stored under the wrong codes, so that not one date or amount can be seen in all that text
    const legible = /\d{1,2}[\s/.-](?:\d{1,2}|[A-Za-z]{3,9})[\s/.,'’-]+\d{2,4}/.test(typed.text || '') && /\d[.,]\d/.test(typed.text || '');
    if (typed.reason !== 'scan') { if (legible && !bare) return typed; typed.reason = 'scan'; }
    if (!opts.ocrUntil) return typed;
    try {
      const seen = await recognisePages(buf, password, opts.ocrUntil);
      if (!seen) return { ...typed, reason: 'time' };
      if (seen === 'long') return typed;
      const second = readRows(seen, { scanned: true, card: opts.card });
      const read = asResult(seen, second);
      // Its pictures hold no list either. The typed text is kept: it's exact
      if (bare && second.bare) return { ...typed, reason: 'summary', message: 'This PDF has only a summary, without a list of transactions. Download the full statement from your bank instead.' };
      if (read.status === 'ok') return { ...read, scanned: true };
      // Not a picture after all: its typed layout tells more than the recognised one
      return bare ? { ...typed, reason: 'layout' } : { ...read, reason: 'scan' };
    } catch (e) {
      console.warn('Text recognition failed:', (e as Error).message.slice(0, 200));
      return typed;
    }
  }

  let wb: XLSX.WorkBook;
  try {
    // raw: CSV text stays text, so day-first dates aren't misread as US month-first.
    wb = XLSX.read(buf, { type: 'buffer', cellDates: true, dense: true, raw: true });
  } catch {
    return { status: 'unreadable', message: 'Use a PDF, Excel (.xls/.xlsx) or CSV statement.' };
  }
  let best: StatementRow[] = [];
  for (const name of wb.SheetNames) {
    const table = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, raw: true, defval: '' });
    const rows = tableToRows(table);
    if (rows.length > best.length) best = rows;
  }
  best = withoutBalanceLines(best);
  return best.length ? { status: 'ok', rows: best } : { status: 'unreadable', message: 'No transactions found. Check that the file has Date, Description and amount columns.' };
}
