import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Platform } from 'react-native';
import { onAuthStateChanged, signInWithCustomToken, signOut, type User } from 'firebase/auth';

import { auth } from '@/lib/firebase';
import { isValidPhone, normalizePhone } from '@/lib/phone';
import { getItem, PHONE_KEY, removeItem, setItem } from '@/lib/storage';

const API_BASE = Platform.OS === 'web' ? '' : process.env.EXPO_PUBLIC_API_URL || '';
// The number from the last verified sign-in on this device (set only from the token's phone claim).
const VERIFIED_PHONE_KEY = 'align_verified_phone';

type Result = { ok: true } | { ok: false; message: string };

type PhoneContextValue = {
  ready: boolean;
  /** The signed-in user's verified WhatsApp number (what their data is stored under), or null. */
  phone: string | null;
  firebaseUser: User | null;
  /** Signed in with Google but no verified number yet. */
  needsPhoneSetup: boolean;
  /** The number used last on this device, to prefill the sign-in form. */
  lastPhone: string | null;
  /** Sign in with a locally verified phone (PIN login) without a server call. */
  loginWithLocalPhone: (phone: string) => void;
  /** Sends a 6-digit code on WhatsApp. `template` false means it only arrives after messaging Align once. */
  sendCode: (raw: string) => Promise<({ ok: true; template: boolean }) | { ok: false; message: string; whatsappUnavailable?: boolean }>;
  /** Checks the code: signs in with the number, or links it to the signed-in Google account. */
  verifyCode: (raw: string, code: string) => Promise<Result>;
  /** Fallback sign-in with the account's PIN when WhatsApp is unavailable. */
  verifyPinLogin: (raw: string, pin: string) => Promise<Result>;
  /** Backup sign-in: a 6-digit code emailed to the address (no WhatsApp number needed). */
  sendEmailCode: (email: string) => Promise<{ ok: true } | { ok: false; message: string }>;
  verifyEmailCode: (email: string, code: string) => Promise<Result>;
  /** Adds an email to the signed-in account (after sendEmailCode), so it signs in to this same account. */
  linkEmail: (email: string, code: string) => Promise<Result>;
  logout: () => Promise<void>;
};

const PhoneContext = createContext<PhoneContextValue | null>(null);

async function post(path: string, body: unknown, idToken?: string): Promise<any> {
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}) },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({ status: 'error', message: `Something went wrong (${res.status}).` }))) as Record<string, any>;
    return { ...data, _http: res.status };
  } catch {
    return { status: 'error', message: 'Signing in needs an internet connection.' };
  }
}

/**
 * Who is signed in. Access to data comes only from Firebase sign-in: a WhatsApp number counts once the server
 * has checked a code sent to it, and reaches the app as the `phone` claim on the user's token. The number
 * saved on the device is only used to prefill the form and to keep working offline.
 */
