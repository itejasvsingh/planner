import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { adminAuth, db, FieldValue } from './firebase';
import { consumeRateLimit } from './rateLimit';
import { getPhoneVariants, isValidPhone, normalizePhone } from './phone';
import { sendLoginCode, sendWhatsAppText } from './whatsappSend';
import { isStandIn, mergeAccounts } from './accountLink';

/**
 * WhatsApp-number sign-in. The server sends a 6-digit code on WhatsApp; a correct code returns a Firebase
 * custom token whose claims list the number's spellings (`phones`), which the Firestore rules check against
 * each document's ownerId. A Google-signed-in user verifies the same way to link their number.
 *
 * Codes live in `auth_codes/<phone>` (server-only): a hash, an expiry and an attempt count.
 */

const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_AFTER_MS = 30 * 1000;
const MAX_ATTEMPTS = 5;
const HOUR = 60 * 60 * 1000;

const hash = (phone: string, code: string) => createHash('sha256').update(`${phone}:${code}`).digest();

/**
 * Tester sign-ins, for people trying the app without a WhatsApp code. `TEST_LOGINS` in Vercel lists fake numbers with a
 * 6-digit code you choose for each: "0000000001:482913,0000000002:731946" (10 digits, no 91 needed; "910000000001" works too). A tester enters that number and code; no
 * WhatsApp message is sent. Only fake numbers count: 91 followed by ten digits starting with 0, which no real mobile number
 * can start with, so this can never open a real person's account. Unset (the default) it does nothing.
 */
const TEST_NUMBER = /^910\d{9}$/;
export function testLogins(env = process.env.TEST_LOGINS): Map<string, string> {
  const out = new Map<string, string>();
  for (const pair of String(env || '').split(',')) {
    const [rawPhone, rawCode] = pair.split(':').map((x) => (x || '').trim());
    const phone = normalizePhone(rawPhone);
    if (TEST_NUMBER.test(phone) && /^\d{6}$/.test(rawCode || '')) out.set(phone, rawCode);
  }
  return out;
}

export type StartResult = { status: 'sent'; template: boolean } | { status: 'error'; message: string; http: number };

export async function startPhoneLogin(rawPhone: string, ip: string): Promise<StartResult> {
  const phone = normalizePhone(rawPhone);
  if (!isValidPhone(phone)) return { status: 'error', message: 'Enter your 10-digit WhatsApp number, e.g. 9876543210 (add your country code first if it isn’t an Indian number).', http: 400 };

  const [byPhone, byIp] = await Promise.all([
    consumeRateLimit(`authcode_phone_${phone}`, 6, HOUR),
    consumeRateLimit(`authcode_ip_${ip}`, 30, HOUR),
  ]);
  if (!byPhone || !byIp) return { status: 'error', message: 'Too many codes requested. Try again in an hour.', http: 429 };

  // A tester number: nothing to send; the code was agreed in advance
  if (testLogins().has(phone)) return { status: 'sent', template: false };

  const prev = await db.collection('auth_codes').doc(phone).get();
  if (prev.exists && Date.now() - Number(prev.data()?.sentAt || 0) < RESEND_AFTER_MS) {
    return { status: 'error', message: 'A code was just sent. Wait 30 seconds before asking for another.', http: 429 };
  }

  const code = await issueCode(phone);
  const sent = await sendLoginCode(phone, code);
  if (!sent.ok) return { status: 'error', message: "Couldn't send a WhatsApp message right now. Try again shortly.", http: 502 };
  return { status: 'sent', template: sent.template };
}

/** A fresh code for `phone`; any earlier code stops working. */
async function issueCode(phone: string) {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await db.collection('auth_codes').doc(phone).set({ hash: hash(phone, code).toString('hex'), expiresAt: Date.now() + CODE_TTL_MS, sentAt: Date.now(), attempts: 0 });
  return code;
}

