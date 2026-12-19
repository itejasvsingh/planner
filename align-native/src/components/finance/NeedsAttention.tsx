import { useCallback, useEffect, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { FileLock2, AlertTriangle, CalendarClock, CreditCard } from 'lucide-react-native';
import { Text } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { useTheme } from '@/hooks/use-theme';
import { Radius, Shadow } from '@/constants/theme';
import { gmailStatements, type StatementLists, type StatementGroup } from '@/lib/gmail-connect';
import { upcomingPayments, type CardDue, type DueTone, dueRelative } from '@/lib/upcoming';

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

type AttentionRow = {
  kind: 'payment' | 'statement';
  key: string;
  title: string;
  sub?: string;
  tone?: DueTone;
  amount?: number;
  date?: string;
  onPress: () => void;
};

/**
 * One block shown only when something needs the user's attention: statements
 * waiting for their PDF password, and card payments that are overdue or due
 * within 3 days. Max 3 rows, then "See all" opens the Cards tab. Later dues
 * live only on card rows in the Cards tab — there is no separate "Due soon"
 * list here.
 */
export default function NeedsAttention({
  items,
  cardDues,
  onOpenCards,
  onOpenStatements,
}: {
  items: any[];
  cardDues: CardDue[];
  onOpenCards: () => void;
  onOpenStatements: () => void;
}) {
  const c = useTheme();
  const [lists, setLists] = useState<StatementLists | null>(null);
  const load = useCallback(() => {
    gmailStatements().then(setLists).catch(() => setLists(null));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const rows = useMemo<AttentionRow[]>(() => {
    const allGroups: StatementGroup[] = [...(lists?.accounts ?? []), ...(lists?.cards ?? [])];
    const pending = allGroups.filter((g) => g.locked === true && (!g.hasPassword || g.wrongPassword));

    const now = new Date();
    const upcoming = upcomingPayments(items as any, cardDues, now, 3);
    const payments = upcoming.filter((r) => r.tone === 'overdue' || r.tone === 'soon');

    const rows: AttentionRow[] = [];
    // Overdue payments first
    for (const p of payments.filter((r) => r.tone === 'overdue')) {
      rows.push({
        kind: 'payment',
        key: p.key,
        title: p.title,
        sub: `${dueRelative(p.date)} · ${p.date}`,
        tone: p.tone,
        amount: p.amount,
        date: p.date,
        onPress: onOpenCards,
      });
    }
    // Statements needing a password
    for (const g of pending) {
      rows.push({
        kind: 'statement',
        key: `stmt-${g.bankId}:${g.kind}`,
        title: g.bankName,
        sub: `${g.count} statement${g.count === 1 ? '' : 's'} need a PDF password`,
        tone: 'overdue',
        onPress: onOpenStatements,
      });
    }
    // Due within 3 days
    for (const p of payments.filter((r) => r.tone === 'soon')) {
      rows.push({
        kind: 'payment',
        key: p.key,
        title: p.title,
        sub: `${dueRelative(p.date)} · ${p.date}`,
        tone: p.tone,
        amount: p.amount,
        date: p.date,
        onPress: onOpenCards,
      });
    }
    return rows;
  }, [lists, items, cardDues, onOpenCards, onOpenStatements]);

  const shown = rows.slice(0, 3);
  if (!rows.length) return null;

  const toneColor = (tone: DueTone | undefined) => {
    switch (tone) {
      case 'overdue': return c.expense;
      case 'soon': return c.warning;
      case 'later': return c.accent;
      default: return c.textTertiary;
    }
  };

  return (
    <View style={[styles.box, { backgroundColor: c.backgroundElement, borderColor: c.border, marginTop: 16 }, Shadow.card]}>
      <Text style={[styles.header, { color: c.textTertiary }]}>Needs attention</Text>
      {shown.map((r) => (
        <Pressable
          key={r.key}
          accessibilityRole="button"
          accessibilityLabel={`${r.title}: ${r.sub || ''}`}
          onPress={r.onPress}
          hitSlop={8}
          style={[styles.row, { borderTopColor: c.border }]}
        >
          <View style={[styles.icon, { backgroundColor: toneColor(r.tone) }]}>
            {r.kind === 'statement' ? <FileLock2 color={c.expense} size={16} /> : r.tone === 'overdue' ? <AlertTriangle color={c.expense} size={16} /> : <CalendarClock color={c.warning} size={16} />}
          </View>
          <View style={{ flex: 1 }}>
            <Text style={{ color: c.text, fontWeight: '700', fontSize: 15 }} numberOfLines={1}>{r.title}</Text>
            <Text style={{ color: toneColor(r.tone), fontSize: 12, fontWeight: '600' }}>{r.sub}</Text>
          </View>
          <Text style={{ color: r.amount !== undefined ? toneColor(r.tone) : c.textTertiary, fontSize: 15, fontWeight: '800', fontVariant: ['tabular-nums'] }}>
            {r.amount !== undefined ? inr(r.amount) : ''}
          </Text>
        </Pressable>
      ))}
      {rows.length > 3 && (
        <Pressable accessibilityRole="button" onPress={onOpenCards} hitSlop={6} style={[styles.seeAll, { marginTop: 6 }]}>
          <Text style={{ color: c.accent, fontWeight: '700', fontSize: 13 }}>See all</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderWidth: 1, borderRadius: Radius.lg, padding: 14, gap: 10 },
  header: { fontSize: 12, fontWeight: '700', letterSpacing: 0.6, textTransform: 'uppercase', marginBottom: 2 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8, borderTopWidth: 1 },
  icon: { width: 32, height: 32, borderRadius: Radius.md, alignItems: 'center', justifyContent: 'center' },
  seeAll: { alignSelf: 'center', paddingTop: 4 },
});