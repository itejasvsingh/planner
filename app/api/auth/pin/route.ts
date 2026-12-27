import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { adminAuth, db } from '../../../../lib/firebase';
import { getPhoneVariants, normalizePhone } from '../../../../lib/phone';
import { consumeRateLimit } from '../../../../lib/rateLimit';
import { emailKey, isValidEmail, normalizeEmail } from '../../../../lib/emailAuth';

export const runtime = 'nodejs';

const PIN_RE = /^\d{4,8}$/;
const FRESH_AUTH_SECONDS = 10 * 60;
const INVALID_CRED_MSG = 'Incorrect email or PIN.';

function hashPin(pin: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pin, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPinHash(pin: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  if (!salt || !hex) return false;
  const derived = crypto.scryptSync(pin, salt, 64);
  const expected = Buffer.from(hex, 'hex');
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function canonicalPhoneFromClaims(phones: string[]): string | null {
  const clean = phones.map((p) => p.replace(/\D/g, '')).filter(Boolean);
  return (
    clean.find((p) => p.length >= 11 && !/^910\d{9}$/.test(p)) ||
    clean.find((p) => /^910\d{9}$/.test(p)) ||
    clean[0] ||
    null
  );
}

function clientIp(req: Request): string {
  const ff = req.headers.get('x-forwarded-for');
  if (ff) return ff.split(',')[0].trim();
  return req.headers.get('x-real-ip') || 'unknown';
}

/** Wrong tries allowed for one account, however the request is written and wherever it comes from. */
const PER_ACCOUNT = { max: 10, windowMs: 15 * 60 * 1000, maxPerDay: 40 };
const TOO_MANY = 'Too many tries. Sign in with an emailed code, or wait 15 minutes.';

/** POST /api/auth/pin: body { identifier: email, pin } → { customToken, phone } */
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const email = normalizeEmail(String(body.identifier || ''));
  const pin = String(body.pin || '').trim();
  if (!isValidEmail(email) || !PIN_RE.test(pin)) {
    return NextResponse.json({ error: INVALID_CRED_MSG }, { status: 401 });
  }

  // By address, and by account: the email is normalised first, so spelling it differently doesn't start a new count
  const ip = clientIp(req).replace(/[^a-zA-Z0-9_-]/g, '_');
  const key = emailKey(email);
  const allowed = await Promise.all([
    consumeRateLimit(`pin_ip_${ip}`, 20, PER_ACCOUNT.windowMs),
    consumeRateLimit(`pin_acct_${key}`, PER_ACCOUNT.max, PER_ACCOUNT.windowMs),
    consumeRateLimit(`pin_day_${key}`, PER_ACCOUNT.maxPerDay, 24 * 60 * 60 * 1000),
  ]);
  if (allowed.includes(false)) return NextResponse.json({ error: TOO_MANY }, { status: 429 });

  const identity = await db.collection('email_identities').doc(key).get();
  const canonicalPhone = identity.exists ? String(identity.data()?.phone || '') : '';
  if (!canonicalPhone) return NextResponse.json({ error: INVALID_CRED_MSG }, { status: 401 });

  // (An old PIN may still be filed under the number without its 91)
  const pins = db.collection('pin_logins');
  const current = await pins.doc(canonicalPhone).get();
  const pinSnap = current.exists ? current : await pins.doc(canonicalPhone.slice(2)).get();
  const stored = pinSnap.exists ? String(pinSnap.data()?.pinHash || '') : '';
  if (!stored || !verifyPinHash(pin, stored)) {
    return NextResponse.json({ error: INVALID_CRED_MSG }, { status: 401 });
  }

  const claims: Record<string, unknown> = {
    phone: canonicalPhone,
    phones: getPhoneVariants(canonicalPhone),
    loginEmail: email,
  };

  // A right PIN clears the count
  await Promise.all([`pin_acct_${key}`, `pin_day_${key}`].map((k) => db.collection('rate_limits').doc(k).delete().catch(() => {})));
  const token = await adminAuth().createCustomToken(`em_${key}`, claims);
  return NextResponse.json({ customToken: token, phone: canonicalPhone });
}

/** PUT /api/auth/pin — body { pin }, Authorization: Bearer <ID token> → { ok: true } */
export async function PUT(req: Request) {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const auth = req.headers.get('authorization');
  const ip = clientIp(req);

  if (!auth?.startsWith('Bearer ')) {
    return NextResponse.json({ error: 'Sign in first.', code: 'REAUTH_REQUIRED' }, { status: 403 });
  }
  const idToken = auth.slice(7);

  let decoded: { uid: string; phones?: unknown; auth_time?: unknown; firebase?: { sign_in_provider?: string } };
  try {
    decoded = await adminAuth().verifyIdToken(idToken, true);
  } catch {
    return NextResponse.json({ error: 'Verify your email first.', code: 'REAUTH_REQUIRED' }, { status: 403 });
  }

  if (decoded.firebase?.sign_in_provider === 'anonymous') {
    return NextResponse.json({ error: 'Verify your email first.', code: 'REAUTH_REQUIRED' }, { status: 403 });
  }

  const authTimeSec = Number(decoded.auth_time || 0);
  if (!authTimeSec || Math.floor(Date.now() / 1000) - authTimeSec > FRESH_AUTH_SECONDS) {
    return NextResponse.json({ error: 'For safety, verify with a fresh code first.', code: 'REAUTH_REQUIRED' }, { status: 403 });
  }

  if (!(await consumeRateLimit(`pin_set_ip_${ip.replace(/[^a-zA-Z0-9_-]/g, '_')}`, 10, 15 * 60 * 1000))) {
    return NextResponse.json({ error: INVALID_CRED_MSG }, { status: 401 });
  }

  const pin = String(body.pin || '').trim();
  if (!PIN_RE.test(pin)) {
    return NextResponse.json({ error: 'PIN must be 4 to 8 digits.', code: 'BAD_PIN' }, { status: 400 });
  }

  const phones = Array.isArray(decoded.phones) ? (decoded.phones as string[]) : [];
  const canonicalPhone = normalizePhone(canonicalPhoneFromClaims(phones) || '');
  if (!canonicalPhone) {
    return NextResponse.json({ error: 'No phone on this account. Verify with a code first.', code: 'NO_PHONE' }, { status: 400 });
  }

  // Clean up any stale 10-digit pin_logins doc that may exist under the non-canonical spelling.
  const tenDigit = canonicalPhone.slice(2);
  if (tenDigit !== canonicalPhone) {
    await db.collection('pin_logins').doc(tenDigit).delete().catch(() => {});
  }

  const pinHash = hashPin(pin);
  await db.collection('pin_logins').doc(canonicalPhone).set(
    { pinHash, updatedAt: Date.now(), pin: FieldValue.delete() },
    { merge: true },
  );
  return NextResponse.json({ ok: true });
}
