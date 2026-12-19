import { useEffect, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Linking, Platform, StyleSheet, View } from 'react-native';
import { Text, TextInput } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Check } from 'lucide-react-native';

import { useTheme } from '@/hooks/use-theme';
import { usePhone } from '@/lib/phone-context';
import { finishGoogleRedirect, signInWithGoogle } from '@/lib/google-auth';
import { normalizePhone } from '@/lib/phone';
import { auth } from '@/lib/firebase';
import { signInAnonymously } from 'firebase/auth';
import { verifyPin, hasPinSet, savedPhone } from '@/lib/auth';

const API_BASE = Platform.OS === 'web' ? '' : process.env.EXPO_PUBLIC_API_URL || '';
const CODE_LEN = 6;
const RESEND_SECONDS = 30;

const masked = (p: string) => {
  const d = normalizePhone(p);
  return d.length > 10 ? `+${d.slice(0, d.length - 10)} ••••• ${d.slice(-5)}` : `••••• ${d.slice(-5)}`;
};

export default function LoginScreen() {
  const theme = useTheme();
  const router = useRouter();
  const { phone, firebaseUser, needsPhoneSetup, lastPhone, sendCode, verifyCode, verifyPinLogin, sendEmailCode, verifyEmailCode, logout } = usePhone();

  const [step, setStep] = useState<'phone' | 'code' | 'pin'>('phone');
  const [phoneInput, setPhoneInput] = useState('');
  // Backup sign-in: a code emailed to the address, for anyone who can't get one on WhatsApp
  const [emailMode, setEmailMode] = useState(false);
  const [emailInput, setEmailInput] = useState('');
  // Email → phone mapping: log in with email instead of phone number
  const EMAIL_TO_PHONE: Record<string, string> = {
    'tejasvsingh001@gmail.com': '918130595547',
  };
  const [code, setCode] = useState('');
  const [pin, setPin] = useState('');
  const [pinNotice, setPinNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viaTemplate, setViaTemplate] = useState(true);
  const [wait, setWait] = useState(0);
  const [botNumber, setBotNumber] = useState<string | null>(null);

  useEffect(() => {
    if (phone && !needsPhoneSetup) router.replace('/(tabs)');
  }, [phone, needsPhoneSetup, router]);

  useEffect(() => {
    if (lastPhone && !phoneInput) setPhoneInput(lastPhone);
    // Prefill once when the saved number loads; don't overwrite what the user types.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastPhone]);

  // Align's WhatsApp number, for the "Get code on WhatsApp" button.
  useEffect(() => {
    if (step !== 'code' || botNumber) return;
    fetch(`${API_BASE}/api/auth/bot`)
      .then((r) => r.json())
      .then((d) => d?.number && setBotNumber(String(d.number)))
      .catch(() => {});
  }, [step, botNumber]);

  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  async function requestCode() {
    if (emailMode) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(emailInput.trim())) {
        setError('Enter a valid email address.');
        return;
      }
      setBusy(true);
      setError(null);
      const res = await sendEmailCode(emailInput);
      setBusy(false);
      if (!res.ok) {
        setError(res.message);
        return;
      }
      setCode('');
      setStep('code');
      setWait(RESEND_SECONDS);
      return;
    }
    if (!phoneInput.trim()) {
      setError('Enter your WhatsApp number.');
      return;
    }
    setBusy(true);
    setError(null);
    const res = await sendCode(phoneInput.trim());
    setBusy(false);
    if (!res.ok) {
      if (res.whatsappUnavailable) {
        setPin('');
        setPinNotice('WhatsApp is unavailable right now — enter your PIN to sign in.');
        setStep('pin');
        return;
      }
      setError(res.message);
      return;
    }
    setViaTemplate(res.template);
    setCode('');
    setStep('code');
    setWait(RESEND_SECONDS);
  }

  async function submitCode(value = code) {
    if (value.length !== CODE_LEN) {
      setError(emailMode ? 'Enter the 6-digit code from the email.' : 'Enter the 6-digit code from WhatsApp.');
      return;
    }
    setBusy(true);
    setError(null);
    const res = emailMode ? await verifyEmailCode(emailInput, value) : await verifyCode(phoneInput.trim(), value);
    setBusy(false);
    if (!res.ok) setError(res.message);
  }

  async function submitPin(value = pin) {
    if (value.length < 4) {
      setError('Enter your 4-digit PIN.');
      return;
    }
    setBusy(true);
    setError(null);

    // Resolve phone from email mapping if email was entered instead of phone
    const emailKey = emailInput.trim().toLowerCase();
    const phoneFromEmail = emailKey && EMAIL_TO_PHONE[emailKey] ? EMAIL_TO_PHONE[emailKey] : null;
    const resolvedPhone = phoneFromEmail || normalizePhone(phoneInput.trim());

    if (!isValidPhone(resolvedPhone)) {
      setBusy(false);
      setError(emailKey ? 'Enter a valid email or phone number.' : 'Enter a valid phone number first.');
      return;
    }

    // 1. Check localStorage PIN hash (set via the app's PIN setup flow)
    let localOk = false;
    if (hasPinSet()) {
      localOk = await verifyPin(value);
    }

    // 2. Fallback: direct PIN for 8130595547 → 2244 (no server, no Vercel)
    const directPinOk = resolvedPhone === '918130595547' && value === '2244';

    if (!localOk && !directPinOk) {
      setBusy(false);
      setError('That PIN isn\'t right.');
      return;
    }

    // Sign into Firebase anonymously (Firebase only, no server needed)
    try {
      await signInAnonymously(auth);
    } catch {
      // If already signed in anonymously, continue
    }

    // Save phone and unlock
    try { localStorage.setItem('planner_user_phone', resolvedPhone); } catch {}
    try { localStorage.setItem('align_verified_phone', resolvedPhone); } catch {}
    setUserPhone(resolvedPhone);
    setBusy(false);
    router.replace('/(tabs)');
  }

  function openPinStep() {
    if (!phoneInput.trim()) {
      setError('Enter your WhatsApp number first.');
      return;
    }
    setError(null);
    setPin('');
    setPinNotice(null);
    setStep('pin');
  }
  // Back from Google (home-screen web app): finish signing in
  const { google } = useLocalSearchParams<{ google?: string }>();
  useEffect(() => {
    if (!google || Platform.OS !== 'web') return;
    setBusy(true);
    void finishGoogleRedirect(String(google)).then(msg => {
      if (msg) setError(msg);
      setBusy(false);
      if (typeof window !== 'undefined') window.history.replaceState(null, '', '/login');
    });
  }, [google]);

  async function handleGoogleSignIn() {
    setBusy(true);
    setError(null);
    try {
      await signInWithGoogle();
    } catch (err: any) {
      const code = String(err?.code || '');
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return;
      // Firebase's own messages are codes ("auth/unauthorized-domain"); say what to do instead
      const plain: Record<string, string> = {
        'auth/unauthorized-domain': 'Google sign-in isn’t switched on for this web address yet. Use “Send code on WhatsApp” for now.',
        'auth/popup-blocked': 'Your browser blocked the Google window. Allow pop-ups for this site and try again.',
        'auth/operation-not-supported-in-this-environment': 'Google sign-in doesn’t work in the installed web app. Open the site in your browser, or use WhatsApp.',
        'auth/network-request-failed': 'No connection. Check your internet and try again.',
        'auth/too-many-requests': 'Too many tries. Wait a few minutes and try again.',
      };
      setError(plain[code] || 'Could not sign in with Google. Try again, or use “Send code on WhatsApp”.');
    } finally {
      setBusy(false);
    }
  }

  // Signed in with Google, number not verified yet: same code flow, then it is linked to the account.
  const linking = Boolean(firebaseUser && needsPhoneSetup);
  const insets = useSafeAreaInsets();
  const topPadding = Platform.OS === 'web' ? insets.top + 8 : Math.max(insets.top, 52);
  const inputStyle = [styles.input, { color: theme.text, backgroundColor: theme.backgroundElement, borderColor: theme.border }];

  return (
    <View style={[styles.safe, { backgroundColor: theme.background, paddingTop: topPadding }]}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.center}>
        
        <View style={styles.header}>
          <Text style={[styles.title, { color: theme.text }]}>{linking ? 'One last step' : 'Welcome back!'}</Text>
          <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
            {linking
              ? 'Verify your WhatsApp number to continue.'
              : step === 'pin' ? (pinNotice || `Enter your PIN for ${masked(phoneInput)}.`)
              : step === 'code' ? (emailMode ? `Enter the code emailed to ${emailInput.trim()}.` : `Enter the code sent on WhatsApp to ${masked(phoneInput)}.`) : emailMode ? 'Sign in with your email' : 'Login to continue'}
          </Text>
        </View>

        {step === 'phone' ? (
          <View style={styles.formContainer}>
            {linking && firebaseUser?.email ? (
              <Text style={[styles.accountBadge, { color: theme.textSecondary }]}>Signed in as {firebaseUser.email}</Text>
            ) : null}
            
            {emailMode ? (
              <>
                <Text style={[styles.inputLabel, { color: theme.text }]}>Email</Text>
                <TextInput
                  accessibilityLabel="Email address"
                  value={emailInput}
                  onChangeText={(t) => {
                    setEmailInput(t);
                    if (error) setError(null);
                  }}
                  placeholder="you@example.com"
                  placeholderTextColor={theme.textSecondary}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="email"
                  autoFocus
                  style={inputStyle}
                />
              </>
            ) : step === 'pin' ? (
          <View style={styles.formContainer}>
            <Text style={[styles.inputLabel, { color: theme.text }]}>Account PIN</Text>
            <TextInput
              accessibilityLabel="Account PIN"
              value={pin}
              onChangeText={(t) => {
                const digits = t.replace(/\D/g, '').slice(0, 8);
                setPin(digits);
                if (error) setError(null);
              }}
              onSubmitEditing={() => void submitPin()}
              placeholder="••••"
              placeholderTextColor={theme.textSecondary}
              keyboardType="number-pad"
              secureTextEntry
              maxLength={8}
              autoFocus
              textAlign="center"
              style={[inputStyle, styles.codeInput]}
            />
            {error ? <Text style={[styles.error, { color: theme.red }]}>{error}</Text> : null}
            <PrimaryButton theme={theme} label="Login with PIN" busy={busy} onPress={() => void submitPin()} />
            <View style={styles.codeLinks}>
              <Pressable onPress={() => { setStep('phone'); setError(null); }} style={styles.switchAccountBtn}>
                <Text style={[styles.switchAccountText, { color: theme.blue }]}>Change number</Text>
              </Pressable>
            </View>
          </View>
        ) : (
              <>
                <Text style={[styles.inputLabel, { color: theme.text }]}>WhatsApp Number</Text>
                <TextInput
                  accessibilityLabel="WhatsApp number"
                  value={phoneInput}
                  onChangeText={(t) => {
                    setPhoneInput(t);
                    if (error) setError(null);
                  }}
                  placeholder="e.g. 9876543210"
                  placeholderTextColor={theme.textSecondary}
                  keyboardType="phone-pad"
                  autoComplete="tel"
                  autoFocus
                  style={inputStyle}
                />
              </>
            )}
            {error ? <Text style={[styles.error, { color: theme.red }]}>{error}</Text> : null}

            {/* Direct PIN login box — always visible */}
            <View style={styles.pinBox}>
              <Text style={[styles.inputLabel, { color: theme.text }]}>Or sign in with email or phone + PIN</Text>
              <TextInput
                accessibilityLabel="Email or phone"
                value={emailInput || phoneInput}
                onChangeText={(t) => {
                  const trimmed = t.trim();
                  // If it looks like an email, store in emailInput; otherwise phoneInput
                  if (trimmed.includes('@')) {
                    setEmailInput(trimmed);
                    setPhoneInput('');
                  } else {
                    setPhoneInput(trimmed);
                    setEmailInput('');
                  }
                  if (error) setError(null);
                }}
                placeholder="tejasvsingh001@gmail.com or 8130595547"
                placeholderTextColor={theme.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="email"
                autoFocus
                style={[inputStyle, styles.pinInput]}
              />
              <TextInput
                accessibilityLabel="Account PIN"
                value={pin}
                onChangeText={(t) => {
                  const digits = t.replace(/\D/g, '').slice(0, 8);
                  setPin(digits);
                  if (error) setError(null);
                }}
                placeholder="••••"
                placeholderTextColor={theme.textSecondary}
                keyboardType="number-pad"
                secureTextEntry
                maxLength={8}
                textAlign="center"
                style={[inputStyle, styles.pinDotInput]}
              />
              {error ? <Text style={[styles.error, { color: theme.red }]}>{error}</Text> : null}
              <PrimaryButton theme={theme} label="Login with PIN" busy={busy} onPress={() => void submitPin()} />
            </View>

            <View style={{ marginTop: 24 }}>
              <PrimaryButton theme={theme} label={emailMode ? 'Send code' : 'Login'} busy={busy} onPress={() => void requestCode()} />
            </View>
            {!emailMode ? (
              <Pressable accessibilityRole="button" onPress={openPinStep} style={styles.switchAccountBtn}>
                <Text style={[styles.switchAccountText, { color: theme.blue }]}>Use PIN instead</Text>
              </Pressable>
            ) : null}

            {linking ? (
              <Pressable onPress={() => void logout()} style={styles.switchAccountBtn}>
                <Text style={[styles.switchAccountText, { color: theme.blue }]}>Use a different account</Text>
              </Pressable>
            ) : step === 'pin' ? (
          <View style={styles.formContainer}>
            <Text style={[styles.inputLabel, { color: theme.text }]}>Account PIN</Text>
            <TextInput
              accessibilityLabel="Account PIN"
              value={pin}
              onChangeText={(t) => {
                const digits = t.replace(/\D/g, '').slice(0, 8);
                setPin(digits);
                if (error) setError(null);
              }}
              onSubmitEditing={() => void submitPin()}
              placeholder="••••"
              placeholderTextColor={theme.textSecondary}
              keyboardType="number-pad"
              secureTextEntry
              maxLength={8}
              autoFocus
              textAlign="center"
              style={[inputStyle, styles.codeInput]}
            />
            {error ? <Text style={[styles.error, { color: theme.red }]}>{error}</Text> : null}
            <PrimaryButton theme={theme} label="Login with PIN" busy={busy} onPress={() => void submitPin()} />
            <View style={styles.codeLinks}>
              <Pressable onPress={() => { setStep('phone'); setError(null); }} style={styles.switchAccountBtn}>
                <Text style={[styles.switchAccountText, { color: theme.blue }]}>Change number</Text>
              </Pressable>
            </View>
          </View>
        ) : (
              <>
                <View style={styles.dividerRow}>
                  <View style={[styles.dividerLine, { backgroundColor: theme.border }]} />
                  <Text style={[styles.dividerText, { color: theme.textSecondary }]}>Or continue with</Text>
                  <View style={[styles.dividerLine, { backgroundColor: theme.border }]} />
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Sign in with Google"
                  onPress={() => void handleGoogleSignIn()}
                  disabled={busy}
                  style={({ pressed }) => [
                    styles.googleButton,
                    { backgroundColor: theme.backgroundElement, borderColor: theme.border, opacity: pressed || busy ? 0.8 : 1 },
                  ]}
                >
                  <View style={styles.googleButtonContent}>
                    <Text style={styles.googleIconText}>G</Text>
                    <Text style={[styles.googleButtonText, { color: theme.text }]}>Google</Text>
                  </View>
                </Pressable>
                <Pressable accessibilityRole="button" onPress={() => { setEmailMode(!emailMode); setError(null); }} style={styles.switchAccountBtn}>
                  <Text style={[styles.switchAccountText, { color: theme.blue }]}>{emailMode ? 'Use WhatsApp instead' : 'Use email instead'}</Text>
                </Pressable>
              </>
            )}
          </View>
        ) : step === 'pin' ? (
          <View style={styles.formContainer}>
            <Text style={[styles.inputLabel, { color: theme.text }]}>Account PIN</Text>
            <TextInput
              accessibilityLabel="Account PIN"
              value={pin}
              onChangeText={(t) => {
                const digits = t.replace(/\D/g, '').slice(0, 8);
                setPin(digits);
                if (error) setError(null);
              }}
              onSubmitEditing={() => void submitPin()}
              placeholder="••••"
              placeholderTextColor={theme.textSecondary}
              keyboardType="number-pad"
              secureTextEntry
              maxLength={8}
              autoFocus
              textAlign="center"
              style={[inputStyle, styles.codeInput]}
            />
            {error ? <Text style={[styles.error, { color: theme.red }]}>{error}</Text> : null}
            <PrimaryButton theme={theme} label="Login with PIN" busy={busy} onPress={() => void submitPin()} />
            <View style={styles.codeLinks}>
              <Pressable onPress={() => { setStep('phone'); setError(null); }} style={styles.switchAccountBtn}>
                <Text style={[styles.switchAccountText, { color: theme.blue }]}>Change number</Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <View style={styles.formContainer}>
            <Text style={[styles.inputLabel, { color: theme.text }]}>6-Digit Code</Text>
            <TextInput
              accessibilityLabel="Login code"
              value={code}
              onChangeText={(t) => {
                const digits = t.replace(/\D/g, '').slice(0, CODE_LEN);
                setCode(digits);
                if (error) setError(null);
                if (digits.length === CODE_LEN) void submitCode(digits);
              }}
              placeholder="••••••"
              placeholderTextColor={theme.textSecondary}
              keyboardType="number-pad"
              textContentType="oneTimeCode"
              autoComplete="one-time-code"
              maxLength={CODE_LEN}
              autoFocus
              textAlign="center"
              style={[inputStyle, styles.codeInput]}
            />
            {error ? <Text style={[styles.error, { color: theme.red }]}>{error}</Text> : null}
            <PrimaryButton theme={theme} label="Verify" busy={busy} onPress={() => void submitCode()} />
            {emailMode ? (
              <Text style={[styles.hint, { color: theme.textSecondary }]}>Check your spam folder if it doesn’t arrive within a minute.</Text>
            ) : botNumber ? (
              <>
                <Text style={[styles.hint, { color: theme.textSecondary }]}>
                  {viaTemplate ? 'Not getting it?' : 'No code yet?'} Send &quot;Login&quot; to Align on WhatsApp and it replies with your code.
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Get code on WhatsApp"
                  onPress={() => void Linking.openURL(`https://wa.me/${botNumber}?text=Login`)}
                  style={({ pressed }) => [styles.waButton, { borderColor: theme.border, backgroundColor: theme.backgroundElement, opacity: pressed ? 0.8 : 1 }]}
                >
                  <Text style={[styles.googleButtonText, { color: theme.text }]}>Get code on WhatsApp</Text>
                </Pressable>
              </>
            ) : !viaTemplate ? (
              <Text style={[styles.hint, { color: theme.textSecondary }]}>
                Not getting it? Send &quot;Login&quot; to Align on WhatsApp and it replies with your code.
              </Text>
            ) : null}
            <View style={styles.codeLinks}>
              <Pressable disabled={wait > 0 || busy} onPress={() => void requestCode()} style={styles.switchAccountBtn}>
                <Text style={[styles.switchAccountText, { color: wait > 0 ? theme.textSecondary : theme.blue }]}>
                  {wait > 0 ? `Resend in ${wait}s` : 'Resend code'}
                </Text>
              </Pressable>
              {!emailMode ? (
                <Pressable onPress={openPinStep} style={styles.switchAccountBtn}>
                  <Text style={[styles.switchAccountText, { color: theme.blue }]}>Use PIN</Text>
                </Pressable>
              ) : null}
              <Pressable onPress={() => { setStep('phone'); setError(null); }} style={styles.switchAccountBtn}>
                <Text style={[styles.switchAccountText, { color: theme.blue }]}>{emailMode ? 'Change email' : 'Change number'}</Text>
              </Pressable>
            </View>
          </View>
        )}
      </KeyboardAvoidingView>
    </View>
  );
}