/** "Login", "log in", "code", "OTP"… sent to the Align bot. */
export function isLoginRequest(text: string) {
  return /^\s*(?:log ?in|sign ?in|login code|code|otp)\s*[.!]?\s*$/i.test(String(text || ''));
}

/**
 * Replies to someone who messaged the bot asking to log in. Their message proves they hold the number, and a
 * reply to it is always delivered (no template, no 24-hour limit, and free), so this works on Meta's test
 * account too.
 */
export async function replyWithLoginCode(sender: string): Promise<void> {
  const phone = normalizePhone(sender);
  if (!isValidPhone(phone)) return;
  if (!(await consumeRateLimit(`authcode_phone_${phone}`, 6, HOUR))) {
    await sendWhatsAppText(phone, 'Too many login codes were asked for. Try again in an hour.');
    return;
  }
  await sendLoginCode(phone, await issueCode(phone));
}

export type VerifyResult =
  | { status: 'ok'; token: string; phone: string }
  | { status: 'linked'; phone: string }
  | { status: 'error'; message: string; http: number };

/**
 * Checks the code. Without `idToken` it returns a custom token for signing in with the number; with the
 * ID token of a signed-in (Google) user it adds the number to that account instead.
 */
export async function verifyPhoneLogin(rawPhone: string, rawCode: string, idToken?: string): Promise<VerifyResult> {
  const phone = normalizePhone(rawPhone);
  const code = String(rawCode || '').replace(/\D/g, '');
  if (!isValidPhone(phone) || code.length !== 6) return { status: 'error', message: 'Enter the 6-digit code from WhatsApp.', http: 400 };

  // A tester number: the agreed code, with its own limit on wrong tries (no WhatsApp code exists for it)
  const testCode = testLogins().get(phone);
  if (testCode) {
    if (!(await consumeRateLimit(`testlogin_${phone}`, 12, HOUR))) return { status: 'error', message: 'Too many tries. Wait an hour.', http: 429 };
    if (!timingSafeEqual(hash(phone, code), hash(phone, testCode))) return { status: 'error', message: "That code isn't right.", http: 400 };
    return finishLogin(phone, idToken);
  }

  const ref = db.collection('auth_codes').doc(phone);
  const outcome = await db.runTransaction(async (t) => {
    const snap = await t.get(ref);
    const data = snap.data();
    if (!snap.exists || !data || Date.now() > Number(data.expiresAt)) return 'expired' as const;
    if (Number(data.attempts) >= MAX_ATTEMPTS) return 'locked' as const;
    const ok = timingSafeEqual(Buffer.from(String(data.hash), 'hex'), hash(phone, code));
    if (ok) t.delete(ref);
    else t.update(ref, { attempts: FieldValue.increment(1) });
    return ok ? ('ok' as const) : ('wrong' as const);
  });
  if (outcome === 'expired') return { status: 'error', message: 'That code has expired. Ask for a new one.', http: 400 };
  if (outcome === 'locked') return { status: 'error', message: 'Too many wrong tries. Ask for a new code.', http: 429 };
  if (outcome === 'wrong') return { status: 'error', message: "That code isn't right. Check WhatsApp and try again.", http: 400 };

  return finishLogin(phone, idToken);
}

/** After a correct code: a sign-in token for the number, or (with a signed-in user's ID token) the number linked to that account. */
async function finishLogin(phone: string, idToken?: string): Promise<VerifyResult> {
  const claims = { phone, phones: getPhoneVariants(phone) };
  if (idToken) {
    let decoded: { uid: string; phone?: unknown; loginEmail?: unknown };
    try {
      decoded = await adminAuth().verifyIdToken(idToken);
    } catch {
      return { status: 'error', message: 'Your sign-in expired. Sign in again.', http: 401 };
    }
    const uid = decoded.uid;
    const user = await adminAuth().getUser(uid);
    // Signed in by a code, the account's number and email are in the verified token (not on the stored user)
    const before = String(decoded.phone || user.customClaims?.phone || '');
    // An email account (stand-in number) gaining its real WhatsApp number: its data moves over, so it's one account
    if (isStandIn(before) && before !== phone && !isStandIn(phone)) await mergeAccounts(before, phone);
    const keepEmail = typeof decoded.loginEmail === 'string' ? { loginEmail: decoded.loginEmail } : {};
    await adminAuth().setCustomUserClaims(uid, { ...(user.customClaims || {}), ...keepEmail, ...claims });
    await db.collection('users').doc(uid).set({ phone, phoneVerifiedAt: FieldValue.serverTimestamp() }, { merge: true });
    return { status: 'linked', phone };
  }
  const token = await adminAuth().createCustomToken(`wa_${phone}`, claims);
  return { status: 'ok', token, phone };
}