export function PhoneProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [phone, setPhone] = useState<string | null>(null);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [needsPhoneSetup, setNeedsPhoneSetup] = useState(false);
  const [lastPhone, setLastPhone] = useState<string | null>(null);

  const applyUser = useCallback(async (user: User | null) => {
    setFirebaseUser(user);
    if (!user) {
      setPhone(null);
      setNeedsPhoneSetup(false);
      return;
    }
    let verified: string | null = null;
    try {
      // Read the `phones` claim and pick a real number over a 910… email stand-in.
      const res = await Promise.race([
        user.getIdTokenResult(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('token timeout')), 6000)),
      ]);
      const phones = Array.isArray(res.claims.phones) ? (res.claims.phones as string[]) : [];
      const clean = phones.map((p) => String(p).replace(/\D/g, '')).filter(Boolean);
      verified =
        clean.find((p) => p.length >= 11 && !/^910\d{9}$/.test(p)) ||
        clean.find((p) => /^910\d{9}$/.test(p)) ||
        clean[0] ||
        null;
      // loginEmail is read here (claims.loginEmail) so the account's linked email is known
      // after a custom-token sign-in; individual screens read it from their own token result.
    } catch {
      // Offline with an expired token: the number saved at sign-in still identifies this user's data.
      verified = await getItem(VERIFIED_PHONE_KEY);
    }
    if (verified) {
      await setItem(PHONE_KEY, verified);
      await setItem(VERIFIED_PHONE_KEY, verified);
      setLastPhone(verified);
    } else {
      await removeItem(VERIFIED_PHONE_KEY);
    }
    setPhone(verified);
    setNeedsPhoneSetup(!verified);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let authKnown = false;
    void getItem(PHONE_KEY).then((p) => !cancelled && p && setLastPhone(p));
    // Signed in on this device before: open straight away and confirm in the background. Confirming needs
    // Firebase to restore the session and often refresh the token over the network, which held the splash
    // screen. Data access is still decided by the server's rules; if the session is gone, applyUser(null)
    // below sends the user to the login screen.
    void getItem(VERIFIED_PHONE_KEY).then((p) => {
      if (cancelled || authKnown || !p) return;
      setPhone(p);
      setReady(true);
    });
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      authKnown = true;
      void applyUser(user).finally(() => !cancelled && setReady(true));
    });
    // If Firebase never answers, open anyway after 10 s (signed out: the login screen) rather than wait on the start page forever
    const giveUp = setTimeout(() => !cancelled && setReady(true), 10000);
    return () => {
      cancelled = true;
      clearTimeout(giveUp);
      unsubscribe();
    };
  }, [applyUser]);

  const sendCode = useCallback(async (raw: string) => {
    const cleaned = normalizePhone(raw);
    if (!isValidPhone(cleaned) || cleaned === 'guest') return { ok: false as const, message: 'Enter your WhatsApp number, e.g. 9876543210.' };
    const res = await post('/api/auth/code', { phone: cleaned });
    if (res.status === 'sent') return { ok: true as const, template: !!res.template };
    return { ok: false as const, message: String(res.message || 'Could not send the code.'), whatsappUnavailable: res._http === 502 };
  }, []);

  const finishPhoneAuth = useCallback(
    async (path: string, body: Record<string, unknown>, fallbackError: string): Promise<Result> => {
      const current = auth.currentUser;
      const res = await post(path, body, current ? await current.getIdToken() : undefined);
      try {
        if (res.status === 'ok' && res.token) {
          await signInWithCustomToken(auth, String(res.token));
          return { ok: true };
        }
        if (res.status === 'linked' && current) {
          await current.getIdToken(true); // pick up the new phone claim
          await applyUser(current);
          return { ok: true };
        }
      } catch {
        return { ok: false, message: 'Could not finish signing in. Try again.' };
      }
      return { ok: false, message: String(res.message || fallbackError) };
    },
    [applyUser],
  );

  const verifyCode = useCallback(
    (raw: string, code: string) => finishPhoneAuth('/api/auth/verify', { phone: normalizePhone(raw), code }, 'That code did not work.'),
    [finishPhoneAuth],
  );

  const verifyPinLogin = useCallback(
    (raw: string, pin: string) => finishPhoneAuth('/api/auth/pin', { phone: normalizePhone(raw), pin }, "That PIN didn't work."),
    [finishPhoneAuth],
  );

  const sendEmailCode = useCallback(async (email: string) => {
    const res = await post('/api/auth/email/code', { email: email.trim() });
    if (res.status === 'sent') return { ok: true as const };
    return { ok: false as const, message: String(res.message || 'Could not send the email.') };
  }, []);

  const verifyEmailCode = useCallback(async (email: string, code: string): Promise<Result> => {
    const res = await post('/api/auth/email/verify', { email: email.trim(), code });
    try {
      if (res.status === 'ok' && res.token) {
        await signInWithCustomToken(auth, String(res.token));
        return { ok: true };
      }
    } catch {
      return { ok: false, message: 'Could not finish signing in. Try again.' };
    }
    return { ok: false, message: String(res.message || 'That code did not work.') };
  }, []);

  const linkEmail = useCallback(async (email: string, code: string): Promise<Result> => {
    const current = auth.currentUser;
    if (!current) return { ok: false, message: 'Sign in first.' };
    const res = await post('/api/auth/email/link', { email: email.trim(), code }, await current.getIdToken());
    if (res.status === 'linked') {
      try {
        await current.getIdToken(true); // pick up the new email claim
        await applyUser(current);
      } catch { /* the email is linked; the screen refreshes next time */ }
      return { ok: true };
    }
    return { ok: false, message: String(res.message || 'That code did not work.') };
  }, [applyUser]);

  const logout = useCallback(async () => {
    try {
      await signOut(auth);
    } catch (e) {
      console.warn('Sign-out notice:', e);
    }
    await removeItem(PHONE_KEY);
    await removeItem(VERIFIED_PHONE_KEY);
    setPhone(null);
    setFirebaseUser(null);
    setNeedsPhoneSetup(false);
  }, []);

  /** Sign in with a locally verified phone (PIN login) without a server call. */
  const loginWithLocalPhone = useCallback((phoneNumber: string) => {
    setPhone(phoneNumber);
    setNeedsPhoneSetup(false);
    try { setItem(PHONE_KEY, phoneNumber); } catch {}
    try { setItem(VERIFIED_PHONE_KEY, phoneNumber); } catch {}
    setLastPhone(phoneNumber);
  }, []);

  const value = useMemo(
    () => ({ ready, phone, firebaseUser, needsPhoneSetup, lastPhone, sendCode, verifyCode, verifyPinLogin, sendEmailCode, verifyEmailCode, linkEmail, logout, loginWithLocalPhone }),
    [ready, phone, firebaseUser, needsPhoneSetup, lastPhone, sendCode, verifyCode, verifyPinLogin, sendEmailCode, verifyEmailCode, linkEmail, logout, loginWithLocalPhone],
  );

  return <PhoneContext.Provider value={value}>{children}</PhoneContext.Provider>;
}

export function usePhone() {
  const ctx = useContext(PhoneContext);
  if (!ctx) {
    throw new Error('usePhone must be used within PhoneProvider');
  }
  return ctx;
}
