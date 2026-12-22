import { open } from './secretBox';

export type StatementPasswordHints = {
  fullName?: string;
  dob?: string;
  pan?: string;
  last4?: string;
};

/** Strip all non-digit characters from a DOB string. */
function stripDigits(val: string | undefined): string | undefined {
  if (!val) return undefined;
  return val.replace(/\D/g, '');
}

const MAX_CANDIDATES = 20;

// Deterministic candidate generation from subject, text, and optional hints.
// Candidates are built by trying various combinations of the provided fields.
// The function is deliberately simple and deterministic - no LLM involvement.
export function buildStatementPasswordCandidates({
  subject,
  text,
  hints,
  maxCandidates = MAX_CANDIDATES,
}: {
  subject: string;
  text: string;
  hints?: StatementPasswordHints;
  maxCandidates?: number;
}): string[] {
  const candidates: string[] = [];

  // Helper to add candidates from a string value
  const addIf = (val: string | undefined) => {
    if (val && !candidates.includes(val)) candidates.push(val);
  };

  // 1. Direct hints (fullName, dob, pan, last4) - already decrypted
  if (hints) {
    addIf(hints.fullName);
    addIf(stripDigits(hints.dob));
    addIf(hints.pan);
    addIf(hints.last4);
  }

  // 2. Extract last4 from text if not already provided
  const textLast4 = text.match(/\b(\d{4})\b/g)?.[0];
  if (textLast4 && !candidates.includes(textLast4)) candidates.push(textLast4);

  // 3. Common password patterns derived from subject/text
  // These are deterministic patterns, never sending raw email to LLM
  const subjectLower = subject.toLowerCase();
  const textLower = text.toLowerCase();

  // Bank/account related patterns
  if (/savings|account/i.test(textLower) || /savings|account/i.test(subjectLower)) {
    candidates.push('savings123');
    candidates.push('account123');
  }

  // Card related patterns
  if (/credit.?card|card.?statement/i.test(textLower) || /credit.?card|card.?statement/i.test(subjectLower)) {
    candidates.push('credit123');
    candidates.push('card123');
  }

  // Common statement passwords
  candidates.push('statement');
  candidates.push('pdfpass');
  candidates.push('bankstmt');
  candidates.push('statement2024');
  candidates.push('bank2024');

  // Deduplicate and cap
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const c of candidates) {
    if (!seen.has(c) && c.length > 0) {
      seen.add(c);
      unique.push(c);
    }
    if (unique.length >= maxCandidates) break;
  }

  return unique;
}