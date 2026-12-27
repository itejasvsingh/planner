import { useEffect, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Linking, Platform, ScrollView, StyleSheet, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { signInWithCustomToken } from 'firebase/auth';
import { Text, TextInput } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { useTheme } from '@/hooks/use-theme';
import { usePhone } from '@/lib/phone-context';
import { finishGoogleRedirect, signInWithGoogle } from '@/lib/google-auth';
import { normalizePhone } from '@/lib/phone';
import { auth } from '@/lib/firebase';
import { getPendingPinResetModeSync, isPendingPinResetSync, setPendingPinReset } from '@/lib/pin-reset-flag';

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
  const params = useLocalSearchParams<{ google?: string; mode?: string; tab?: string }>();
  const { phone, firebaseUser, needsPhoneSetup, lastPhone, sendCode, verifyCode, sendEmailCode, verifyEmailCode, logout } =
    usePhone();

  const linking = Boolean(firebaseUser && needsPhoneSetup);
  const initialTab = (): 'login' | 'signup' => {
    if (linking || isPendingPinResetSync()) return 'login';
    return params.tab === 'signup' ? 'signup' : 'login';
  };
  const initialMode = (): 'pin' | 'whatsapp' | 'email' => {
    if (linking) return 'whatsapp';
    const requested = params.mode || getPendingPinResetModeSync();
    if (requested === 'email' || requested === 'whatsapp') return requested;
    return params.tab === 'signup' ? 'email' : 'pin';
  };

  const [authTab, setAuthTab] = useState<'login' | 'signup'>(initialTab);
  const [mode, setMode] = useState<'pin' | 'whatsapp' | 'email'>(initialMode);
  const [step, setStep] = useState<'enter' | 'code'>('enter');
  const [identifier, setIdentifier] = useState('');
  const [phoneInput, setPhoneInput] = useState('');
  const [emailInput, setEmailInput] = useState('');
  const [pin, setPin] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viaTemplate, setViaTemplate] = useState(true);
  const [wait, setWait] = useState(0);
  const [botNumber, setBotNumber] = useState<string | null>(null);

  useEffect(() => {
    if (phone && !needsPhoneSetup) {
      router.replace((isPendingPinResetSync() ? '/reset-pin' : '/(tabs)') as any);
    }
  }, [phone, needsPhoneSetup, router]);

  useEffect(() => {
    if (linking) {
      setAuthTab('login');
      if (mode !== 'whatsapp') setMode('whatsapp');
      setStep('enter');
      setError(null);
    }
  }, [linking, mode]);

  useEffect(() => {
    if (lastPhone && !phoneInput && !identifier) {
      setPhoneInput(lastPhone);
      setIdentifier(lastPhone);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastPhone]);

  useEffect(() => {
    if (step !== 'code' || mode !== 'whatsapp' || botNumber) return;
    fetch(`${API_BASE}/api/auth/bot`)
      .then((r) => r.json())
      .then((d) => d?.number && setBotNumber(String(d.number)))
      .catch(() => {});
  }, [step, mode, botNumber]);

  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  useEffect(() => {
    if (!params.google || Platform.OS !== 'web') return;
    setBusy(true);
    void finishGoogleRedirect(String(params.google)).then((msg) => {
      if (msg) setError(msg);
      setBusy(false);
      if (typeof window !== 'undefined') window.history.replaceState(null, '', '/login');
    });
  }, [params.google]);

  function switchTab(next: 'login' | 'signup') {
    if (next === authTab) return;
    void setPendingPinReset(false);
    setAuthTab(next);
    setStep('enter');
    setError(null);
    if (next === 'signup') {
      setMode((m) => (m === 'whatsapp' ? 'whatsapp' : 'email'));
    } else {
      setMode('pin');
    }
  }

  function openForgotPin() {
    const raw = identifier.trim();
    const target: 'email' | 'whatsapp' = raw.includes('@') ? 'email' : 'whatsapp';
    if (target === 'email') setEmailInput(raw);
    else if (raw) setPhoneInput(raw);
    void setPendingPinReset(true, target);
    setAuthTab('login');
    setMode(target);
    setStep('enter');
    setError(null);
  }

  function switchMode(next: 'pin' | 'whatsapp' | 'email') {
    if (next === 'pin') void setPendingPinReset(false);
    setMode(next);
    setStep('enter');
    setError(null);
  }

  async function requestCode() {
    if (mode === 'email') {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(emailInput.trim())) {
        setError('Enter a valid email address.');
        return;
      }
      setBusy(true);
      setError(null);
      if (authTab === 'signup') await setPendingPinReset(true, 'email');
      const res = await sendEmailCode(emailInput.trim());
      setBusy(false);
      if (!res.ok) {
        if (authTab === 'signup') await setPendingPinReset(false);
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
    if (authTab === 'signup') await setPendingPinReset(true, 'whatsapp');
    const res = await sendCode(phoneInput.trim());
    setBusy(false);
    if (!res.ok) {
      if (authTab === 'signup') await setPendingPinReset(false);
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
      setError(mode === 'email' ? 'Enter the 6-digit code from the email.' : 'Enter the 6-digit code from WhatsApp.');
      return;
    }
    setBusy(true);
    setError(null);
    const res =
      mode === 'email'
        ? await verifyEmailCode(emailInput.trim(), value)
        : await verifyCode(phoneInput.trim(), value);
    setBusy(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    router.replace((isPendingPinResetSync() ? '/reset-pin' : '/(tabs)') as any);
  }

  async function submitPin() {
    const rawId = identifier.trim();
    const rawPin = pin.trim();
    if (!rawId) {
      setError('Enter your phone number or email.');
      return;
    }
    if (!/^\d{4,8}$/.test(rawPin)) {
      setError('Enter your PIN (4–8 digits).');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const resp = await fetch(`${API_BASE}/api/auth/pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: rawId, pin: rawPin }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data?.customToken) {
        setError(data?.error || 'Incorrect phone, email, or PIN.');
        return;
      }
      await setPendingPinReset(false);
      await signInWithCustomToken(auth, data.customToken);
    } catch {
      setError('Could not sign in. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  async function handleGoogleSignIn() {
    setBusy(true);
    setError(null);
    try {
      await setPendingPinReset(false);
      await signInWithGoogle();
    } catch (err: any) {
      const errCode = String(err?.code || '');
      if (errCode === 'auth/popup-closed-by-user' || errCode === 'auth/cancelled-popup-request') return;
      const plain: Record<string, string> = {
        'auth/unauthorized-domain': 'Google sign-in isn’t switched on for this web address yet. Use WhatsApp or Email for now.',
        'auth/popup-blocked': 'Your browser blocked the Google window. Allow pop-ups for this site and try again.',
        'auth/operation-not-supported-in-this-environment': 'Google sign-in doesn’t work in the installed web app. Open the site in your browser, or use WhatsApp or Email.',
        'auth/network-request-failed': 'No connection. Check your internet and try again.',
        'auth/too-many-requests': 'Too many tries. Wait a few minutes and try again.',
      };
      setError(plain[errCode] || 'Could not sign in with Google. Try again, or use WhatsApp or Email.');
    } finally {
      setBusy(false);
    }
  }

  const pendingReset = isPendingPinResetSync();
  const isResetFlow = pendingReset && authTab === 'login';
  const showTabs = !linking && !isResetFlow && step === 'enter';
  const insets = useSafeAreaInsets();
  const topPadding = Platform.OS === 'web' ? insets.top + 8 : Math.max(insets.top, 52);
  const inputStyle = [
    styles.input,
    { color: theme.text, backgroundColor: theme.backgroundElement, borderColor: theme.border },
  ];

  const title = linking
    ? 'One last step'
    : isResetFlow
      ? 'Reset your PIN'
      : authTab === 'signup'
        ? 'Create account'
        : 'Welcome back';

  const subtitle = linking
    ? 'Verify your WhatsApp number to continue.'
    : step === 'code'
      ? mode === 'email'
        ? `Enter the code emailed to ${emailInput.trim()}.`
        : `Enter the code sent on WhatsApp to ${masked(phoneInput)}.`
      : isResetFlow
        ? 'Verify with your WhatsApp number or linked email to set a new PIN.'
        : authTab === 'signup'
          ? 'Verify your WhatsApp number or email, then set a PIN for quick sign-in.'
          : mode === 'pin'
            ? 'Sign in with your phone number or email and PIN.'
            : mode === 'email'
              ? 'We’ll email you a 6-digit sign-in code.'
              : 'We’ll send a 6-digit code on WhatsApp.';

  return (
    <View style={[styles.safe, { backgroundColor: theme.background, paddingTop: topPadding }]}>
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={styles.center} keyboardShouldPersistTaps="handled">
          {showTabs ? (
            <View style={[styles.tabBar, { backgroundColor: theme.backgroundMuted, borderColor: theme.border }]}>
              <Pressable
                accessibilityRole="tab"
                accessibilityState={{ selected: authTab === 'login' }}
                onPress={() => switchTab('login')}
                style={[styles.tabBtn, authTab === 'login' && { backgroundColor: theme.backgroundElement }]}
              >
                <Text style={[styles.tabText, { color: authTab === 'login' ? theme.text : theme.textSecondary }]}>
                  Sign in
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="tab"
                accessibilityState={{ selected: authTab === 'signup' }}
                onPress={() => switchTab('signup')}
                style={[styles.tabBtn, authTab === 'signup' && { backgroundColor: theme.backgroundElement }]}
              >
                <Text style={[styles.tabText, { color: authTab === 'signup' ? theme.text : theme.textSecondary }]}>
                  Create account
                </Text>
              </Pressable>
            </View>
          ) : null}

          <View style={styles.header}>
            <Text style={[styles.title, { color: theme.text }]}>{title}</Text>
            <Text style={[styles.subtitle, { color: theme.textSecondary }]}>{subtitle}</Text>
          </View>

          {step === 'code' ? (
            <View style={styles.formContainer}>
              <Text style={[styles.inputLabel, { color: theme.text }]}>Verification code</Text>
              <TextInput
                accessibilityLabel="Verification code"
                value={code}
                onChangeText={(t) => {
                  const digits = t.replace(/\D/g, '').slice(0, CODE_LEN);
                  setCode(digits);
                  if (error) setError(null);
                  if (digits.length === CODE_LEN && !busy) void submitCode(digits);
                }}
                placeholder="••••••"
                placeholderTextColor={theme.textSecondary}
                keyboardType="number-pad"
                textContentType="oneTimeCode"
                maxLength={CODE_LEN}
                autoFocus
                textAlign="center"
                onSubmitEditing={() => void submitCode()}
                style={[inputStyle, styles.codeInput]}
              />
              {error ? <Text style={[styles.error, { color: theme.red }]}>{error}</Text> : null}
              <PrimaryButton theme={theme} label="Verify" busy={busy} onPress={() => void submitCode()} />
              {mode === 'whatsapp' && !viaTemplate && botNumber ? (
                <Pressable
                  onPress={() => void Linking.openURL(`https://wa.me/${botNumber}?text=hi`)}
                  style={[styles.waButton, { borderColor: theme.border, backgroundColor: theme.backgroundElement }]}
                >
                  <Text style={[styles.buttonText, { color: theme.text }]}>Open Align on WhatsApp</Text>
                </Pressable>
              ) : null}
              <View style={styles.codeLinks}>
                {wait > 0 ? (
                  <Text style={[styles.switchAccountText, { color: theme.textSecondary }]}>Resend in {wait}s</Text>
                ) : (
                  <Pressable onPress={() => void requestCode()} style={styles.switchAccountBtn}>
                    <Text style={[styles.switchAccountText, { color: theme.blue }]}>Resend code</Text>
                  </Pressable>
                )}
                <Pressable
                  onPress={() => {
                    setStep('enter');
                    setError(null);
                  }}
                  style={styles.switchAccountBtn}
                >
                  <Text style={[styles.switchAccountText, { color: theme.blue }]}>Back</Text>
                </Pressable>
              </View>
            </View>
          ) : authTab === 'signup' ? (
            <View style={styles.formContainer}>
              <View style={styles.altRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: mode !== 'email' }}
                  onPress={() => switchMode('whatsapp')}
                  style={[
                    styles.altBtn,
                    {
                      borderColor: mode !== 'email' ? theme.accentFill : theme.border,
                      backgroundColor: mode !== 'email' ? theme.accentSoft : theme.backgroundElement,
                    },
                  ]}
                >
                  <Text style={[styles.altBtnText, { color: mode !== 'email' ? theme.accent : theme.text }]}>
                    WhatsApp
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: mode === 'email' }}
                  onPress={() => switchMode('email')}
                  style={[
                    styles.altBtn,
                    {
                      borderColor: mode === 'email' ? theme.accentFill : theme.border,
                      backgroundColor: mode === 'email' ? theme.accentSoft : theme.backgroundElement,
                    },
                  ]}
                >
                  <Text style={[styles.altBtnText, { color: mode === 'email' ? theme.accent : theme.text }]}>
                    Email
                  </Text>
                </Pressable>
              </View>

              <View style={{ height: 14 }} />

              {mode === 'email' ? (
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
                    onSubmitEditing={() => void requestCode()}
                    style={inputStyle}
                  />
                </>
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
                    onSubmitEditing={() => void requestCode()}
                    style={inputStyle}
                  />
                </>
              )}

              {error ? <Text style={[styles.error, { color: theme.red }]}>{error}</Text> : null}
              <PrimaryButton theme={theme} label="Send verification code" busy={busy} onPress={() => void requestCode()} />

              <View style={styles.dividerRow}>
                <View style={[styles.dividerLine, { backgroundColor: theme.border }]} />
                <Text style={[styles.dividerText, { color: theme.textSecondary }]}>OR</Text>
                <View style={[styles.dividerLine, { backgroundColor: theme.border }]} />
              </View>

              <Pressable
                onPress={() => void handleGoogleSignIn()}
                disabled={busy}
                style={[styles.waButton, { marginTop: 0, borderColor: theme.border, backgroundColor: theme.backgroundElement }]}
              >
                <Text style={[styles.buttonText, { color: theme.text }]}>Continue with Google</Text>
              </Pressable>

              <Text style={[styles.hint, { color: theme.textSecondary }]}>
                You can link both your phone number and email anytime in Settings → Linked sign-ins.
              </Text>
            </View>
          ) : mode === 'pin' ? (
            <View style={styles.formContainer}>
              <Text style={[styles.inputLabel, { color: theme.text }]}>Phone number or Email</Text>
              <TextInput
                accessibilityLabel="Phone number or email"
                value={identifier}
                onChangeText={(t) => {
                  setIdentifier(t);
                  if (error) setError(null);
                }}
                placeholder="9876543210 or you@example.com"
                placeholderTextColor={theme.textSecondary}
                keyboardType="email-address"
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="username"
                style={inputStyle}
              />

              <Text style={[styles.inputLabel, { color: theme.text }]}>Login PIN</Text>
              <TextInput
                accessibilityLabel="Login PIN"
                value={pin}
                onChangeText={(t) => {
                  setPin(t.replace(/\D/g, '').slice(0, 8));
                  if (error) setError(null);
                }}
                placeholder="••••"
                placeholderTextColor={theme.textSecondary}
                keyboardType="number-pad"
                secureTextEntry
                maxLength={8}
                textAlign="center"
                onSubmitEditing={() => void submitPin()}
                style={[inputStyle, styles.codeInput]}
              />

              {error ? <Text style={[styles.error, { color: theme.red }]}>{error}</Text> : null}
              <PrimaryButton theme={theme} label="Sign in with PIN" busy={busy} onPress={() => void submitPin()} />

              <View style={styles.codeLinks}>
                <Pressable onPress={() => openForgotPin()} style={styles.switchAccountBtn}>
                  <Text style={[styles.switchAccountText, { color: theme.blue }]}>Forgot PIN?</Text>
                </Pressable>
              </View>

              <View style={styles.dividerRow}>
                <View style={[styles.dividerLine, { backgroundColor: theme.border }]} />
                <Text style={[styles.dividerText, { color: theme.textSecondary }]}>OR SIGN IN WITH CODE</Text>
                <View style={[styles.dividerLine, { backgroundColor: theme.border }]} />
              </View>

              <View style={styles.altRow}>
                <Pressable
                  onPress={() => switchMode('whatsapp')}
                  style={[styles.altBtn, { borderColor: theme.border, backgroundColor: theme.backgroundElement }]}
                >
                  <Text style={[styles.altBtnText, { color: theme.text }]}>WhatsApp</Text>
                </Pressable>
                <Pressable
                  onPress={() => switchMode('email')}
                  style={[styles.altBtn, { borderColor: theme.border, backgroundColor: theme.backgroundElement }]}
                >
                  <Text style={[styles.altBtnText, { color: theme.text }]}>Email</Text>
                </Pressable>
              </View>

              <Pressable
                onPress={() => void handleGoogleSignIn()}
                disabled={busy}
                style={[styles.waButton, { borderColor: theme.border, backgroundColor: theme.backgroundElement }]}
              >
                <Text style={[styles.buttonText, { color: theme.text }]}>Continue with Google</Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.formContainer}>
              {linking && firebaseUser?.email ? (
                <Text style={[styles.accountBadge, { color: theme.textSecondary }]}>
                  Signed in as {firebaseUser.email}
                </Text>
              ) : null}

              {mode === 'email' ? (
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
                    onSubmitEditing={() => void requestCode()}
                    style={inputStyle}
                  />
                </>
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
                    onSubmitEditing={() => void requestCode()}
                    style={inputStyle}
                  />
                </>
              )}

              {error ? <Text style={[styles.error, { color: theme.red }]}>{error}</Text> : null}
              <PrimaryButton theme={theme} label="Send code" busy={busy} onPress={() => void requestCode()} />

              {linking ? (
                <View style={styles.codeLinks}>
                  <Pressable onPress={() => void logout()} style={styles.switchAccountBtn}>
                    <Text style={[styles.switchAccountText, { color: theme.blue }]}>Use a different account</Text>
                  </Pressable>
                </View>
              ) : (
                <View style={styles.codeLinks}>
                  <Pressable
                    onPress={() => switchMode(mode === 'email' ? 'whatsapp' : 'email')}
                    style={styles.switchAccountBtn}
                  >
                    <Text style={[styles.switchAccountText, { color: theme.blue }]}>
                      {mode === 'email' ? 'Use WhatsApp instead' : 'Use Email instead'}
                    </Text>
                  </Pressable>
                  <Pressable onPress={() => switchMode('pin')} style={styles.switchAccountBtn}>
                    <Text style={[styles.switchAccountText, { color: theme.blue }]}>Sign in with PIN</Text>
                  </Pressable>
                </View>
              )}
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

