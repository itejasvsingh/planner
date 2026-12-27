import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Modal, ScrollView, StyleSheet, Switch, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Check, ChevronLeft, Copy, Download } from 'lucide-react-native';
import { Text, TextInput } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { Radius, Shadow } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { changeAccount } from '@/lib/cards-store';
import { transactionsForAccount } from '@/lib/account-balances';
import { downloadStatement } from '@/lib/account-statement';
import { formatDateKey } from '@/lib/dates';
import { summarizeStatement } from '@/lib/statement-summary';
import { inr, shortDay } from '@/lib/card-format';
import type { AccountBalance } from '@/lib/gmail-connect';
import BalanceTrend from './BalanceTrend';

const FIELDS = [['Account number', 'accountNumber'], ['IFSC', 'ifsc'], ['SWIFT / BIC', 'swift'], ['Account holder', 'holder']] as const;
const PAGE = 15;

/** One bank account: its live balance and trend, this month in and out, its transactions, and bank details to copy. */
export default function AccountSheet({ phone, account, items, onClose, onEditTransaction }: {
  phone: string | null;
  /** null = closed */
  account: AccountBalance | null;
  items: any[];
  onClose: () => void;
  onEditTransaction: (item: any) => void;
}) {
  const c = useTheme();
  const insets = useSafeAreaInsets();
  const [limit, setLimit] = useState(PAGE);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ accountNumber: '', ifsc: '', swift: '', holder: '' });
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const id = account?.id;
  useEffect(() => { setLimit(PAGE); setEditing(false); setError(''); setCopied(''); }, [id]);

  if (!account) return null;
  const a = account;
  const txns = transactionsForAccount(a, items) as any[];
  const now = new Date();
  const month = a.last4 ? summarizeStatement(items, {
    id: 'month', bankId: a.bankId, bankName: a.bankName, kind: 'account', last4: a.last4, state: 'ok', at: 0,
    from: formatDateKey(new Date(now.getFullYear(), now.getMonth(), 1)), to: formatDateKey(now),
  }) : null;
  const details = FIELDS.map(([label, key]) => [label, a[key]] as const).filter(([, v]) => !!v) as [string, string][];

  const copy = async (label: string, value: string) => {
    await Clipboard.setStringAsync(value);
    setCopied(label);
    setTimeout(() => setCopied(''), 1500);
  };
  const save = async () => {
    setError('');
    try {
      await changeAccount(phone, a.id, {
        accountNumber: form.accountNumber.trim() || null, ifsc: form.ifsc.trim() || null, swift: form.swift.trim() || null, holder: form.holder.trim() || null,
      });
      setEditing(false);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const card = [styles.card, { backgroundColor: c.backgroundElement, borderColor: c.border }, Shadow.card];

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1, backgroundColor: c.background, paddingTop: insets.top }}>
        <Pressable accessibilityRole="button" accessibilityLabel="Back to accounts" onPress={onClose} hitSlop={8} style={styles.back}>
          <ChevronLeft color={c.accent} size={24} />
          <Text style={{ color: c.accent, fontSize: 16, fontWeight: '600' }}>Accounts</Text>
        </Pressable>
        <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 32 + insets.bottom, gap: 14, width: '100%', maxWidth: 720, alignSelf: 'center' }} keyboardShouldPersistTaps="handled">
          <View>
            <Text style={{ color: c.textSecondary, fontSize: 15, fontWeight: '600' }}>{a.bankName}{a.last4 ? ` ••${a.last4}` : ''}</Text>
            <Text style={{ color: c.text, fontSize: 32, fontWeight: '800', fontVariant: ['tabular-nums'] }}>{inr(a.balance)}</Text>
          </View>
          <BalanceTrend history={a.history} />

          {month && (month.spent > 0 || month.received > 0 || month.transfers > 0) && (
            <View style={card}>
              <Text style={[styles.title, { color: c.text }]}>This month</Text>
              <View style={styles.line}>
                <Text style={{ color: c.textSecondary, fontSize: 14, flex: 1 }}>In</Text>
                <Text style={[styles.num, { color: c.income }]}>{inr(month.received)}</Text>
              </View>
              <View style={styles.line}>
                <Text style={{ color: c.textSecondary, fontSize: 14, flex: 1 }}>Out{month.transfers > 0 ? `, with ${inr(month.transfers)} transfers` : ''}</Text>
                <Text style={[styles.num, { color: c.text }]}>{inr(Math.round((month.spent + month.transfers + month.fees) * 100) / 100)}</Text>
              </View>
            </View>
          )}

          <View style={card}>
            <Text style={[styles.title, { color: c.text }]}>{txns.length ? 'Transactions' : 'No transactions yet'}</Text>
            {txns.slice(0, limit).map(t => {
              const isIn = t.type === 'income' || t.type === 'deposit';
              return (
                <Pressable key={t.id} accessibilityRole="button" accessibilityLabel={`Edit ${t.title || 'transaction'}`} onPress={() => onEditTransaction(t)} style={[styles.line, { minHeight: 40 }]}>
                  <Text style={{ color: c.textTertiary, fontSize: 13, width: 50 }}>{t.date ? shortDay(t.date) : ''}</Text>
                  <Text numberOfLines={1} style={{ color: c.text, fontSize: 15, flex: 1 }}>{t.title || (isIn ? 'Income' : 'Payment')}</Text>
                  <Text style={[styles.num, { color: isIn ? c.income : c.text }]}>{isIn ? '+' : '−'}{inr(Number(t.amount) || 0)}</Text>
                </Pressable>
              );
            })}
            {txns.length > limit && (
              <Pressable accessibilityRole="button" onPress={() => setLimit(limit + 30)} hitSlop={8} style={{ alignSelf: 'center', paddingVertical: 6 }}>
                <Text style={{ color: c.accent, fontWeight: '700', fontSize: 14 }}>Show more</Text>
              </Pressable>
            )}
          </View>

          <View style={card}>
            <View style={styles.line}>
              <Text style={[styles.title, { color: c.text, flex: 1, marginBottom: 0 }]}>Bank details</Text>
              {!editing && (
                <Pressable accessibilityRole="button" hitSlop={10} onPress={() => {
                  setForm({ accountNumber: a.accountNumber || '', ifsc: a.ifsc || '', swift: a.swift || '', holder: a.holder || '' });
                  setEditing(true);
                }}>
                  <Text style={{ color: c.accent, fontWeight: '700', fontSize: 14 }}>{details.length ? 'Edit' : 'Add'}</Text>
                </Pressable>
              )}
            </View>
            {editing ? (
              <View style={{ gap: 10, marginTop: 6 }}>
                {FIELDS.map(([label, key]) => (
                  <TextInput key={key} accessibilityLabel={label} placeholder={label} placeholderTextColor={c.textTertiary} value={form[key]} onChangeText={v => setForm({ ...form, [key]: v })}
                    keyboardType={key === 'accountNumber' ? 'number-pad' : 'default'} autoCapitalize={key === 'holder' ? 'words' : 'characters'} autoCorrect={false}
                    style={[styles.input, { backgroundColor: c.background, borderColor: c.border, color: c.text }]} />
                ))}
                {!!error && <Text accessibilityRole="alert" style={{ color: c.expense, fontSize: 13 }}>{error}</Text>}
                <View style={{ flexDirection: 'row', gap: 10 }}>
                  <Pressable accessibilityRole="button" onPress={() => setEditing(false)} style={[styles.btn, { flex: 1, backgroundColor: c.backgroundMuted }]}>
                    <Text style={{ color: c.textSecondary, fontWeight: '700' }}>Cancel</Text>
                  </Pressable>
                  <Pressable accessibilityRole="button" onPress={() => void save()} style={[styles.btn, { flex: 2, backgroundColor: c.accentFill }]}>
                    <Text style={{ color: c.onAccent, fontWeight: '700' }}>Save</Text>
                  </Pressable>
                </View>
              </View>
            ) : details.length ? (
              <>
                {details.map(([label, value]) => (
                  <Pressable key={label} accessibilityRole="button" accessibilityLabel={`Copy ${label}`} onPress={() => void copy(label, value)} style={[styles.line, { minHeight: 44 }]}>
                    <Text style={{ color: c.textTertiary, fontSize: 13, width: 112 }}>{label}</Text>
                    <Text style={{ color: c.text, fontSize: 15, fontWeight: '600', flex: 1 }} numberOfLines={1}>{value}</Text>
                    {copied === label ? <Check color={c.income} size={16} /> : <Copy color={c.textTertiary} size={16} />}
                  </Pressable>
                ))}
                <Pressable accessibilityRole="button" onPress={() => void copy('all', [a.bankName, ...details.map(([l, v]) => `${l}: ${v}`)].join('\n'))} hitSlop={8} style={{ alignSelf: 'center', paddingVertical: 6 }}>
                  <Text style={{ color: c.accent, fontWeight: '700', fontSize: 14 }}>{copied === 'all' ? 'Copied' : 'Copy all'}</Text>
                </Pressable>
              </>
            ) : (
              <Text style={{ color: c.textSecondary, fontSize: 14, marginTop: 2 }}>Save your account number and IFSC to copy them when you need them.</Text>
            )}
          </View>

          <View style={[card, styles.line]}>
            <Text style={{ color: c.text, fontSize: 15, flex: 1 }}>Count in my bank total</Text>
            <Switch accessibilityLabel="Count in my bank total" value={!a.excluded} trackColor={{ false: c.backgroundMuted, true: c.accentFill }}
              onValueChange={v => { changeAccount(phone, a.id, { excluded: !v }).catch(e => setError((e as Error).message)); }} />
          </View>
          {txns.length > 0 && (
            <Pressable accessibilityRole="button" onPress={() => void downloadStatement(a, txns)} style={[styles.btn, styles.line, { justifyContent: 'center', backgroundColor: c.backgroundElement, borderWidth: 1, borderColor: c.border }]}>
              <Download color={c.accent} size={17} />
              <Text style={{ color: c.accent, fontWeight: '700' }}>Download as a spreadsheet</Text>
            </Pressable>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  back: { flexDirection: 'row', alignItems: 'center', gap: 2, paddingHorizontal: 12, paddingVertical: 12, alignSelf: 'flex-start' },
  card: { borderWidth: 1, borderRadius: Radius.lg, padding: 14, gap: 4 },
  title: { fontSize: 15, fontWeight: '700', marginBottom: 4 },
  line: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  num: { fontSize: 15, fontWeight: '700', fontVariant: ['tabular-nums'] },
  input: { borderWidth: 1, borderRadius: Radius.md, paddingHorizontal: 12, paddingVertical: 11, fontSize: 16 },
  btn: { paddingVertical: 13, borderRadius: Radius.md, alignItems: 'center' },
});
