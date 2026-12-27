import { useEffect, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text, TextInput } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { Radius } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { usePhone } from '@/lib/phone-context';
import { isPendingPinResetSync, setPendingPinReset } from '@/lib/pin-reset-flag';

const CODE_LEN = 6;
const RESEND_SECONDS = 30;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Sign in with an email: a 6-digit code, or the account's PIN. A new email makes a new account, so there is no separate
 * sign-up. Email is the only way in; a WhatsApp number is added afterwards in Settings, for the bot.
 */
export default function LoginScreen() {
  const c = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { phone, lastEmail, sendEmailCode, verifyEmailCode, signInWithPin } = usePhone();

  const [step, setStep] = useState<'email' | 'code' | 'pin'>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [wait, setWait] = useState(0);

  useEffect(() => {
    if (phone) router.replace((isPendingPinResetSync() ? '/reset-pin' : '/(tabs)') as never);
  }, [phone, router]);
  useEffect(() => { if (lastEmail) setEmail(e => e || lastEmail); }, [lastEmail]);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait(w => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  const validEmail = () => {
    if (EMAIL.test(email.trim())) return true;
    setError('Enter a valid email address.');
    return false;
  };
  const go = (next: typeof step) => { setStep(next); setError(''); setCode(''); setPin(''); };

  async function requestCode() {
    if (!validEmail()) return;
    setBusy(true);
    setError('');
    const res = await sendEmailCode(email.trim());
    setBusy(false);
    if (!res.ok) return setError(res.message);
    go('code');
    setWait(RESEND_SECONDS);
  }

  async function submitCode(value = code) {
    if (value.length !== CODE_LEN) return setError('Enter the 6-digit code from the email.');
    setBusy(true);
    setError('');
    const res = await verifyEmailCode(email.trim(), value);
    setBusy(false);
    if (!res.ok) { setCode(''); setError(res.message); }
  }

  async function submitPin() {
    if (!validEmail()) return;
    if (!/^\d{4,8}$/.test(pin)) return setError('Enter your PIN (4 to 8 digits).');
    setBusy(true);
    setError('');
    await setPendingPinReset(false);
    const res = await signInWithPin(email.trim(), pin);
    setBusy(false);
    if (!res.ok) { setPin(''); setError(res.message); }
  }

  const forgotPin = () => { void setPendingPinReset(true); go('email'); };
  const input = [styles.input, { color: c.text, backgroundColor: c.backgroundElement, borderColor: c.border }];
  const link = (label: string, onPress: () => void) => (
    <Pressable accessibilityRole="button" disabled={busy} onPress={onPress} hitSlop={8} style={styles.link}>
      <Text style={{ color: c.accent, fontSize: 15, fontWeight: '600' }}>{label}</Text>
    </Pressable>
  );
  const button = (label: string, onPress: () => void) => (
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={busy} onPress={onPress} style={[styles.button, { backgroundColor: c.accentFill, opacity: busy ? 0.8 : 1 }]}>
      {busy ? <ActivityIndicator color={c.onAccent} /> : <Text style={{ color: c.onAccent, fontSize: 16, fontWeight: '700' }}>{label}</Text>}
    </Pressable>
  );
  const emailField = (onSubmit: () => void) => (
    <>
      <Text style={[styles.label, { color: c.text }]}>Email</Text>
      <TextInput accessibilityLabel="Email address" value={email} onChangeText={t => { setEmail(t); setError(''); }} placeholder="you@example.com" placeholderTextColor={c.textSecondary}
        keyboardType="email-address" autoCapitalize="none" autoCorrect={false} autoComplete="email" onSubmitEditing={onSubmit} style={input} />
    </>
  );

  return (
    <View style={{ flex: 1, backgroundColor: c.background, paddingTop: Platform.OS === 'web' ? insets.top + 8 : insets.top }}>
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={[styles.center, { paddingBottom: 24 + insets.bottom }]} keyboardShouldPersistTaps="handled">
          <View style={styles.wrap}>
            <Text style={[styles.title, { color: c.text }]}>{step === 'code' ? 'Check your email' : isPendingPinResetSync() ? 'Set a new PIN' : 'Sign in to Align'}</Text>
            <Text style={[styles.subtitle, { color: c.textSecondary }]}>
              {step === 'code' ? `We sent a 6-digit code to ${email.trim()}.`
                : step === 'pin' ? 'Use your email and PIN.'
                : isPendingPinResetSync() ? 'We’ll email you a code first, to make sure it’s you.'
                : 'We’ll email you a 6-digit code. New here? This makes your account too.'}
            </Text>

            {step === 'code' ? (
              <>
                <TextInput accessibilityLabel="Verification code" value={code} placeholder="••••••" placeholderTextColor={c.textSecondary}
                  onChangeText={t => {
                    const d = t.replace(/\D/g, '').slice(0, CODE_LEN);
                    setCode(d);
                    setError('');
                    if (d.length === CODE_LEN && !busy) void submitCode(d);
                  }}
                  keyboardType="number-pad" textContentType="oneTimeCode" autoComplete="one-time-code" maxLength={CODE_LEN} autoFocus textAlign="center"
                  onSubmitEditing={() => void submitCode()} style={[input, styles.digits]} />
                {!!error && <Text accessibilityRole="alert" style={[styles.error, { color: c.expense }]}>{error}</Text>}
                {button('Sign in', () => void submitCode())}
                <Text style={[styles.hint, { color: c.textSecondary }]}>Not there? Look in Spam or Promotions.</Text>
                <View style={styles.links}>
                  {wait > 0 ? <Text style={[styles.link, { color: c.textSecondary, fontSize: 15 }]}>Resend in {wait}s</Text> : link('Resend code', () => void requestCode())}
                  {link('Change email', () => go('email'))}
                </View>
              </>
            ) : step === 'pin' ? (
              <>
                {emailField(() => {})}
                <Text style={[styles.label, { color: c.text }]}>PIN</Text>
                <TextInput accessibilityLabel="Login PIN" value={pin} onChangeText={t => { setPin(t.replace(/\D/g, '').slice(0, 8)); setError(''); }} placeholder="••••" placeholderTextColor={c.textSecondary}
                  keyboardType="number-pad" secureTextEntry maxLength={8} textAlign="center" onSubmitEditing={() => void submitPin()} style={[input, styles.digits]} />
                {!!error && <Text accessibilityRole="alert" style={[styles.error, { color: c.expense }]}>{error}</Text>}
                {button('Sign in', () => void submitPin())}
                <View style={styles.links}>
                  {link('Email me a code', () => go('email'))}
                  {link('Forgot PIN?', forgotPin)}
                </View>
              </>
            ) : (
              <>
                {emailField(() => void requestCode())}
                {!!error && <Text accessibilityRole="alert" style={[styles.error, { color: c.expense }]}>{error}</Text>}
                {button('Email me a code', () => void requestCode())}
                <View style={styles.links}>
                  {link('Use my PIN instead', () => { void setPendingPinReset(false); go('pin'); })}
                </View>
                <Text style={[styles.hint, { color: c.textSecondary }]}>
                  Used WhatsApp to sign in before? Sign in with your email, then add your number in Settings. Everything you had comes back.
                </Text>
              </>
            )}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  center: { flexGrow: 1, justifyContent: 'center', paddingHorizontal: 24, paddingTop: 24 },
  wrap: { width: '100%', maxWidth: 360, alignSelf: 'center' },
  title: { fontSize: 30, fontWeight: '800', letterSpacing: -0.5, marginBottom: 8 },
  subtitle: { fontSize: 15, lineHeight: 22, marginBottom: 24 },
  label: { fontSize: 14, fontWeight: '600', marginBottom: 8 },
  input: { width: '100%', fontSize: 16, padding: 15, borderRadius: Radius.md, borderWidth: 1, marginBottom: 14 },
  digits: { fontSize: 26, letterSpacing: 8, fontWeight: '700' },
  button: { height: 52, borderRadius: Radius.md, alignItems: 'center', justifyContent: 'center' },
  error: { fontSize: 14, fontWeight: '600', marginBottom: 12 },
  links: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 24, justifyContent: 'center', marginTop: 10 },
  link: { paddingVertical: 10 },
  hint: { fontSize: 13, lineHeight: 19, textAlign: 'center', marginTop: 18 },
});
