import { useEffect, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text, TextInput } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { useTheme } from '@/hooks/use-theme';
import { auth } from '@/lib/firebase';
import { usePhone } from '@/lib/phone-context';
import { isPendingPinResetSync, setPendingPinReset } from '@/lib/pin-reset-flag';

const API_BASE = Platform.OS === 'web' ? '' : process.env.EXPO_PUBLIC_API_URL || '';
const FRESH_AUTH_SECONDS = 10 * 60;

export default function ResetPinScreen() {
  const theme = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { firebaseUser, logout } = usePhone();

  const [checking, setChecking] = useState(true);
  const [needsReauth, setNeedsReauth] = useState(false);
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const user = firebaseUser || auth.currentUser;
    if (!user) {
      setNeedsReauth(true);
      setChecking(false);
      return;
    }
    user
      .getIdTokenResult()
      .then((res) => {
        if (!active) return;
        const provider =
          res.signInProvider || (res.claims?.firebase as { sign_in_provider?: string } | undefined)?.sign_in_provider;
        const authTimeSec = Number(res.claims?.auth_time) || Math.floor(Date.parse(res.authTime) / 1000);
        const ageSec = Math.floor(Date.now() / 1000) - authTimeSec;
        setNeedsReauth(provider === 'anonymous' || !Number.isFinite(authTimeSec) || ageSec > FRESH_AUTH_SECONDS);
      })
      .catch(() => {
        if (active) setNeedsReauth(true);
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, [firebaseUser]);

  async function startReauth(target: 'whatsapp' | 'email') {
    setBusy(true);
    await setPendingPinReset(true, target);
    await logout();
    router.replace(`/login?mode=${target}` as any);
  }

  async function skipOrBack() {
    await setPendingPinReset(false);
    if (router.canGoBack()) router.back();
    else router.replace('/(tabs)');
  }

  async function savePin() {
    if (!/^\d{4,8}$/.test(pin)) {
      setError('PIN must be 4 to 8 digits.');
      return;
    }
    if (pin !== confirmPin) {
      setError('PINs do not match.');
      return;
    }
    const user = firebaseUser || auth.currentUser;
    if (!user) {
      setNeedsReauth(true);
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const idToken = await user.getIdToken();
      const resp = await fetch(`${API_BASE}/api/auth/pin`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ pin }),
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.status === 403 && data?.code === 'REAUTH_REQUIRED') {
        setNeedsReauth(true);
        setError(data?.error || 'Verify with a fresh code first.');
        return;
      }
      if (!resp.ok) {
        setError(data?.error || 'Could not save PIN. Try again.');
        return;
      }
      await setPendingPinReset(false);
      router.replace('/(tabs)');
    } catch {
      setError('Could not save PIN. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  const topPadding = Platform.OS === 'web' ? insets.top + 8 : Math.max(insets.top, 52);
  const inputStyle = [
    styles.input,
    { color: theme.text, backgroundColor: theme.backgroundElement, borderColor: theme.border },
  ];

  return (
    <View style={[styles.safe, { backgroundColor: theme.background, paddingTop: topPadding }]}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={styles.center} keyboardShouldPersistTaps="handled">
          <View style={styles.wrap}>
            <Text style={[styles.title, { color: theme.text }]}>
              {needsReauth ? 'Verify your identity' : 'Set login PIN'}
            </Text>
            <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
              {needsReauth
                ? 'For your security, verify with a fresh WhatsApp or Email code before setting or changing your login PIN.'
                : 'Choose a 4–8 digit PIN to sign in with your phone number or linked email. This is separate from your device App Lock passcode.'}
            </Text>

            {checking ? (
              <ActivityIndicator size={24} color={theme.accent} style={{ marginTop: 24 }} />
            ) : needsReauth ? (
              <View style={styles.form}>
                {error ? <Text style={[styles.error, { color: theme.red }]}>{error}</Text> : null}
                <Pressable accessibilityRole="button" disabled={busy} onPress={() => void startReauth('whatsapp')}
                  style={[styles.button, { backgroundColor: theme.accentFill, opacity: busy ? 0.7 : 1 }]}
                >
                  <Text style={[styles.buttonText, { color: theme.onAccent }]}>Verify with WhatsApp code</Text>
                </Pressable>
                <Pressable accessibilityRole="button" disabled={busy} onPress={() => void startReauth('email')}
                  style={[styles.secondaryButton, { borderColor: theme.border, backgroundColor: theme.backgroundElement, opacity: busy ? 0.7 : 1 }]}
                >
                  <Text style={[styles.buttonText, { color: theme.text }]}>Verify with Email code</Text>
                </Pressable>
                <Pressable onPress={() => void skipOrBack()} style={styles.linkBtn}>
                  <Text style={[styles.linkText, { color: theme.blue }]}>Cancel</Text>
                </Pressable>
              </View>
            ) : (
              <View style={styles.form}>
                <Text style={[styles.label, { color: theme.text }]}>New PIN</Text>
                <TextInput
                  accessibilityLabel="New login PIN"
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
                  autoFocus
                  textAlign="center"
                  style={[inputStyle, styles.pinInput]}
                />

                <Text style={[styles.label, { color: theme.text }]}>Confirm PIN</Text>
                <TextInput
                  accessibilityLabel="Confirm login PIN"
                  value={confirmPin}
                  onChangeText={(t) => {
                    setConfirmPin(t.replace(/\D/g, '').slice(0, 8));
                    if (error) setError(null);
                  }}
                  placeholder="••••"
                  placeholderTextColor={theme.textSecondary}
                  keyboardType="number-pad"
                  secureTextEntry
                  maxLength={8}
                  textAlign="center"
                  onSubmitEditing={() => void savePin()}
                  style={[inputStyle, styles.pinInput]}
                />

                {error ? <Text style={[styles.error, { color: theme.red }]}>{error}</Text> : null}

                <Pressable accessibilityRole="button" disabled={busy} onPress={() => void savePin()}
                  style={[styles.button, { backgroundColor: theme.accentFill, opacity: busy ? 0.8 : 1 }]}
                >
                  {busy ? (
                    <ActivityIndicator color={theme.onAccent} />
                  ) : (
                    <Text style={[styles.buttonText, { color: theme.onAccent }]}>Save PIN</Text>
                  )}
                </Pressable>

                <Pressable onPress={() => void skipOrBack()} style={styles.linkBtn}>
                  <Text style={[styles.linkText, { color: theme.blue }]}>
                    {isPendingPinResetSync() ? 'Skip for now' : 'Cancel'}
                  </Text>
                </Pressable>
              </View>
            )}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  center: { flexGrow: 1, justifyContent: 'center', paddingHorizontal: 24, paddingBottom: 40 },
  wrap: { width: '100%', maxWidth: 340, alignSelf: 'center' },
  title: { fontSize: 30, fontWeight: '800', letterSpacing: -0.5, marginBottom: 8 },
  subtitle: { fontSize: 15, lineHeight: 22, marginBottom: 28 },
  form: { width: '100%' },
  label: { fontSize: 14, fontWeight: '600', marginBottom: 8, marginLeft: 4 },
  input: { width: '100%', padding: 16, borderRadius: 12, borderWidth: 1, marginBottom: 14 },
  pinInput: { fontSize: 26, letterSpacing: 10, fontWeight: '700' },
  button: { width: '100%', padding: 16, borderRadius: 12, alignItems: 'center', marginTop: 4 },
  secondaryButton: { width: '100%', padding: 16, borderRadius: 12, borderWidth: 1, alignItems: 'center', marginTop: 12 },
  buttonText: { fontSize: 16, fontWeight: '700' },
  error: { fontSize: 14, fontWeight: '600', textAlign: 'center', marginBottom: 12 },
  linkBtn: { marginTop: 18, padding: 8, alignItems: 'center' },
  linkText: { fontSize: 14, fontWeight: '600' },
});