import { open } from './secretBox';

export type StatementPasswordHints = {
  fullName?: string;
  dob?: string;
  pan?: string;
  last4?: string;
};

const MAX_CANDIDATES = 20;

// Helper: parse DOB string into normalized formats
// Supports: YYYYMMDD, YYMMDD, MMDD, DDMM
function parseDOB(hintsDOB?: string): { ddmmyyyy?: string; ddmmyy?: string; ddmm?: string; mmdd?: string } | null {
  if (!hintsDOB) return null;

  // Normalize: remove separators and whitespace
  const normalized = hintsDOB.replace(/[\s/\-]/g, '').trim();

  // Validate: must be all digits
  if (!/^\d+$/.test(normalized)) return null;

  if (normalized.length === 8) {
    // YYYYMMDD format
    const year = normalized.substring(0, 4);
    const month = normalized.substring(4, 6);
    const day = normalized.substring(6, 8);
    // Validate month 01-12 and day 01-31
    if (month >= '01' && month <= '12' && day >= '01' && day <= '31') {
      return {
        ddmmyyyy: `${day}${month}${year}`,
        ddmmyy: `${day}${month}${year.slice(2)}`,
        ddmm: `${day}${month}`,
        mmdd: `${month}${day}`,
      };
    }
  } else if (normalized.length === 6) {
    // YYMMDD format
    const year = normalized.substring(0, 2);
    const month = normalized.substring(2, 4);
    const day = normalized.substring(4, 6);
    if (month >= '01' && month <= '12' && day >= '01' && day <= '31') {
      return {
        ddmmyyyy: `${day}${month}${year}20`,
        ddmmyy: `${day}${month}${year}`,
        ddmm: `${day}${month}`,
        mmdd: `${month}${day}`,
      };
    }
  } else if (normalized.length === 4) {
    // Could be MMDD or YYMM
    const month = normalized.substring(0, 2);
    const day = normalized.substring(2, 4);
    if (day >= '01' && day <= '31') {
      // Likely MMDD
      return {
        ddmmyyyy: `${day}01${month}2000`,
        ddmmyy: `${day}${month}`,
        ddmm: `${day}${month}`,
        mmdd: `${month}${day}`,
      };
    }
    // Could be YYMM
    return {
      ddmmyyyy: `${normalized.substring(2, 4)}01${normalized.substring(0, 2)}2000`,
      ddmmyy: `${normalized.substring(2, 4)}${normalized.substring(0, 2)}`,
      ddmm: `${normalized.substring(2, 4)}${normalized.substring(0, 2)}`,
      mmdd: `${normalized.substring(0, 2)}${normalized.substring(2, 4)}`,
    };
  } else if (normalized.length === 2) {
    // DDMM or MMDD - assume DDMM
    return {
      ddmmyyyy: `${normalized}012000`,
      ddmmyy: normalized,
      ddmm: normalized,
      mmdd: `${normalized[1]}${normalized[0]}`,
    };
  }

  return null;
}

// Extract name prefixes from fullName: first N chars upper/lower + initials
function extractNamePrefixes(fullName?: string): string[] {
  if (!fullName) return [];

  const name = fullName.trim();
  if (name.length === 0) return [];

  const prefixes: string[] = [];

  // First N characters (as-is, upper, lower)
  for (const n of [3, 4, 5]) {
    if (name.length >= n) {
      prefixes.push(name.substring(0, n)); // as-is
      prefixes.push(name.substring(0, n).toUpperCase());
      prefixes.push(name.substring(0, n).toLowerCase());
    }
  }

  // Initials: first letter + last letter
  if (name.length >= 2) {
    prefixes.push(name[0] + name[name.length - 1]);
    prefixes.push(name[0].toUpperCase() + name[name.length - 1].toUpperCase());
    prefixes.push(name[0].toLowerCase() + name[name.length - 1].toLowerCase());
  }

  // Single initial
  if (name.length >= 1) {
    prefixes.push(name[0]);
    prefixes.push(name[0].toUpperCase());
    prefixes.push(name[0].toLowerCase());
  }

  // Remove duplicates while preserving order
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const p of prefixes) {
    if (!seen.has(p)) {
      seen.add(p);
      unique.push(p);
    }
  }
  return unique;
}

