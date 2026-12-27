import { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Text, TextInput } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { Radius } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { refreshCards } from '@/lib/cards-store';
import { setAccountBalance } from '@/lib/gmail-connect';

/** Accounts seen in your transactions whose alerts never quote a balance (slice's, for one): type it once, then it stays live. */
export default function MissingBalances({ phone, items, known }: { phone: string | null; items: any[]; /** Last digits of accounts that have a balance */ known: (string | null | undefined)[] }) {
  const c = useTheme();
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const missing = useMemo(() => {
    const seen = new Map<string, { last4: string; bankId: string; bankName: string }>();
    for (const t of items) {
      if (!t.accountLast4 || known.includes(t.accountLast4) || !['expense', 'income', 'deposit', 'transfer'].includes(t.type)) continue;
      if (!seen.has(t.accountLast4) || t.bankName) seen.set(t.accountLast4, { last4: t.accountLast4, bankId: t.bankId || 'bank', bankName: t.bankName || 'Bank account' });
    }
    return [...seen.values()];
  }, [items, known]);
  if (!missing.length) return null;

  const amount = (last4: string) => parseFloat((values[last4] || '').replace(/,/g, ''));
  const save = async (m: { last4: string; bankId: string }) => {
    setBusy(m.last4);
    setError('');
    try {
      await setAccountBalance(m.bankId, m.last4, amount(m.last4));
      await refreshCards(phone);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={[styles.box, { backgroundColor: c.backgroundElement, borderColor: c.border }]}>
      <Text style={{ color: c.text, fontSize: 15, fontWeight: '700' }}>Add a balance</Text>
      <Text style={{ color: c.textSecondary, fontSize: 13, lineHeight: 19 }}>These banks don’t say your balance in their messages. Type it once and Align keeps it up to date.</Text>
      {missing.map(m => {
        const ok = amount(m.last4) >= 0;
        return (
          <View key={m.last4} style={{ gap: 6, marginTop: 4 }}>
            <Text style={{ color: c.text, fontSize: 14, fontWeight: '600' }}>{m.bankName} ••{m.last4}</Text>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <TextInput accessibilityLabel={`Current balance of ${m.bankName} ${m.last4}`} placeholder="e.g. 12500" placeholderTextColor={c.textTertiary} keyboardType="decimal-pad"
                value={values[m.last4] || ''} onChangeText={v => setValues({ ...values, [m.last4]: v })}
                style={[styles.input, { backgroundColor: c.background, borderColor: c.border, color: c.text }]} />
              <Pressable accessibilityRole="button" disabled={!ok || busy === m.last4} onPress={() => void save(m)} style={[styles.save, { backgroundColor: ok ? c.accentFill : c.backgroundMuted }]}>
                <Text style={{ color: ok ? c.onAccent : c.textTertiary, fontWeight: '700' }}>{busy === m.last4 ? 'Saving…' : 'Save'}</Text>
              </Pressable>
            </View>
          </View>
        );
      })}
      {!!error && <Text accessibilityRole="alert" style={{ color: c.expense, fontSize: 13 }}>{error}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderWidth: 1, borderRadius: Radius.lg, padding: 14, gap: 6, marginTop: 12 },
  input: { flex: 1, borderWidth: 1, borderRadius: Radius.md, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16 },
  save: { paddingHorizontal: 18, justifyContent: 'center', borderRadius: Radius.md },
});
