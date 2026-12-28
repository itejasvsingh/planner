import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { Mail, MessageSquare } from 'lucide-react-native';
import { Text } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { Radius } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { whenSignedIn } from '@/lib/firebase';
import { inr } from '@/lib/card-format';
import { addSkippedMessage, messageLog, type LoggedMessage } from '@/lib/account-data';

type Filter = 'all' | 'sms' | 'gmail' | 'ad';
const FILTERS: [Filter, string][] = [['all', 'All'], ['sms', 'SMS'], ['gmail', 'Gmail'], ['ad', 'Ads skipped']];
const PAGE = 30;

const when = (ms: number) => {
  const d = new Date(ms);
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
};

/**
 * SMS & Gmail log: each money message of the last 30 days and what Align did with it. Tap one to correct it: remove
 * something that wasn't a payment, or add a payment that was skipped as an ad.
 */
export default function MessageLog({ items, onRemove, onSeparate }: {
  /** Your transactions, to tell whether a logged one is still counted */
  items: { id: string; title?: string; bankMatch?: { id: string } | null }[];
  onRemove: (itemId: string) => Promise<unknown> | void;
  /** The payment and the entry you typed for it are two after all */
  onSeparate: (typedId: string) => Promise<unknown> | void;
}) {
  const c = useTheme();
  const [log, setLog] = useState<LoggedMessage[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const [open, setOpen] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  const load = useCallback(() => {
    setFailed(false);
    messageLog().then(setLog).catch(() => setFailed(true));
  }, []);
  useEffect(() => whenSignedIn(() => { load(); }), [load]);

  const counted = useMemo(() => new Set(items.map(i => i.id)), [items]);
  // Payments you had typed yourself: counted under your own entry
  const typedFor = useMemo(() => new Map(items.filter(i => i.bankMatch).map(i => [i.bankMatch!.id, i])), [items]);
  const shown = useMemo(() => (log || []).filter(m =>
    filter === 'all' || (filter === 'ad' ? m.outcome === 'ad' : filter === 'sms' ? m.source === 'sms' : m.source !== 'sms')), [log, filter]);

  const remove = async (m: LoggedMessage) => {
    setOpen(null);
    await onRemove(m.itemId);
    setNote(`Removed ${m.merchant}, ${inr(m.amount)}. It won’t be added again.`);
  };
  const add = async (m: LoggedMessage) => {
    setBusy(true);
    try {
      const outcome = await addSkippedMessage(m.id);
      setNote(outcome === 'added' ? `Added ${m.merchant}, ${inr(m.amount)}.` : 'That payment was already recorded or removed by you earlier.');
      setOpen(null);
      load();
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (failed) {
    return (
      <View style={styles.empty}>
        <Text style={{ color: c.textSecondary, fontSize: 14, textAlign: 'center' }}>Couldn’t load the log.</Text>
        <Pressable accessibilityRole="button" onPress={load} hitSlop={8}><Text style={{ color: c.accent, fontWeight: '700', fontSize: 14 }}>Try again</Text></Pressable>
      </View>
    );
  }
  if (!log) return <ActivityIndicator color={c.accent} style={{ marginTop: 32 }} />;

  return (
    <View style={{ gap: 12, marginTop: 16 }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {FILTERS.map(([key, label]) => {
          const on = filter === key;
          return (
            <Pressable key={key} accessibilityRole="radio" accessibilityState={{ checked: on }} onPress={() => { setFilter(key); setLimit(PAGE); setOpen(null); }}
              style={[styles.chip, { borderColor: on ? c.accentFill : c.border, backgroundColor: on ? c.accentFill : 'transparent' }]}>
              <Text style={{ color: on ? c.onAccent : c.text, fontSize: 13, fontWeight: '600' }}>{label}</Text>
            </Pressable>
          );
        })}
      </View>
      {!!note && <Text accessibilityLiveRegion="polite" style={{ color: c.textSecondary, fontSize: 13 }}>{note}</Text>}

      {!shown.length ? (
        <View style={styles.empty}>
          <Text style={{ color: c.textSecondary, fontSize: 14, textAlign: 'center', lineHeight: 20 }}>
            {filter === 'ad' ? 'No ads skipped in the last 30 days.' : 'Nothing here yet. Money messages show up as they arrive from bank SMS and Gmail.'}
          </Text>
        </View>
      ) : (
        <View style={[styles.list, { backgroundColor: c.backgroundElement, borderColor: c.border }]}>
          {shown.slice(0, limit).map((m, i) => {
            const Icon = m.source === 'sms' ? MessageSquare : Mail;
            const isCounted = counted.has(m.itemId);
            const mine = isCounted ? undefined : typedFor.get(m.itemId);
            const status = mine ? `Counted as “${mine.title}”` : m.outcome === 'ad' ? (isCounted ? 'Ad, but counted' : 'Ad, not counted')
              : m.outcome === 'duplicate' ? (isCounted ? 'Counted' : 'Repeat, counted once')
              : isCounted ? 'Counted' : 'Removed';
            const live = (isCounted && m.outcome !== 'ad') || !!mine;
            const isOpen = open === m.id;
            const action = mine ? { label: 'Not the same payment, keep both', run: async () => { setOpen(null); await onSeparate(mine.id); setNote(`${m.merchant} and “${mine.title}” are now two payments.`); } }
              : isCounted ? { label: 'Not a payment, remove it', run: () => remove(m) }
              : m.outcome === 'ad' ? { label: 'This was a payment, add it', run: () => add(m) } : null;
            return (
              <View key={m.id} style={{ borderTopWidth: i ? 1 : 0, borderTopColor: c.border }}>
                <Pressable accessibilityRole="button" accessibilityState={{ expanded: isOpen }}
                  accessibilityLabel={`${m.merchant}, ${inr(m.amount)}, ${m.source === 'sms' ? 'SMS' : 'Gmail'}, ${status}`}
                  onPress={() => { setOpen(isOpen ? null : m.id); setNote(''); }} style={styles.row}>
                  <Icon color={c.textTertiary} size={18} />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={{ color: live ? c.text : c.textSecondary, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>{m.merchant}</Text>
                    <Text style={{ color: c.textTertiary, fontSize: 12 }} numberOfLines={1}>{m.bank ? `${m.bank} · ` : ''}{when(m.at)}</Text>
                  </View>
                  <View style={{ alignItems: 'flex-end', gap: 2 }}>
                    <Text style={{ color: !live ? c.textTertiary : m.type === 'income' ? c.income : c.text, fontSize: 15, fontWeight: '700', fontVariant: ['tabular-nums'] }}>
                      {m.type === 'income' ? '+' : ''}{inr(m.amount)}
                    </Text>
                    <Text style={{ color: m.outcome === 'ad' ? c.warning : c.textTertiary, fontSize: 12 }}>{status}</Text>
                  </View>
                </Pressable>
                {isOpen && (
                  <View style={{ gap: 10, paddingHorizontal: 14, paddingBottom: 14 }}>
                    {m.preview && <Text style={{ color: c.textSecondary, fontSize: 13, lineHeight: 19 }}>{m.preview}</Text>}
                    {action ? (
                      <Pressable accessibilityRole="button" disabled={busy} onPress={() => void action.run()} style={[styles.button, { backgroundColor: c.backgroundMuted }]}>
                        <Text style={{ color: isCounted ? c.expense : c.accent, fontWeight: '700', fontSize: 14 }}>{busy ? 'Saving…' : action.label}</Text>
                      </Pressable>
                    ) : (
                      <Text style={{ color: c.textSecondary, fontSize: 13 }}>
                        {m.outcome === 'duplicate' ? 'The same payment also came from another message, so it was counted once.' : 'You removed this one. It won’t be added again.'}
                      </Text>
                    )}
                  </View>
                )}
              </View>
            );
          })}
        </View>
      )}
      {shown.length > limit && (
        <Pressable accessibilityRole="button" onPress={() => setLimit(limit + PAGE)} hitSlop={8} style={{ alignSelf: 'center' }}>
          <Text style={{ color: c.accent, fontWeight: '700', fontSize: 14 }}>Show more</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  chip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: Radius.pill, borderWidth: 1 },
  list: { borderWidth: 1, borderRadius: Radius.lg, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  button: { paddingHorizontal: 14, paddingVertical: 11, borderRadius: Radius.md, alignItems: 'center' },
  empty: { paddingVertical: 32, paddingHorizontal: 16, alignItems: 'center', gap: 10 },
});