/**
 * Fallback PIN logins configured in `LOGIN_PINS` env var ("8130595547:2244,..."), checked alongside
 * per-account hashes in `auth_pins/<phone>`.
 */
export function loginPins(env = process.env.LOGIN_PINS): Map<string, string> {
  const out = new Map<string, string>();
  for (const pair of String(env || '').split(',')) {
    const [rawPhone, rawPin] = pair.split(':').map((x) => (x || '').trim());
    const phone = normalizePhone(rawPhone);
    if (isValidPhone(phone) && /^\d{4,8}$/.test(rawPin || '')) out.set(phone, rawPin);
  }
  return out;
}

const PIN_WINDOW_MS = 15 * 60 * 1000;

/** Signs in (or links) an account using its fallback login PIN when WhatsApp is unavailable. */
export async function verifyPinLogin(rawPhone: string, rawPin: string, idToken?: string): Promise<VerifyResult> {
  const phone = normalizePhone(rawPhone);
  const pin = String(rawPin || '').replace(/\D/g, '');
  if (!isValidPhone(phone) || pin.length < 4 || pin.length > 8) {
    return { status: 'error', message: 'Enter your 4-digit PIN.', http: 400 };
  }
  if (!(await consumeRateLimit(`pinlogin_${phone}`, 5, PIN_WINDOW_MS))) {
    return { status: 'error', message: 'Too many wrong PIN tries. Wait 15 minutes.', http: 429 };
  }

  const snap = await db.collection('auth_pins').doc(phone).get();
  const storedHash = snap.exists ? String(snap.data()?.hash || '') : '';
  let matched = false;
  if (storedHash) {
    matched = timingSafeEqual(Buffer.from(storedHash, 'hex'), hash(phone, pin));
  } else {
    const envPin = loginPins().get(phone);
    if (envPin) matched = timingSafeEqual(hash(phone, pin), hash(phone, envPin));
  }

  if (!matched) {
    return { status: 'error', message: !storedHash && !loginPins().has(phone) ? 'No PIN is set for this number.' : "That PIN isn't right.", http: 400 };
  }
  return finishLogin(phone, idToken);
}

/** Saves or updates the fallback login PIN for the currently signed-in account. */
export async function setAccountPin(
  idToken: string,
  rawPin: string,
): Promise<{ status: 'ok'; phone: string } | { status: 'error'; message: string; http: number }> {
  let decoded: { uid: string; phone?: unknown };
  try {
    decoded = await adminAuth().verifyIdToken(idToken);
  } catch {
    return { status: 'error', message: 'Your sign-in expired. Sign in again.', http: 401 };
  }
  const phone = normalizePhone(String(decoded.phone || ''));
  const pin = String(rawPin || '').replace(/\D/g, '');
  if (!isValidPhone(phone)) return { status: 'error', message: 'Link a WhatsApp number first.', http: 400 };
  if (pin.length < 4 || pin.length > 8) return { status: 'error', message: 'PIN must be 4 to 8 digits.', http: 400 };
  await db.collection('auth_pins').doc(phone).set({
    hash: hash(phone, pin).toString('hex'),
    updatedAt: FieldValue.serverTimestamp(),
  });
  return { status: 'ok', phone };
}
