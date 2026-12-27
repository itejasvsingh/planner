import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Linking, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Text, TextInput } from '@/components/ui/text';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Mail, Plus, RefreshCw } from 'lucide-react-native';

import { useTheme } from '@/hooks/use-theme';
import { Radius } from '@/constants/theme';
import { triggerHaptic } from '@/lib/haptics';
import { connectGmail, gmailBanks, gmailDisconnect, gmailStatus, gmailSyncNow, type GmailStatus, type MailboxStatus, type StatementHintStatus } from '@/lib/gmail-connect';
import StatementPasswords from '@/components/StatementPasswords';
import { gmailStatementHints, gmailSaveStatementHints, gmailClearStatementHints } from '@/lib/gmail-connect';
import BankPicker from '@/components/BankPicker';

const PRIVACY_URL = 'https://alignplanner.vercel.app/privacy';

const OUTCOME: Record<string, { ok: boolean; text: string }> = {
  connected: { ok: true, text: 'Connected. Checking the last 90 days…' },
  missing_scope: { ok: false, text: 'Gmail permission wasn’t granted. Try again and allow read-only access.' },
  expired: { ok: false, text: 'Timed out. Try connecting again.' },
  failed: { ok: false, text: 'Couldn’t connect Gmail.' },
  same_email: { ok: false, text: 'You already track that Gmail. Pick a different one to add a second.' },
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
  /** The mailbox whose Disconnect was tapped once */
  const [removing, setRemoving] = useState<'first' | 'second' | null>(null);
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

  const onConnect = async (second = false) => {
    setBusy('connect');
    setNote(null);
    try {
      const outcome = await connectGmail(second);
      if (outcome === 'connected') {
        triggerHaptic('success');
        setNote(OUTCOME.connected);
        if (!second) setPickingBanks(true);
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

  const onDisconnect = async (which: 'first' | 'second') => {
    if (removing !== which) return setRemoving(which);
    setBusy('disconnect');
    try {
      await gmailDisconnect(which);
      setRemoving(null);
      setPickingBanks(false);
      setNote({ ok: true, text: 'Disconnected.' });
      await load();
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };

  // The list of banks under it: again now, then as the background check gets through the locked ones
  const [listKey, setListKey] = useState(0);
  const listTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => listTimers.current.forEach(clearTimeout), []);
  const updateHints = async (save: () => Promise<StatementHintStatus>, done: string) => {
    setSavingHints(true);
    try {
      setHintStatus(await save());
      setHintName('');
      setHintDob('');
      setHintPan('');
      setNote({ ok: true, text: done });
      listTimers.current.forEach(clearTimeout);
      setListKey((k) => k + 1);
      listTimers.current = [25_000, 60_000].map((ms) => setTimeout(() => setListKey((k) => k + 1), ms));
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message });
    } finally {
      setSavingHints(false);
    }
  };
  const onSaveHints = () =>
    updateHints(() => gmailSaveStatementHints({ fullName: hintName || null, dob: hintDob || null, pan: hintPan || null }), 'Saved. Align is trying your locked statements now. Each bank below shows how it went in about a minute.');
  const onClearHints = () => updateHints(gmailClearStatementHints, 'Removed.');

  const connected = status?.connected ? status : null;

  const mailbox = (which: 'first' | 'second', m: MailboxStatus) => (
    <View key={which} style={{ gap: 2 }}>
      <View style={styles.head}>
        <Mail color={m.status === 'connected' ? c.accent : c.warning} size={20} />
        <Text style={[styles.title, { color: c.text, flex: 1 }]} numberOfLines={1}>{m.email || 'Gmail'}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={`Disconnect ${m.email}`} disabled={busy !== null} hitSlop={10} onPress={() => void onDisconnect(which)}>
          <Text style={{ color: c.expense, fontWeight: '700', fontSize: 14 }}>{removing === which ? (busy === 'disconnect' ? 'Removing…' : 'Tap to confirm') : 'Remove'}</Text>
        </Pressable>
      </View>
      <Text style={[styles.sub, { color: m.status === 'connected' ? c.textSecondary : c.warning }]}>
        {m.status === 'connected' ? `Checked ${ago(m.lastSyncAt)} · ${m.added} added` : 'Google stopped sharing this one. Connect it again.'}
      </Text>
      {m.status !== 'connected' && (
        <Pressable accessibilityRole="button" disabled={busy !== null} hitSlop={8} onPress={() => void onConnect(which === 'second')} style={{ alignSelf: 'flex-start', paddingVertical: 6 }}>
          <Text style={{ color: c.accent, fontWeight: '700', fontSize: 14 }}>Connect again</Text>
        </Pressable>
      )}
    </View>
  );

  return (
    <ScrollView style={{ flex: 1, backgroundColor: c.background }} contentContainerStyle={styles.content}>
      <View style={[styles.card, { backgroundColor: c.backgroundElement, borderColor: c.border }]}>
        {connected ? (
          <>
            {mailbox('first', connected)}
            {connected.second ? mailbox('second', connected.second) : (
              <Pressable accessibilityRole="button" disabled={busy !== null} onPress={() => void onConnect(true)} style={[styles.addSecond, { borderColor: c.border }]}>
                <Plus color={c.accent} size={18} />
                <Text style={{ color: c.accent, fontWeight: '700', fontSize: 15 }}>{busy === 'connect' ? 'Opening Google…' : 'Add another Gmail'}</Text>
              </Pressable>
            )}
          </>
        ) : (
          <>
            <View style={styles.head}>
              <Mail color={c.accent} size={20} />
              <Text style={[styles.title, { color: c.text }]}>Track money from Gmail</Text>
            </View>
            <Text style={[styles.sub, { color: c.textSecondary }]}>Reads only your banks’ emails, every 15 minutes. You can add two Gmail accounts. Emails are not stored.</Text>
          </>
        )}
        {note && (
          <Text style={{ color: note.ok ? c.income : c.warning, fontSize: 13, fontWeight: '600' }}>{note.text}</Text>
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
          <Text style={[styles.title, { color: c.text }]}>Open locked statements for me</Text>
          <Text style={[styles.sub, { color: c.textSecondary }]}>
            {hintStatus.hasHints
              ? `Saved (${[
                  hintStatus.fields.fullName && 'name',
                  hintStatus.fields.dob && 'birth date',
                  hintStatus.fields.pan && 'PAN',
                ]
                  .filter(Boolean)
                  .join(', ')})`
              : 'Banks make the PDF password from your name, birth date, PAN or card number. Save these once and Align works it out. Stored encrypted.'}
          </Text>
          <TextInput
            accessibilityLabel="Full name on statements"
            onChangeText={setHintName}
            placeholder="Name as the bank has it"
            placeholderTextColor={c.textTertiary}
            style={[styles.input, { color: c.text, borderColor: c.border }]}
            value={hintName}
          />
          <TextInput
            accessibilityLabel="Date of birth"
            onChangeText={setHintDob}
            keyboardType="numbers-and-punctuation"
            placeholder="Date of birth (DD/MM/YYYY)"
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
              <Text style={{ color: c.onAccent, fontWeight: '700' }}>{savingHints ? 'Saving…' : 'Save'}</Text>
            </Pressable>
            {hintStatus.hasHints ? (
              <Pressable accessibilityRole="button" disabled={savingHints} onPress={() => void onClearHints()} style={styles.btn}>
                <Text style={{ color: c.textSecondary, fontWeight: '600' }}>Clear</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {connected ? <StatementPasswords refreshKey={listKey} /> : null}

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
  addSecond: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, borderWidth: 1, borderStyle: 'dashed', borderRadius: Radius.md, paddingVertical: 13 },
  content: { width: '100%', maxWidth: 640, alignSelf: 'center', padding: 16, paddingBottom: 88, gap: 14 },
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