// Generate DOB-based candidates
function generateDOBCandidates(
  dobParsed: ReturnType<typeof parseDOB> | null,
  fullName?: string,
  last4?: string,
  subject?: string,
  text?: string
): string[] {
  const candidates: string[] = [];
  const namePrefixes = extractNamePrefixes(fullName);
  const subjectLower = (subject || '').toLowerCase();
  const textLower = (text || '').toLowerCase();
  const mentionsCardAccount = /card|account/.test(subjectLower + textLower);

  if (!dobParsed) return candidates;

  const { ddmmyyyy, ddmmyy, ddmm, mmdd } = dobParsed;

  // Name prefix + DOB combinations
  for (const prefix of namePrefixes) {
    if (ddmmyyyy) candidates.push(`${prefix}${ddmmyyyy}`);
    if (ddmmyy) candidates.push(`${prefix}${ddmmyy}`);
    if (mmdd) candidates.push(`${prefix}${mmdd}`);
  }

  // DOB variants alone
  if (ddmmyyyy) {
    candidates.push(ddmmyyyy);
    candidates.push(ddmmyyyy.slice(0, 6));
    candidates.push(ddmmyyyy.slice(0, 4));
  }
  if (ddmmyy) {
    candidates.push(ddmmyy);
    candidates.push(ddmmyy.slice(0, 4));
  }
  if (ddmm) candidates.push(ddmm);
  if (mmdd) candidates.push(mmdd);

  // last4 + DOB/name combos when subject/text mentions card/account/last 4
  if (last4 && mentionsCardAccount) {
    if (ddmmyyyy) candidates.push(`${last4}${ddmmyyyy}`);
    if (ddmmyy) candidates.push(`${last4}${ddmmyy}`);
    if (mmdd) candidates.push(`${last4}${mmdd}`);
    for (const prefix of namePrefixes) {
      if (ddmmyyyy) candidates.push(`${prefix}${last4}${ddmmyyyy}`);
      if (ddmmyy) candidates.push(`${prefix}${last4}${ddmmyy}`);
    }
  }

  // Deduplicate
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const c of candidates) {
    if (!seen.has(c) && c.length > 0) {
      seen.add(c);
      unique.push(c);
    }
  }
  return unique;
}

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
    addIf(hints.dob);
    addIf(hints.pan);
    addIf(hints.last4);
  }

  // 2. Parse DOB and generate DOB-based candidates (name prefixes + DOB variants)
  const dobParsed = hints?.dob ? parseDOB(hints.dob) : null;
  const dobCandidates = generateDOBCandidates(
    dobParsed,
    hints?.fullName,
    hints?.last4,
    subject,
    text
  );
  for (const c of dobCandidates) {
    if (!candidates.includes(c)) candidates.push(c);
  }

  // 3. Extract last4 from text if not already provided
  const textLast4 = text.match(/\b(\d{4})\b/g)?.[0];
  if (textLast4 && !candidates.includes(textLast4)) candidates.push(textLast4);

  // 4. Bank/account related patterns
  const subjectLower = subject.toLowerCase();
  const textLower = text.toLowerCase();

  if (/savings|account/i.test(textLower) || /savings|account/i.test(subjectLower)) {
    candidates.push('savings123');
    candidates.push('account123');
  }

  // Card related patterns
  if (/credit.?card|card.?statement/i.test(textLower) || /credit.?card|card.?statement/i.test(subjectLower)) {
    candidates.push('credit123');
    candidates.push('card123');
  }

  // 5. Common statement passwords - generic fallbacks (no hardcoded 2024)
  candidates.push('statement');
  candidates.push('pdfpass');
  candidates.push('bankstmt');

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