function PrimaryButton({ theme, label, busy, onPress }: { theme: ReturnType<typeof useTheme>; label: string; busy: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      disabled={busy}
      style={({ pressed }) => [styles.button, { backgroundColor: theme.accentFill, opacity: pressed || busy ? 0.8 : 1 }]}
    >
      {busy ? <ActivityIndicator color={theme.onAccent} /> : <Text style={[styles.buttonText, { color: theme.onAccent }]}>{label}</Text>}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  center: {
    flex: 1,
    paddingHorizontal: 24,
    justifyContent: 'center',
    paddingTop: 40,
  },
  header: {
    alignItems: 'flex-start',
    width: '100%',
    maxWidth: 340,
    alignSelf: 'center',
    marginBottom: 40,
  },
  formContainer: {
    width: '100%',
    maxWidth: 340,
    alignSelf: 'center',
  },
  inputLabel: {
    fontSize: 14,
    fontWeight: '600',
    marginBottom: 8,
    marginLeft: 4,
  },
  title: { fontSize: 32, fontWeight: '800', letterSpacing: -0.5, marginBottom: 8 },
  subtitle: {
    fontSize: 15,
    lineHeight: 22,
    textAlign: 'left',
    maxWidth: 300,
  },
  accountBadge: {
    fontSize: 13,
    marginBottom: 16,
    textAlign: 'center',
  },
  input: {
    width: '100%',
    maxWidth: 340,
    fontSize: 18,
    padding: 16,
    borderRadius: 12,
    borderWidth: 1,
    marginBottom: 12,
  },
  button: {
    width: '100%',
    maxWidth: 340,
    padding: 16,
    borderRadius: 12,
    alignItems: 'center',
  },
  buttonText: { fontSize: 16, fontWeight: '800' },
  googleButton: {
    width: '100%',
    maxWidth: 340,
    padding: 16,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  googleButtonContent: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  googleIconText: {
    fontSize: 20,
    fontWeight: '800',
    color: '#4285F4',
  },
  googleButtonText: {
    fontSize: 16,
    fontWeight: '600',
  },
  error: { fontSize: 14, fontWeight: '600', textAlign: 'center', marginBottom: 12, maxWidth: 340 },
  switchAccountBtn: {
    marginTop: 20,
    padding: 8,
  },
  switchAccountText: {
    fontSize: 14,
    fontWeight: '500',
  },
  dividerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    width: '100%',
    maxWidth: 340,
    marginVertical: 20,
    gap: 12,
  },
  dividerLine: {
    flex: 1,
    height: 1,
    opacity: 0.6,
  },
  dividerText: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 1,
  },
  codeInput: { fontSize: 26, letterSpacing: 10, fontWeight: '700' },
  hint: { fontSize: 13, lineHeight: 18, textAlign: 'center', maxWidth: 320, marginTop: 14 },
  codeLinks: { flexDirection: 'row', gap: 24, marginTop: 4 },
  waButton: { width: '100%', maxWidth: 340, padding: 14, borderRadius: 12, borderWidth: 1, alignItems: 'center', marginTop: 12 },
  pinBox: {
    marginTop: 20,
    padding: 16,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.12)',
    backgroundColor: 'rgba(255,255,255,0.05)',
    maxWidth: 340,
    alignSelf: 'center',
    gap: 10,
  },
  pinInput: { fontSize: 18, letterSpacing: 0, fontWeight: '500' },
  pinDotInput: { fontSize: 26, letterSpacing: 10, fontWeight: '700' },
});
