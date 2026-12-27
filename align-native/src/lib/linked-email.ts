import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { auth, whenSignedIn } from '@/lib/firebase';
import { isStandIn } from '@/lib/phone';

const API_BASE = Platform.OS === 'web' ? '' : process.env.EXPO_PUBLIC_API_URL || '';

/** The email that signs in to this account; null when none is linked yet. Throws when it can't be checked. */
export async function fetchLinkedEmail(): Promise<string | null> {
  const token = await auth.currentUser?.getIdToken();
  if (!token) throw new Error('Not signed in');
  const res = await fetch(`${API_BASE}/api/auth/email/link`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Something went wrong (${res.status}).`);
  return ((await res.json()) as { email: string | null }).email;
}

/**
 * Whether this account still has no email. Email is the only way to sign in, so an account made with a WhatsApp number
 * can't be opened again after signing out until one is added. False until known.
 */
export function useNeedsEmail(phone: string | null): boolean {
  const [needs, setNeeds] = useState(false);
  useEffect(() => {
    if (!phone || isStandIn(phone)) { setNeeds(false); return; }
    let live = true;
    const stop = whenSignedIn(() => { fetchLinkedEmail().then(e => { if (live) setNeeds(!e); }).catch(() => {}); });
    return () => { live = false; stop(); };
  }, [phone]);
  return needs;
}
