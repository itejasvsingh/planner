import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, View } from 'react-native';
import { Text } from '@/components/ui/text';
import { useFocusEffect, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { doc, onSnapshot } from 'firebase/firestore';
import { MapPin, Tags } from 'lucide-react-native';
import { Bell, ChevronRight, CreditCard, FileUp, LogOut, Mail, MessageCircle, MessageSquareText, Moon, Shield, Sun, TrendingUp, UserRound } from 'lucide-react-native';

import { useTheme } from '@/hooks/use-theme';
import { useThemeMode } from '@/lib/theme-context';
import { tintColors, type TintKey } from '@/lib/categories';
import { usePhone } from '@/lib/phone-context';
import { useNeedsEmail } from '@/lib/linked-email';
import { triggerHaptic } from '@/lib/haptics';
import { db } from '@/lib/firebase';
import { setAutoPin, useAutoPin } from '@/lib/places-store';
import { setShowInvest, setShowLabels, setShowWallet, useShowInvest, useShowLabels, useShowWallet } from '@/lib/display-prefs';
import { isSecurityEnabled } from '@/lib/auth';
import { Radius } from '@/constants/theme';

function format12Hour(timeStr: string) {
  if (!timeStr) return '';
  const [hStr, mStr = '00'] = timeStr.split(':');
  const h = parseInt(hStr, 10);
  return `${h % 12 || 12}:${mStr.padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

type Theme = ReturnType<typeof useTheme>;

/** Flat group of rows matching the design. */
function Group({ title, footer, children, c }: { title?: string; footer?: string; children: ReactNode; c: Theme }) {
  return (
    <View style={styles.groupWrap}>
      {!!title && <Text style={[styles.groupTitle, { color: c.textTertiary, marginLeft: 20 }]}>{title}</Text>}
      <View style={[styles.group, { backgroundColor: c.backgroundElement, borderColor: c.border }]}>{children}</View>
      {!!footer && <Text style={[styles.groupFooter, { color: c.textTertiary, marginLeft: 20 }]}>{footer}</Text>}
    </View>
  );
}

/** One settings row: colored icon tile, label (+ optional subtitle), trailing value/switch/chevron. */
function Row({
  c, icon, tint = 'gray', label, subtitle, value, onPress, trailing, last, destructive,
}: {
  c: Theme;
  icon: ReactNode;
  /** Soft colored tile behind the icon. */
  tint?: TintKey;
  label: string;
  subtitle?: string;
  value?: string;
  onPress?: () => void;
  trailing?: ReactNode;
  last?: boolean;
  destructive?: boolean;
}) {
  const content = (pressed: boolean) => (
    <View style={[styles.row, pressed && { backgroundColor: c.backgroundMuted }]}>
      <View style={{ marginLeft: 20, marginRight: 16 }}>{icon}</View>
      <View style={[styles.rowBody, !last && { borderBottomColor: c.border, borderBottomWidth: StyleSheet.hairlineWidth }]}>
        <View style={{ flex: 1 }}>
          <Text style={[styles.rowLabel, { color: destructive ? c.red : c.text }]} numberOfLines={1}>{label}</Text>
          {!!subtitle && <Text style={[styles.rowSubtitle, { color: c.textSecondary }]} numberOfLines={2}>{subtitle}</Text>}
        </View>
        {!!value && <Text style={[styles.rowValue, { color: c.textSecondary }]}>{value}</Text>}
        {trailing ?? (onPress && !destructive ? <ChevronRight color={c.textTertiary} size={18} /> : null)}
      </View>
    </View>
  );
  if (!onPress) return content(false);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={() => { triggerHaptic('light'); onPress(); }}>
      {({ pressed }) => content(pressed)}
    </Pressable>
  );
}

export default function SettingsScreen() {
  const autoPinOn = useAutoPin();
  const showLabelsOn = useShowLabels();
  const showWalletOn = useShowWallet();
  const showInvestOn = useShowInvest();
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { phone, firebaseUser, logout } = usePhone();
  const { mode: themeMode, scheme, setMode } = useThemeMode();

  const [securityActive, setSecurityActive] = useState(false);
  const [dailySummaryEnabled, setDailySummaryEnabled] = useState(false);
  const [dailySummaryTime, setDailySummaryTime] = useState('22:00');


  // Re-read device state each time the screen is shown (e.g. coming back from Security)
  useFocusEffect(useCallback(() => {
    isSecurityEnabled().then(setSecurityActive);
  }, []));

  useEffect(() => {
    if (!phone) return;
    return onSnapshot(
      doc(db, 'planner_settings', `preferences_${phone}`),
      (d) => {
        const data = d.data();
        if (!data) return;
        if (typeof data.dailySummaryEnabled === 'boolean') setDailySummaryEnabled(data.dailySummaryEnabled);
        if (data.dailySummaryTime) setDailySummaryTime(data.dailySummaryTime);
      },
      (err) => console.warn('Settings preferences notice:', err),
    );
  }, [phone]);

  const cycleTheme = () => setMode(themeMode === 'system' ? 'light' : themeMode === 'light' ? 'dark' : 'system');

  const needsEmail = useNeedsEmail(phone);
  const [leaving, setLeaving] = useState<'ask' | 'busy' | null>(null);
  const signOut = async () => {
    setLeaving('busy');
    await logout();
    router.replace('/login');
  };

  // Signed in with an emailed code: the account carries the email, and its "number" is a stand-in nobody should see
  const [loginEmail, setLoginEmail] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    firebaseUser?.getIdTokenResult().then(r => { if (live) setLoginEmail(typeof r.claims.loginEmail === 'string' ? r.claims.loginEmail : null); }).catch(() => {});
    return () => { live = false; };
  }, [firebaseUser]);

  const maskedPhone = phone ? (phone.length > 10 ? `+${phone.slice(0, phone.length - 10)} ` : '') + `******${phone.slice(-4)}` : '';
  const name = loginEmail || firebaseUser?.displayName || firebaseUser?.email || maskedPhone || 'Personal Workspace';
  const initial = (loginEmail || firebaseUser?.displayName || firebaseUser?.email || '').trim().charAt(0).toUpperCase();
  const switchTrack = { false: c.backgroundMuted, true: c.income };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: c.background }}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 32 }]}
    >
      <Group c={c}>
        <Row c={c} icon={<UserRound color={c.textSecondary} size={20} />} label={name} subtitle={needsEmail ? 'Add your email so you can sign in again' : 'Email, WhatsApp number and PIN'} onPress={() => router.push('/settings/link' as any)} last />
      </Group>

      <Group c={c} title="Add money automatically">
        <Row c={c} tint="blue" icon={<MessageSquareText color={tintColors('blue', c.isDark).fg} size={18} />} label="Bank SMS" subtitle="Payments from bank messages" onPress={() => router.push('/settings/sms')} />
        <Row c={c} tint="orange" icon={<Mail color={tintColors('orange', c.isDark).fg} size={18} />} label="Gmail" subtitle="Bank emails, statements and passwords" onPress={() => router.push('/settings/gmail')} />
        <Row c={c} tint="teal" icon={<FileUp color={tintColors('teal', c.isDark).fg} size={18} />} label="Import a statement" subtitle="From a PDF or spreadsheet" onPress={() => router.push('/settings/import')} last />
      </Group>

      <Group c={c} title="Reminders">
        <Row c={c} tint="red" icon={<Bell color={tintColors('red', c.isDark).fg} size={18} />} label="Notifications" subtitle="Task reminders, unfinished tasks" onPress={() => router.push('/settings/notifications')} />
        <Row c={c} tint="green" icon={<MessageCircle color={tintColors('green', c.isDark).fg} size={18} />} label="WhatsApp"
          subtitle={dailySummaryEnabled ? `Daily summary at ${format12Hour(dailySummaryTime)}` : 'Daily summary is off'}
          onPress={() => router.push('/settings/whatsapp')} last />
      </Group>

      <Group c={c} title="Display">
        <Row c={c} tint="violet" icon={scheme === 'dark' ? <Moon color={tintColors('violet', c.isDark).fg} size={18} /> : <Sun color={tintColors('violet', c.isDark).fg} size={18} />}
          label="Theme" value={themeMode === 'system' ? 'Same as phone' : themeMode === 'light' ? 'Light' : 'Dark'} onPress={cycleTheme} />
        <Row c={c} tint="teal" icon={<CreditCard color={tintColors('teal', c.isDark).fg} size={18} />} label="Wallet tab" trailing={<Switch value={showWalletOn} onValueChange={v => void setShowWallet(v)} trackColor={switchTrack} ios_backgroundColor={c.backgroundMuted} />} />
        <Row c={c} tint="blue" icon={<TrendingUp color={tintColors('blue', c.isDark).fg} size={18} />} label="Invest tab" trailing={<Switch value={showInvestOn} onValueChange={v => void setShowInvest(v)} trackColor={switchTrack} ios_backgroundColor={c.backgroundMuted} />} />
        <Row c={c} tint="green" icon={<Tags color={tintColors('green', c.isDark).fg} size={18} />} label="Details on transactions" subtitle="Card, place, notes and tags in the list" trailing={<Switch value={showLabelsOn} onValueChange={v => void setShowLabels(v)} trackColor={switchTrack} ios_backgroundColor={c.backgroundMuted} />} last />
      </Group>

      <Group c={c} title="Privacy">
        <Row c={c} tint="gray" icon={<Shield color={tintColors('gray', c.isDark).fg} size={18} />} label="App lock" subtitle="Fingerprint, face or a PIN" value={securityActive ? 'On' : 'Off'} onPress={() => router.push('/settings/security')} />
        <Row c={c} tint="blue" icon={<MapPin color={tintColors('blue', c.isDark).fg} size={18} />} label="Save where I spend" subtitle="Pins new expenses to your location" trailing={<Switch value={autoPinOn} onValueChange={v => void setAutoPin(v)} trackColor={switchTrack} ios_backgroundColor={c.backgroundMuted} />} />
        <Row c={c} tint="gray" icon={<FileUp color={tintColors('gray', c.isDark).fg} size={18} />} label="Your data" subtitle="Download a copy or delete your account" onPress={() => router.push('/settings/data' as any)} last />
      </Group>

      {leaving ? (
        <View style={[styles.group, { backgroundColor: c.backgroundElement, borderColor: c.border, padding: 16, gap: 14 }]}>
          <Text style={{ color: c.text, fontSize: 16, fontWeight: '700' }}>{needsEmail ? 'Add your email first' : 'Log out?'}</Text>
          <Text style={{ color: c.textSecondary, fontSize: 14, lineHeight: 20 }}>
            {needsEmail
              ? 'Email is the only way to sign in now. Without one you couldn’t get back into this account.'
              : 'Bank SMS, reminders and the app lock are switched off on this phone. Your data stays in your account.'}
          </Text>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Pressable accessibilityRole="button" disabled={leaving === 'busy'} onPress={() => setLeaving(null)} style={[styles.choice, { backgroundColor: c.backgroundMuted }]}>
              <Text style={{ color: c.text, fontWeight: '700' }}>Cancel</Text>
            </Pressable>
            {needsEmail ? (
              <Pressable accessibilityRole="button" onPress={() => { setLeaving(null); router.push('/settings/link' as any); }} style={[styles.choice, { backgroundColor: c.accentFill }]}>
                <Text style={{ color: c.onAccent, fontWeight: '700' }}>Add email</Text>
              </Pressable>
            ) : (
              <Pressable accessibilityRole="button" disabled={leaving === 'busy'} onPress={() => void signOut()} style={[styles.choice, { backgroundColor: c.expenseFill }]}>
                <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>{leaving === 'busy' ? 'Logging out…' : 'Log out'}</Text>
              </Pressable>
            )}
          </View>
        </View>
      ) : (
        <Group c={c}>
          <Row c={c} tint="red" icon={<LogOut color={c.red} size={17} />} label="Log out" onPress={() => setLeaving('ask')} destructive last />
        </Group>
      )}


    </ScrollView>

  );
}

const styles = StyleSheet.create({
  choice: { flex: 1, alignItems: 'center', paddingVertical: 13, borderRadius: Radius.md },
  content: { width: '100%', maxWidth: 720, alignSelf: 'center', paddingHorizontal: 16, paddingTop: 12 },
  groupWrap: { marginBottom: 24 },
  groupTitle: { fontSize: 13, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.4, marginLeft: 16, marginBottom: 7 },
  groupFooter: { fontSize: 13, marginHorizontal: 16, marginTop: 7 },
  group: { borderRadius: Radius.md + 2, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', paddingLeft: 14 },
  iconTile: { width: 30, height: 30, borderRadius: 8, alignItems: 'center', justifyContent: 'center', marginRight: 14 },
  rowBody: { flex: 1, flexDirection: 'row', alignItems: 'center', minHeight: 50, paddingVertical: 10, paddingRight: 14, gap: 8 },
  rowLabel: { fontSize: 16, fontWeight: '500' },
  rowSubtitle: { fontSize: 13, marginTop: 2 },
  rowValue: { fontSize: 16 },
  profile: { flexDirection: 'row', alignItems: 'center', gap: 14, padding: 16 },
  avatar: { width: 56, height: 56, borderRadius: 28, alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontSize: 24, fontWeight: '700' },
  profileName: { fontSize: 19, fontWeight: '700', marginBottom: 3 },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  statusDot: { width: 8, height: 8, borderRadius: 4 },
  googleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, paddingVertical: 14, borderTopWidth: StyleSheet.hairlineWidth },
  googleG: { fontSize: 16, fontWeight: '800', color: '#4285F4' },
});
