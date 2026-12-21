import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { adminAuth, db } from '../../../../lib/firebase';
import { getPhoneVariants, normalizePhone } from '../../../../lib/phone';
import { consumeRateLimit } from '../../../../lib/rateLimit';
import { emailKey } from '../../../../lib/emailAuth';

export const runtime = 'nodejs';

const PIN_RE = /^\d{4,8}$/;
const FRESH_AUTH_SECONDS = 10 * 60;
const INVALID_CRED_MSG = 'Incorrect phone, email, or PIN.';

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

/** POST /api/auth/pin — body { identifier, pin } → { customToken, phone } */
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  const ip = clientIp(req);
  const identifier = String(body.identifier || '').trim();
  const pin = String(body.pin || '').trim();

  if (!identifier || !PIN_RE.test(pin)) {
    return NextResponse.json({ error: INVALID_CRED_MSG }, { status: 401 });
  }

  // Rate-limit by IP and by identifier (sha256, case-insensitive).
  const idHash = crypto.createHash('sha256').update(identifier.toLowerCase()).digest('hex');
  const [byIp, byId] = await Promise.all([
    consumeRateLimit(`pin_ip_${ip.replace(/[^a-zA-Z0-9_-]/g, '_')}`, 10, 15 * 60 * 1000),
    consumeRateLimit(`pin_id_${idHash}`, 10, 15 * 60 * 1000),
  ]);
  if (!byIp || !byId) {
    return NextResponse.json({ error: INVALID_CRED_MSG }, { status: 401 });
  }

  let canonicalPhone: string | null = null;
  let linkedEmail: string | null = null;

  if (identifier.includes('@')) {
    const email = identifier.toLowerCase();
    const idRef = db.collection('email_identities').doc(emailKey(email));
    const snap = await idRef.get();
    if (!snap.exists) {
      return NextResponse.json({ error: INVALID_CRED_MSG }, { status: 401 });
    }
    canonicalPhone = String(snap.data()?.phone || '');
    linkedEmail = email;
  } else {
    canonicalPhone = normalizePhone(identifier);
    // If the canonical 12-digit pin_logins doc doesn't exist, check for a legacy 10-digit doc
    // and migrate it to the canonical form.
    const pinSnapCheck = await db.collection('pin_logins').doc(canonicalPhone).get();
    if (!pinSnapCheck.exists) {
      const tenDigit = canonicalPhone.slice(2); // strip the leading '91'
      const legacySnap = await db.collection('pin_logins').doc(tenDigit).get();
      if (legacySnap.exists && String(legacySnap.data()?.pinHash || '')) {
        await db.collection('pin_logins').doc(canonicalPhone).set(
          { pinHash: String(legacySnap.data()?.pinHash), updatedAt: Date.now() },
          { merge: true },
        );
        await legacySnap.ref.delete();
      }
    }
    const epSnap = await db.collection('email_phones').doc(canonicalPhone).get();
    if (epSnap.exists) {
      const ids = await db.collection('email_identities').where('phone', '==', canonicalPhone).limit(1).get();
      if (!ids.empty) {
        linkedEmail = String(ids.docs[0].data()?.email || '').toLowerCase();
      }
    }
  }

  if (!canonicalPhone) {
    return NextResponse.json({ error: INVALID_CRED_MSG }, { status: 401 });
  }

  const pinSnap = await db.collection('pin_logins').doc(canonicalPhone).get();
  const stored = pinSnap.exists ? String(pinSnap.data()?.pinHash || '') : '';
  if (!stored || !verifyPinHash(pin, stored)) {
    console.error('DEBUG pin auth fail:', { canonicalPhone, pin, stored: stored?.slice(0, 20), identifier });
    return NextResponse.json({ error: INVALID_CRED_MSG }, { status: 401 });
  }

  const claims: Record<string, unknown> = {
    phone: canonicalPhone,
    phones: getPhoneVariants(canonicalPhone),
  };
  if (linkedEmail) claims.loginEmail = linkedEmail;

  const token = await adminAuth().createCustomToken(`wa_${canonicalPhone}`, claims);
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
    return NextResponse.json({ error: 'Verify your phone or email first.', code: 'REAUTH_REQUIRED' }, { status: 403 });
  }

  if (decoded.firebase?.sign_in_provider === 'anonymous') {
    return NextResponse.json({ error: 'Verify your phone or email first.', code: 'REAUTH_REQUIRED' }, { status: 403 });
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
