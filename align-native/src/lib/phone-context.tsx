import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Platform } from 'react-native';
import { onAuthStateChanged, signInWithCustomToken, signOut, type User } from 'firebase/auth';

import { auth } from '@/lib/firebase';
import { isValidPhone, normalizePhone } from '@/lib/phone';
import { clearDevice } from '@/lib/sign-out';
import { getItem, PHONE_KEY, removeItem, setItem } from '@/lib/storage';

const API_BASE = Platform.OS === 'web' ? '' : process.env.EXPO_PUBLIC_API_URL || '';
// The number from the last verified sign-in on this device (set only from the token's phone claim).
const VERIFIED_PHONE_KEY = 'align_verified_phone';
const LAST_EMAIL_KEY = 'align_last_email';

type Result = { ok: true } | { ok: false; message: string };

type PhoneContextValue = {
  ready: boolean;
  /** The signed-in user's verified WhatsApp number (what their data is stored under), or null. */
  phone: string | null;
  firebaseUser: User | null;
  /** The email used last on this device, to prefill the sign-in form. */
  lastEmail: string | null;
  /** Signed in: sends a 6-digit code to the WhatsApp number being added. `template` false means it only arrives after messaging Align once. */
  sendCode: (raw: string) => Promise<({ ok: true; template: boolean }) | { ok: false; message: string }>;
  /** Checks the code and adds the number to this account (it never signs anyone in). */
  verifyCode: (raw: string, code: string) => Promise<Result>;
  /** Sign in: a 6-digit code emailed to the address. */
  sendEmailCode: (email: string) => Promise<{ ok: true } | { ok: false; message: string }>;
  verifyEmailCode: (email: string, code: string) => Promise<Result>;
  /** Sign in with the account's email and PIN. */
  signInWithPin: (email: string, pin: string) => Promise<Result>;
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
 * Who is signed in. People sign in with their email (a code, or a PIN); the server's token carries the number their data
 * is filed under as the `phone` claim: a stand-in for an email-only account, the real one once a WhatsApp number is added.
 * The number saved on the device only keeps the app working offline.
 */
export function PhoneProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [phone, setPhone] = useState<string | null>(null);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [lastEmail, setLastEmail] = useState<string | null>(null);

  const applyUser = useCallback(async (user: User | null) => {
    setFirebaseUser(user);
    if (!user) {
      setPhone(null);
      return;
    }
    let verified: string | null = null;
    let offline = false;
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
      offline = true;
      verified = await getItem(VERIFIED_PHONE_KEY);
    }
    if (verified) {
      await setItem(PHONE_KEY, verified);
      await setItem(VERIFIED_PHONE_KEY, verified);
    } else {
      await removeItem(VERIFIED_PHONE_KEY);
    }
    setPhone(verified);
    // Signed in to Firebase without an account of ours (the old Google sign-in): nothing to show, so start over
    if (!verified && !offline) await signOut(auth).catch(() => {});
  }, []);

  useEffect(() => {
    let cancelled = false;
    let authKnown = false;
    void getItem(LAST_EMAIL_KEY).then((e) => !cancelled && e && setLastEmail(e));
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
    if (!isValidPhone(cleaned)) return { ok: false as const, message: 'Enter your WhatsApp number, e.g. 9876543210.' };
    const res = await post('/api/auth/code', { phone: cleaned }, await auth.currentUser?.getIdToken());
    if (res.status === 'sent') return { ok: true as const, template: !!res.template };
    return { ok: false as const, message: String(res.message || 'Could not send the code.') };
  }, []);

  const verifyCode = useCallback(async (raw: string, code: string): Promise<Result> => {
    const current = auth.currentUser;
    if (!current) return { ok: false, message: 'Sign in first.' };
    const res = await post('/api/auth/verify', { phone: normalizePhone(raw), code }, await current.getIdToken());
    if (res.status !== 'linked') return { ok: false, message: String(res.message || 'That code did not work.') };
    try {
      const fresh = await signInWithCustomToken(auth, String(res.token));
      await applyUser(fresh.user);
      return { ok: true };
    } catch {
      return { ok: false, message: 'Your number is linked. Close Align and open it again to see everything.' };
    }
  }, [applyUser]);

  const rememberEmail = useCallback((email: string) => {
    setLastEmail(email);
    void setItem(LAST_EMAIL_KEY, email);
  }, []);

  const signInWithPin = useCallback(async (email: string, pin: string): Promise<Result> => {
    const res = await post('/api/auth/pin', { identifier: email.trim(), pin });
    try {
      if (res.customToken) {
        await signInWithCustomToken(auth, String(res.customToken));
        rememberEmail(email.trim());
        return { ok: true };
      }
    } catch {
      return { ok: false, message: 'Could not finish signing in. Try again.' };
    }
    return { ok: false, message: String(res.error || res.message || 'Incorrect email or PIN.') };
  }, [rememberEmail]);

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
        rememberEmail(email.trim());
        return { ok: true };
      }
    } catch {
      return { ok: false, message: 'Could not finish signing in. Try again.' };
    }
    return { ok: false, message: String(res.message || 'That code did not work.') };
  }, [rememberEmail]);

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
    // While still signed in: send what's unsent, stop this phone's SMS and notifications, forget what's saved here
    await clearDevice(phone);
    try {
      await signOut(auth);
    } catch (e) {
      console.warn('Sign-out notice:', e);
    }
    await removeItem(PHONE_KEY);
    await removeItem(VERIFIED_PHONE_KEY);
    setPhone(null);
    setFirebaseUser(null);
  }, [phone]);

  const value = useMemo(
    () => ({ ready, phone, firebaseUser, lastEmail, sendCode, verifyCode, sendEmailCode, verifyEmailCode, signInWithPin, linkEmail, logout }),
    [ready, phone, firebaseUser, lastEmail, sendCode, verifyCode, sendEmailCode, verifyEmailCode, signInWithPin, linkEmail, logout],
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
