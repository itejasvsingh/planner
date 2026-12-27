/**
 * The passwords a bank is likely to have put on the person's own statement PDF, worked out from the details they saved
 * (name, date of birth, PAN), their card's last digits and their mobile number. Banks build them from the same few
 * pieces ("first four letters of your name in capitals + DDMM of birth"), but published guides disagree on which bank
 * uses which, so the bank's likely ones only come first; the other real combinations follow. Never generic words.
 * Pure (no imports), tested in tests/statement-password.test.cjs.
 */
export type StatementPasswordHints = {
  fullName?: string;
  dob?: string;
  pan?: string;
  /** Last four digits of cards (or the account) this statement may be for, likeliest first */
  last4s?: string[];
  /** The person's mobile number, any format */
  mobile?: string;
};

/** Bump when the combinations improve: statements that couldn't be opened before are tried once more. */
export const GUESS_VERSION = 2;
const MAX_CANDIDATES = 60;

/** "14/05/1998", "1998-05-14", "14051998", "14-5-98" → its parts; null when it isn't a real date. */
export function parseDob(raw?: string | null): { dd: string; mm: string; yyyy: string } | null {
  const s = String(raw || '').trim();
  let m = s.match(/^(\d{4})[-/. ](\d{1,2})[-/. ](\d{1,2})$/);
  let [y, mo, d] = m ? [+m[1], +m[2], +m[3]] : [0, 0, 0];
  if (!m) {
    m = s.match(/^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{4}|\d{2})$/) || s.match(/^(\d{2})(\d{2})(\d{4})$/);
    if (!m) return null;
    [d, mo, y] = [+m[1], +m[2], +m[3]];
    if (m[3].length === 2) y += y > new Date().getFullYear() % 100 ? 1900 : 2000;
  }
  const at = new Date(Date.UTC(y, mo - 1, d));
  if (y < 1900 || at.getTime() > Date.now() || at.getUTCMonth() !== mo - 1 || at.getUTCDate() !== d) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return { dd: pad(d), mm: pad(mo), yyyy: String(y) };
}

export const isPan = (s?: string | null) => /^[A-Z]{5}\d{4}[A-Z]$/i.test(String(s || '').trim());

/** The first four letters as banks take them: from the whole name run together, and from the first name when it's shorter. */
function nameStarts(fullName?: string): string[] {
  const words = String(fullName || '').replace(/^\s*(?:mr|mrs|ms|miss|dr|shri|smt)\.?\s+/i, '').replace(/[^A-Za-z\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return [...new Set([words.join('').slice(0, 4), words[0].slice(0, 4), ...(words[0].length < 4 ? [words.join(' ').slice(0, 4).trimEnd()] : [])])];
}

export function buildStatementPasswordCandidates({ bankId, kind, hints, maxCandidates = MAX_CANDIDATES }: {
  bankId: string;
  kind: 'account' | 'card';
  hints: StatementPasswordHints;
  maxCandidates?: number;
}): string[] {
  const names = nameStarts(hints.fullName);
  const dob = parseDob(hints.dob);
  const last4s = [...new Set((hints.last4s || []).filter((x) => /^\d{4}$/.test(x)))].slice(0, 4);
  const mobile = String(hints.mobile || '').replace(/\D/g, '').slice(-10);
  const pan = isPan(hints.pan) ? hints.pan!.trim().toUpperCase() : null;

  const ddmm = dob ? [dob.dd + dob.mm] : [];
  const ddmmyy = dob ? [dob.dd + dob.mm + dob.yyyy.slice(2)] : [];
  const ddmmyyyy = dob ? [dob.dd + dob.mm + dob.yyyy] : [];
  const yyyy = dob ? [dob.yyyy] : [];
  const upper = names.map((n) => n.toUpperCase());
  const lower = names.map((n) => n.toLowerCase());
  const title = names.map((n) => n[0].toUpperCase() + n.slice(1).toLowerCase());
  const join = (a: string[], b: string[], sep = '') => a.flatMap((x) => b.map((y) => x + sep + y));

  // Likely for this bank, from published guides and the banks' own emails
  const first: Record<string, string[][]> = {
    hdfc: kind === 'card' ? [join(upper, last4s), join(upper, ddmm)] : [join(upper, ddmm)],
    icici: [join(lower, ddmm)],
    sbicard: [join(ddmmyyyy, last4s), join(upper, ddmm)],
    sbi: mobile.length === 10 ? [join(ddmm, [mobile.slice(-4)], '@'), join([mobile.slice(-5)], ddmmyy)] : [],
    axis: [join(upper, ddmm), join(upper, last4s)],
    kotak: [join(lower, ddmm), ddmmyyyy],
    indusind: [join(lower, ddmm), join(upper, ddmm)],
    bob: [join(lower, ddmm)],
    rbl: [join(upper, ddmmyy), join(lower, ddmmyy)],
    idfc: [ddmmyyyy, ddmm],
    hsbc: [join(ddmmyy, last4s)],
  };
  const all = [
    ...(first[bankId] || []),
    // The usual shapes, commonest first
    join(upper, ddmm), join(lower, ddmm), join(upper, last4s), join(lower, last4s), ddmmyyyy, join(ddmmyyyy, last4s), join(ddmm, last4s),
    pan ? [pan, pan.toLowerCase()] : [],
    join(upper, ddmmyyyy), join(lower, ddmmyyyy), join(upper, ddmmyy), join(lower, ddmmyy), join(upper, yyyy), join(lower, yyyy),
    ddmmyy, ddmm, join(title, ddmm), join(title, last4s), last4s, mobile.length === 10 ? [mobile] : [],
  ].flat();
  return [...new Set(all)].slice(0, maxCandidates);
}