function PrimaryButton({
  theme,
  label,
  busy,
  onPress,
}: {
  theme: ReturnType<typeof useTheme>;
  label: string;
  busy: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      disabled={busy}
      onPress={onPress}
      style={({ pressed }) => [styles.button, { backgroundColor: theme.accentFill, opacity: pressed || busy ? 0.8 : 1 }]}
    >
      {busy ? <ActivityIndicator color={theme.onAccent} /> : <Text style={[styles.buttonText, { color: theme.onAccent }]}>{label}</Text>}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  center: { flexGrow: 1, paddingHorizontal: 24, justifyContent: 'center', paddingTop: 24, paddingBottom: 40 },
  tabBar: {
    flexDirection: 'row',
    width: '100%',
    maxWidth: 340,
    alignSelf: 'center',
    borderRadius: 12,
    borderWidth: 1,
    padding: 4,
    marginBottom: 24,
  },
  tabBtn: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 9,
    alignItems: 'center',
  },
  tabText: { fontSize: 14, fontWeight: '700' },
  header: { alignItems: 'flex-start', width: '100%', maxWidth: 340, alignSelf: 'center', marginBottom: 28 },
  formContainer: { width: '100%', maxWidth: 340, alignSelf: 'center' },
  inputLabel: { fontSize: 14, fontWeight: '600', marginBottom: 8, marginLeft: 4 },
  title: { fontSize: 32, fontWeight: '800', letterSpacing: -0.5, marginBottom: 8 },
  subtitle: { fontSize: 15, lineHeight: 22, textAlign: 'left', maxWidth: 320 },
  accountBadge: { fontSize: 13, marginBottom: 16, textAlign: 'center' },
  input: { width: '100%', maxWidth: 340, fontSize: 16, padding: 15, borderRadius: 12, borderWidth: 1, marginBottom: 12 },
  button: { width: '100%', maxWidth: 340, padding: 16, borderRadius: 12, alignItems: 'center' },
  buttonText: { fontSize: 16, fontWeight: '700' },
  error: { fontSize: 14, fontWeight: '600', textAlign: 'center', marginBottom: 12, maxWidth: 340 },
  switchAccountBtn: { marginTop: 14, padding: 6 },
  switchAccountText: { fontSize: 14, fontWeight: '600' },
  dividerRow: { flexDirection: 'row', alignItems: 'center', width: '100%', maxWidth: 340, marginVertical: 18, gap: 10 },
  dividerLine: { flex: 1, height: 1, opacity: 0.8 },
  dividerText: { fontSize: 11, fontWeight: '700', letterSpacing: 0.8 },
  altRow: { flexDirection: 'row', gap: 10, width: '100%' },
  altBtn: { flex: 1, paddingVertical: 13, borderRadius: 12, borderWidth: 1, alignItems: 'center' },
  altBtnText: { fontSize: 15, fontWeight: '600' },
  codeInput: { fontSize: 26, letterSpacing: 10, fontWeight: '700' },
  codeLinks: { flexDirection: 'row', flexWrap: 'wrap', gap: 18, marginTop: 4, justifyContent: 'center' },
  waButton: { width: '100%', maxWidth: 340, padding: 14, borderRadius: 12, borderWidth: 1, alignItems: 'center', marginTop: 12 },
  hint: { fontSize: 13, lineHeight: 18, textAlign: 'center', marginTop: 16 },
});
