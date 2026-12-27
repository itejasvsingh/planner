import * as XLSX from 'xlsx';
import { getDocumentProxy } from 'unpdf';
import { readRows, summaryFromItems, upright, tableToRows, type PdfItem, type RawText, type StatementRow } from './statementParse';

export type ReadResult =
  | { status: 'ok'; /** Empty: a statement for a time with no transactions */ rows: StatementRow[]; text?: string }
  | { status: 'password'; incorrect: boolean }
  | { status: 'unreadable'; message: string; text?: string; /** 'scan': a picture with no text; 'layout': text, but no transactions recognised */ reason?: 'scan' | 'layout'; /** Counts only, for the log: how many lines, with a date, with an amount */ shape?: string };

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

const shapeOf = (items: PdfItem[], lines: string[]) => {
  const count = (re: RegExp) => lines.filter((l) => re.test(l)).length;
  return `pieces=${items.length} lines=${lines.length} dated=${count(/\b\d{1,2}[\s/.-](?:\d{1,2}|[A-Za-z]{3,9})\b/)} priced=${count(/\d\.\d{2}\b/)}`;
};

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
export async function readStatement(buf: Buffer, password?: string): Promise<ReadResult> {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') {
    let items: PdfItem[];
    try {
      items = await pdfItems(new Uint8Array(buf), password);
    } catch (e) {
      const err = e as { name?: string; code?: number };
      if (err?.name === 'PasswordException') return { status: 'password', incorrect: err.code === 2 };
      return { status: 'unreadable', message: 'This PDF could not be opened.' };
    }
    // The summary boxes (total due, minimum, due date) read by position come first, so they're found before stray numbers
    const summary = summaryFromItems(items);
    const read = readRows(items);
    const text = (summary ? `${summary}\n` : '') + read.lines.join('\n');
    if (text.replace(/\s/g, '').length < 40) {
      return { status: 'unreadable', reason: 'scan', message: 'This PDF looks like a scanned image. Download the statement as Excel or CSV from your bank instead.' };
    }
    const rows = withoutBalanceLines(read.rows);
    return rows.length || read.empty ? { status: 'ok', rows, text } : { status: 'unreadable', reason: 'layout', shape: shapeOf(items, read.lines), message: 'No transactions found in this PDF.', text };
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
