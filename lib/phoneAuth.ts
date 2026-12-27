import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { adminAuth, db, FieldValue } from './firebase';
import { consumeRateLimit } from './rateLimit';
import { getPhoneVariants, isValidPhone, normalizePhone } from './phone';
import { sendLoginCode, sendWhatsAppText } from './whatsappSend';
import { isStandIn, mergeAccounts } from './accountLink';

/**
 * Adding a WhatsApp number to an account. People sign in with their email (lib/emailAuth.ts); a number is only linked to
 * an account that is already signed in, so the WhatsApp bot knows whose messages it gets. A 6-digit code sent on WhatsApp
 * proves the number is theirs, and an email-only account's data moves to it (lib/accountLink.ts). That is also how
 * someone who used to sign in with WhatsApp gets back to their data: sign in with an email, then add the number.
 *
 * Codes live in `auth_codes/<phone>` (server-only): a hash, an expiry and an attempt count.
 */

const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_AFTER_MS = 30 * 1000;
const MAX_ATTEMPTS = 5;
const HOUR = 60 * 60 * 1000;

const hash = (phone: string, code: string) => createHash('sha256').update(`${phone}:${code}`).digest();

export type StartResult = { status: 'sent'; template: boolean } | { status: 'error'; message: string; http: number };

/** Sends a code to a number someone signed in wants to add. */
export async function startPhoneLink(rawPhone: string, ip: string): Promise<StartResult> {
  const phone = normalizePhone(rawPhone);
  if (!isValidPhone(phone)) return { status: 'error', message: 'Enter your 10-digit WhatsApp number, e.g. 9876543210 (add your country code first if it isn’t an Indian number).', http: 400 };

  const [byPhone, byIp] = await Promise.all([
    consumeRateLimit(`authcode_phone_${phone}`, 6, HOUR),
    consumeRateLimit(`authcode_ip_${ip}`, 30, HOUR),
  ]);
  if (!byPhone || !byIp) return { status: 'error', message: 'Too many codes requested. Try again in an hour.', http: 429 };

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

/** "Code", "link", "login", "OTP"… sent to the Align bot by someone adding their number in the app. */
export function isLoginRequest(text: string) {
  return /^\s*(?:log ?in|sign ?in|login code|code|link|otp)\s*[.!]?\s*$/i.test(String(text || ''));
}

/**
 * Replies to someone who messaged the bot asking for their code. Their message proves they hold the number, and a
 * reply to it is always delivered (no template, no 24-hour limit, and free), so this works on Meta's test
 * account too.
 */
export async function replyWithLoginCode(sender: string): Promise<void> {
  const phone = normalizePhone(sender);
  if (!isValidPhone(phone)) return;
  if (!(await consumeRateLimit(`authcode_phone_${phone}`, 6, HOUR))) {
    await sendWhatsAppText(phone, 'Too many codes were asked for. Try again in an hour.');
    return;
  }
  await sendLoginCode(phone, await issueCode(phone));
}

export type VerifyResult = { status: 'linked'; phone: string; /** A fresh sign-in for the same account, with the number in it */ token: string } | { status: 'error'; message: string; http: number };

/** Checks the code and adds the number to the signed-in account behind `idToken`. It never signs anyone in. */
export async function verifyPhoneLink(rawPhone: string, rawCode: string, idToken: string | undefined): Promise<VerifyResult> {
  if (!idToken) return { status: 'error', message: 'Sign in with your email first, then add your number in Settings.', http: 401 };
  const phone = normalizePhone(rawPhone);
  const code = String(rawCode || '').replace(/\D/g, '');
  if (!isValidPhone(phone) || code.length !== 6) return { status: 'error', message: 'Enter the 6-digit code from WhatsApp.', http: 400 };
  let decoded: { uid: string; phone?: unknown; loginEmail?: unknown };
  try {
    decoded = await adminAuth().verifyIdToken(idToken);
  } catch {
    return { status: 'error', message: 'Your sign-in expired. Sign in again.', http: 401 };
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

  const uid = decoded.uid;
  const user = await adminAuth().getUser(uid);
  // Signed in by a code, the account's number and email are in the verified token (not on the stored user)
  const before = String(decoded.phone || user.customClaims?.phone || '');
  // An email account (stand-in number) gaining its real WhatsApp number: its data moves over, so it's one account
  if (isStandIn(before) && before !== phone && !isStandIn(phone)) await mergeAccounts(before, phone);
  const keepEmail = typeof decoded.loginEmail === 'string' ? { loginEmail: decoded.loginEmail } : {};
  await adminAuth().setCustomUserClaims(uid, { ...(user.customClaims || {}), ...keepEmail, phone, phones: getPhoneVariants(phone) });
  await db.collection('users').doc(uid).set({ phone, phoneVerifiedAt: FieldValue.serverTimestamp() }, { merge: true });
  // The token they came with was made with the old number in it, and refreshing it can keep that; a new one for the same
  // account can't
  const token = await adminAuth().createCustomToken(uid, { ...keepEmail, phone, phones: getPhoneVariants(phone) });
  return { status: 'linked', phone, token };
}
