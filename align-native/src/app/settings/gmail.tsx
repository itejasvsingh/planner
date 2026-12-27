import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Linking, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Text, TextInput } from '@/components/ui/text';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Mail, RefreshCw } from 'lucide-react-native';

import { useTheme } from '@/hooks/use-theme';
import { Radius } from '@/constants/theme';
import { triggerHaptic } from '@/lib/haptics';
import { connectGmail, gmailBanks, gmailDisconnect, gmailStatus, gmailSyncNow, type GmailStatus, type StatementHintStatus } from '@/lib/gmail-connect';
import { gmailStatementHints, gmailSaveStatementHints, gmailClearStatementHints } from '@/lib/gmail-connect';
import BankPicker from '@/components/BankPicker';

const PRIVACY_URL = 'https://alignplanner.vercel.app/privacy';

const OUTCOME: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: 'Connected. Checking the last 90 days…' },
  missing_scope: { ok: false, text: 'Gmail permission wasn’t granted. Try again and allow read-only access.' },
  expired: { ok: false, text: 'Timed out. Try connecting again.' },
  failed: { ok: false, text: 'Couldn’t connect Gmail.' },
  cancelled: { ok: false, text: 'Cancelled.' },
};

function ago(ms: number | null) {
  if (!ms) return 'never';
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  return h < 24 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

export default function GmailScreen() {
  const c = useTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ gmail?: string }>();
  const handledParam = useRef<string | null>(null);

  const [status, setStatus] = useState<GmailStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<'connect' | 'sync' | 'disconnect' | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [pickingBanks, setPickingBanks] = useState(false);
  const [hintName, setHintName] = useState('');
  const [hintDob, setHintDob] = useState('');
  const [hintPan, setHintPan] = useState('');
  const [hintStatus, setHintStatus] = useState<StatementHintStatus | null>(null);
  const [savingHints, setSavingHints] = useState(false);
  const [bankSummary, setBankSummary] = useState<string>('All banks');

  const loadBanks = useCallback(async () => {
    try {
      const d = await gmailBanks();
      const names = d.banks.filter((b) => d.selected?.includes(b.id)).map((b) => b.name);
      const all = [...names, ...d.extra];
      setBankSummary(d.selected === null ? 'All banks' : all.length ? all.join(', ') : 'None');
    } catch {
      // keep existing summary
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const s = await gmailStatus();
      setStatus(s);
      if (s?.connected) void loadBanks();
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message });
    } finally {
      setLoading(false);
    }
  }, [loadBanks]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    gmailStatementHints().then(setHintStatus).catch(() => {});
  }, []);

  const syncNow = useCallback(async (quiet = false) => {
    setBusy('sync');
    try {
      await load();
      gmailStatementHints().then(setHintStatus).catch(() => {});
      const r = await gmailSyncNow();
      if (!quiet || r.added || r.status !== 'ok') {
        setNote({
          ok: r.status === 'ok',
          text: r.status === 'ok' ? (r.added ? `Added ${r.added} transaction${r.added === 1 ? '' : 's'}.` : 'Up to date.') : r.message || 'Sync failed.',
        });
      }
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }, [load]);

  const onConnect = async () => {
    setBusy('connect');
    setNote(null);
    try {
      const outcome = await connectGmail();
      if (outcome === 'connected') {
        triggerHaptic('success');
        setNote(OUTCOME.connected);
        setPickingBanks(true);
        await syncNow(true);
      } else if (outcome) {
        setNote(OUTCOME[outcome] || OUTCOME.failed);
      }
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    const g = params.gmail ? String(params.gmail) : '';
    if (!g || handledParam.current === g) return;
    handledParam.current = g;
    router.setParams({ gmail: undefined });
    if (g === 'connected') {
      triggerHaptic('success');
      setNote(OUTCOME.connected);
      setPickingBanks(true);
      void syncNow(true);
    } else {
      setNote(OUTCOME[g] || OUTCOME.failed);
    }
  }, [params.gmail, router, syncNow]);

  const onDisconnect = async () => {
    setBusy('disconnect');
    try {
      await gmailDisconnect();
      setPickingBanks(false);
      setNote({ ok: true, text: 'Disconnected.' });
      await load();
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const updateHints = async (save: () => Promise<StatementHintStatus>, done: string) => {
    setSavingHints(true);
    try {
      setHintStatus(await save());
      setHintName('');
      setHintDob('');
      setHintPan('');
      setNote({ ok: true, text: done });
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message });
    } finally {
      setSavingHints(false);
    }
  };
  const onSaveHints = () =>
    updateHints(() => gmailSaveStatementHints({ fullName: hintName || null, dob: hintDob || null, pan: hintPan || null }), 'Statement hints saved.');
  const onClearHints = () => updateHints(gmailClearStatementHints, 'Statement hints removed.');

  const connected = status?.connected ? status : null;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: c.background }} contentContainerStyle={styles.content}>
      <View style={[styles.card, { backgroundColor: c.backgroundElement, borderColor: c.border }]}>
        <View style={styles.head}>
          <Mail color={c.accent} size={20} />
          <Text style={[styles.title, { color: c.text }]}>{connected ? connected.email || 'Gmail connected' : 'Gmail auto-import'}</Text>
        </View>
        <Text style={[styles.sub, { color: c.textSecondary }]}>
          {connected
            ? `Last sync: ${ago(connected.lastSyncAt)} · ${connected.added} added`
            : 'Read-only bank alerts every 15 min. Emails are not stored.'}
        </Text>

        {note && (
          <Text style={{ color: note.ok ? c.income : c.warning, fontSize: 13, fontWeight: '600' }}>{note.text}</Text>
        )}

      {hintStatus?.lastGeneratorRun && (
        <Text style={{ color: c.textTertiary, fontSize: 12, marginTop: 8 }}>
          Generator: tried {hintStatus.lastGeneratorRun.triedCount} hints{" "}
          {hintStatus.lastGeneratorRun.result === 'unlocked' && <Text style={{ color: c.income }}>unlocked</Text>}
          {hintStatus.lastGeneratorRun.result === 'missed' && <Text style={{ color: c.warning }}>missed</Text>}
          {hintStatus.lastGeneratorRun.result === 'not_needed' && <Text style={{ color: c.textSecondary }}>not needed</Text>}
          {hintStatus.lastGeneratorRun.at && <Text style={{ fontSize: 11 }}>at {new Date(hintStatus.lastGeneratorRun.at).toLocaleDateString()}</Text>}
        </Text>
      )}

        {loading && !status ? (
          <ActivityIndicator color={c.accent} />
        ) : connected ? (
          <>
            <Pressable onPress={() => setPickingBanks((v) => !v)} style={[styles.row, { borderColor: c.border }]}>
              <Text style={{ color: c.textSecondary, fontSize: 14 }}>Banks</Text>
              <Text style={{ color: c.accent, fontWeight: '600', fontSize: 14 }}>{bankSummary} · {pickingBanks ? 'Done' : 'Edit'}</Text>
            </Pressable>
            {pickingBanks && <BankPicker autoDetect={false} onSaved={() => { setPickingBanks(false); void syncNow(true); }} />}

            <View style={styles.actions}>
              <Pressable disabled={busy !== null} onPress={() => void syncNow()} style={[styles.btn, { backgroundColor: c.accentFill, flex: 1 }]}>
                {busy === 'sync' ? <ActivityIndicator color={c.onAccent} /> : <RefreshCw color={c.onAccent} size={16} />}
                <Text style={{ color: c.onAccent, fontWeight: '700' }}>Sync now</Text>
              </Pressable>
              <Pressable disabled={busy !== null} onPress={() => void onDisconnect()} style={[styles.btn, { backgroundColor: c.backgroundMuted }]}>
                <Text style={{ color: c.expense, fontWeight: '700' }}>{busy === 'disconnect' ? '…' : 'Disconnect'}</Text>
              </Pressable>
            </View>
          </>
        ) : (
          <Pressable disabled={busy !== null} onPress={() => void onConnect()} style={[styles.btn, { backgroundColor: c.accentFill }]}>
            {busy === 'connect' ? <ActivityIndicator color={c.onAccent} /> : null}
            <Text style={{ color: c.onAccent, fontWeight: '700', fontSize: 15 }}>Connect Gmail</Text>
          </Pressable>
        )}
      </View>

      {connected && hintStatus ? (
        <View style={[styles.card, { backgroundColor: c.backgroundElement, borderColor: c.border }]}>
          <Text style={[styles.title, { color: c.text }]}>Statement password hints</Text>
          <Text style={[styles.sub, { color: c.textSecondary }]}>
            {hintStatus.hasHints
              ? `Saved (${[
                  hintStatus.fields.fullName && 'Name',
                  hintStatus.fields.dob && 'DOB',
                  hintStatus.fields.pan && 'PAN',
                ]
                  .filter(Boolean)
                  .join(', ')})`
              : 'Optional sealed details used only on locked PDFs before manual entry.'}
          </Text>
          <TextInput
            accessibilityLabel="Full name on statements"
            onChangeText={setHintName}
            placeholder="Full name on statements"
            placeholderTextColor={c.textTertiary}
            style={[styles.input, { color: c.text, borderColor: c.border }]}
            value={hintName}
          />
          <TextInput
            accessibilityLabel="Date of birth"
            onChangeText={setHintDob}
            placeholder="DOB (DD/MM/YYYY or YYYY-MM-DD)"
            placeholderTextColor={c.textTertiary}
            style={[styles.input, { color: c.text, borderColor: c.border }]}
            value={hintDob}
          />
          <TextInput
            accessibilityLabel="PAN"
            autoCapitalize="characters"
            onChangeText={setHintPan}
            placeholder="PAN (optional)"
            placeholderTextColor={c.textTertiary}
            style={[styles.input, { color: c.text, borderColor: c.border }]}
            value={hintPan}
          />
          <View style={styles.actions}>
            <Pressable accessibilityRole="button" disabled={savingHints} onPress={() => void onSaveHints()} style={[styles.btn, { backgroundColor: c.accentFill }]}>
              <Text style={{ color: c.onAccent, fontWeight: '700' }}>{savingHints ? 'Saving…' : 'Save hints'}</Text>
            </Pressable>
            {hintStatus.hasHints ? (
              <Pressable accessibilityRole="button" disabled={savingHints} onPress={() => void onClearHints()} style={styles.btn}>
                <Text style={{ color: c.textSecondary, fontWeight: '600' }}>Clear</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      <View style={styles.links}>
        <Pressable onPress={() => router.push('/settings/email')}>
          <Text style={{ color: c.accent, fontSize: 13, fontWeight: '600' }}>Use Apps Script instead</Text>
        </Pressable>
        <Pressable onPress={() => void (Platform.OS === 'web' ? Linking.openURL('/privacy') : Linking.openURL(PRIVACY_URL))}>
          <Text style={{ color: c.textTertiary, fontSize: 13 }}>Privacy</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { width: '100%', maxWidth: 640, alignSelf: 'center', padding: 16, gap: 14 },
  card: { borderRadius: Radius.lg, borderWidth: StyleSheet.hairlineWidth, padding: 16, gap: 12 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  title: { fontSize: 18, fontWeight: '700' },
  sub: { fontSize: 13, lineHeight: 18 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 10, borderTopWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth },
  actions: { flexDirection: 'row', gap: 10 },
  btn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 12, paddingHorizontal: 16, borderRadius: Radius.md },
  links: { flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 4 },
  input: { height: 48, borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, fontSize: 16 },
});
