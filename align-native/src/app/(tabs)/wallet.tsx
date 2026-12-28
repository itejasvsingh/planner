import AsyncStorage from '@react-native-async-storage/async-storage';
import { ChevronRight, CreditCard, Landmark, MessagesSquare, MoreHorizontal } from 'lucide-react-native';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Modal, KeyboardAvoidingView, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Colors, Radius, Type } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { usePhone } from '@/lib/phone-context';
import { usePlannerItems } from '@/lib/use-planner-items';
import { refreshCards, useCards } from '@/lib/cards-store';
import { adjustBalances } from '@/lib/account-balances';
import { refreshBalances } from '@/lib/balance-refresh';
import { unreadMessages } from '@/lib/account-data';
import { whenSignedIn } from '@/lib/firebase';
import { editCard } from '@/lib/gmail-connect';
import { gmailStatements, type StatementLists } from '@/lib/gmail-connect';
import { cardStrip, cardTitle } from '@/lib/card-format';
import { useCategoryConfig } from '@/lib/use-category-config';
import { collapseQuickAddOnScroll } from '@/lib/quick-add-state';
import { Pressable } from '@/components/ui/pressable';
import SegmentedControl from '@/components/SegmentedControl';
import { Text } from '@/components/ui/text';
import ScreenHeader from '@/components/ScreenHeader';
import TransactionSheet from '@/components/TransactionSheet';
import NeedsAttention from '@/components/finance/NeedsAttention';
import WalletSummary from '@/components/finance/WalletSummary';
import StatementsCard from '@/components/finance/StatementsCard';
import UnreadMessages from '@/components/finance/UnreadMessages';
import MessageLog from '@/components/finance/MessageLog';
import AccountSheet from '@/components/finance/AccountSheet';
import MissingBalances from '@/components/finance/MissingBalances';
import CardSheet from '@/components/finance/CardSheet';
import type { CardSummary } from '@/lib/gmail-connect';

/**
 * Wallet: net worth, credit cards (dues, overdue), bank accounts with their trend and details, and the bills coming up.
 * Spending and transactions stay on the Money tab.
 */
export default function WalletScreen() {
  const { phone } = usePhone();
  const theme = useTheme();
  const c = theme.isDark ? Colors.dark : Colors.light;
  const router = useRouter();
  const { items, loading, updateItem, deleteItem, separateMatched, refresh } = usePlannerItems(phone);
  const { learnMerchant } = useCategoryConfig();
  const cardData = useCards(phone);
  const [refreshing, setRefreshing] = useState(false);
  if (refreshing && !loading) setRefreshing(false);
  const [editing, setEditing] = useState<any>(null);
  const [tab, setTab] = useState<'cards' | 'accounts' | 'statements'>('cards');

  const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
  const ago = (ms: number) => {
    const mins = Math.round((Date.now() - ms) / 60000);
    if (mins < 2) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    const h = Math.round(mins / 60);
    if (h < 24) return `${h} h ago`;
    return new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  };
  const [menuOpen, setMenuOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [messagesOpen, setMessagesOpen] = useState(false);

  // Remember the last tab on this device (AsyncStorage, wrapped in try/catch)
  useEffect(() => {
    const loadTab = async () => {
      try {
        const saved = await AsyncStorage.getItem('@align_wallet_tab');
        if (saved === 'cards' || saved === 'accounts' || saved === 'statements') setTab(saved);
      } catch { /* ignore storage errors */ }
    };
    loadTab();
  }, []);

  const openTab = (next: 'cards' | 'accounts' | 'statements') => {
    setTab(next);
    try { void AsyncStorage.setItem('@align_wallet_tab', next); } catch { /* ignore storage errors */ }
  };
  const [sheetCard, setSheetCard] = useState<CardSummary | null>(null);
  const [openAccount, setOpenAccount] = useState<string | null>(null);
  const [addingCard, setAddingCard] = useState(false);
  const [cardBusy, setCardBusy] = useState<string | null>(null);
  const [loadTimedOut, setLoadTimedOut] = useState(false);

  const runCard = async (key: string, fn: () => Promise<unknown>) => {
    setCardBusy(key);
    try {
      await fn();
      await refreshCards(phone);
    } catch { /* ignore */ }
    finally { setCardBusy(null); }
  };

  const [stmtLists, setStmtLists] = useState<StatementLists | null>(null);
  const loadStatements = useCallback(() => {
    setLoadTimedOut(false);
    whenSignedIn(() => {
      gmailStatements().then(setStmtLists).catch(() => setStmtLists(null));
    });
  }, []);

  useEffect(() => {
    loadStatements();
  }, [loadStatements]);
  const status = stmtLists == null ? null : 'loaded';
  useEffect(() => {
    if (status !== null) {
      setLoadTimedOut(false);
      return;
    }
    const t = setTimeout(() => setLoadTimedOut(true), 8000);
    return () => clearTimeout(t);
  }, [status]);

  useEffect(() => {
    whenSignedIn(() => {
      unreadMessages().then((items) => setUnreadCount(items.length)).catch(() => setUnreadCount(0));
    });
  }, []);

  const adjusted = useMemo(() => (cardData ? adjustBalances(cardData.accounts || [], cardData.cards || [], items) : null), [cardData, items]);

  // Same as editing in Money: a changed category teaches Align that merchant's category
  const save = async (updates: any) => {
    if (!editing) return;
    const typeChanged = updates.type && updates.type !== editing.type;
    if (updates.category && (updates.category !== editing.category || typeChanged) && (updates.title || editing.title)) {
      void learnMerchant(updates.title || editing.title, updates.category, updates.type || editing.type);
    }
    await updateItem(editing.id, updates);
  };

  return (
    <>
      <ScrollView
        style={{ flex: 1, backgroundColor: c.background }}
        contentContainerStyle={{ paddingBottom: 190 }}
        showsVerticalScrollIndicator={false}
        onScroll={collapseQuickAddOnScroll}
        scrollEventThrottle={16}
        refreshControl={<RefreshControl refreshing={refreshing} tintColor={c.accent} onRefresh={() => { setRefreshing(true); refresh(); }} />}
      >
        <ScreenHeader
          title="Wallet"
          actions={
            <Pressable accessibilityRole="button" accessibilityLabel="Menu" onPress={() => setMenuOpen(true)} hitSlop={8} style={styles.menuButton}>
              <MoreHorizontal color={c.text} size={22} />
            </Pressable>
          }
        />
        <View style={{ paddingHorizontal: 16, width: '100%', maxWidth: 720, alignSelf: 'center' }}>
          {/* Only when a statement needs its PDF password: it needs you, so it comes first */}
          <StatementsCard section="pending" items={items} cards={cardData?.cards || []} onCardsChanged={() => void refreshCards(phone)} />
          <WalletSummary
            cards={(adjusted?.cards || []) as any}
            accounts={(adjusted?.accounts || []) as any}
            onCardPress={() => openTab('cards')}
            onAccountPress={() => openTab('accounts')}
          />
          <NeedsAttention
            items={items}
            cardDues={(adjusted?.cards || []) as any}
            onOpenCards={() => openTab('cards')}
            onOpenStatements={() => openTab('statements')}
          />
          <View style={{ height: 16 }} />
          <SegmentedControl tabs={['Cards', 'Accounts', 'Statements']} activeTab={{ cards: 'Cards', accounts: 'Accounts', statements: 'Statements' }[tab]} onTabChange={(next) => openTab(next.toLowerCase() as 'cards' | 'accounts' | 'statements')} />
          {tab === 'cards' && (
            <View>
              {adjusted?.cards.length === 0 ? (
                <View style={styles.empty}>
                  <Text style={{ color: c.textSecondary, fontSize: 13, textAlign: 'center' }}>No cards yet. Add one to track dues.</Text>
                  <Pressable accessibilityRole="button" accessibilityLabel="Add a card" onPress={() => setAddingCard(true)} hitSlop={6} style={[styles.outlineButton, { borderColor: c.accentFill, backgroundColor: c.accentFill }]}>
                    <Text style={{ color: c.onAccent, fontWeight: '700', fontSize: 14 }}>Add a card</Text>
                  </Pressable>
                </View>
              ) : (
                <View style={[styles.group, { backgroundColor: c.backgroundElement, borderColor: c.border }]}>{adjusted?.cards.map((card, i) => {
                  const strip = cardStrip(card);
                  const isPaid = card.status === 'paid';
                  const tone = strip
                    ? strip.tone === 'overdue'
                      ? c.expense
                      : strip.tone === 'due'
                        ? c.warning
                        : c.accent
                    : c.textSecondary;
                  const buttonText = isPaid ? 'Remind me' : 'Mark paid';
                  const action = isPaid ? { remind: true } : { paid: true };
                  return (
                    <View key={card.key} style={[styles.tabRow, { borderTopWidth: i ? 1 : 0, borderTopColor: c.border }]}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`${cardTitle(card)}: ${strip ? strip.text : ''}`}
                        onPress={() => setSheetCard(card)}
                        hitSlop={8}
                        style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 }}
                      >
                        <View style={[styles.icon, { backgroundColor: strip ? (strip.tone === 'overdue' ? c.expenseSoft : strip.tone === 'due' ? c.warningSoft : c.accentSoft) : c.backgroundMuted }]}>
                          <CreditCard color={tone} size={16} />
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text style={[styles.tabRowTitle, { color: c.text }]}>{cardTitle(card)}</Text>
                          {strip && <Text style={[styles.tabRowSub, { color: tone, fontWeight: '700' }]}>{strip.text}</Text>}
                        </View>
                      </Pressable>
                      <Pressable accessibilityRole="button" accessibilityLabel={`${buttonText} ${cardTitle(card)}`} onPress={() => void runCard(card.key, () => editCard(card.key, action))} hitSlop={6} style={[styles.rowButton, { backgroundColor: isPaid ? c.backgroundMuted : c.accentFill }]}>
                        <Text style={{ color: isPaid ? c.textSecondary : c.onAccent, fontWeight: '700', fontSize: 12 }}>{cardBusy === card.key ? 'Saving…' : buttonText}</Text>
                      </Pressable>
                    </View>
                  )
                })}</View>
              )}
              {!!adjusted?.cards.length && (
                <Pressable accessibilityRole="button" accessibilityLabel="Add a card" onPress={() => setAddingCard(true)} hitSlop={8} style={{ alignSelf: 'center', paddingVertical: 14 }}>
                  <Text style={{ color: c.accent, fontWeight: '700', fontSize: 14 }}>Add a card</Text>
                </Pressable>
              )}
            </View>
          )}
          {tab === 'accounts' && (
            <View>
              {adjusted?.accounts.length === 0 ? (
                <View style={styles.empty}>
                  <Text style={{ color: c.textSecondary, fontSize: 13, textAlign: 'center' }}>No bank accounts yet. They appear when a bank message or email shows your balance.</Text>
                </View>
              ) : (
                <View style={[styles.group, { backgroundColor: c.backgroundElement, borderColor: c.border }]}>{adjusted?.accounts.map((a, i) => (
                  <Pressable key={a.id} accessibilityRole="button" accessibilityLabel={`${a.bankName} ${a.last4 || ''} balance ${inr(a.balance)}`} onPress={() => setOpenAccount(a.id)} style={[styles.tabRow, { gap: 10, borderTopWidth: i ? 1 : 0, borderTopColor: c.border }]}>
                    <View style={[styles.icon, { backgroundColor: c.accentSoft }]}><Landmark color={c.accent} size={16} /></View>
                    <View style={styles.tabRowInner}>
                      <Text style={[styles.tabRowTitle, { color: c.text }]} numberOfLines={1}>{a.bankName}{a.last4 ? ` ••${a.last4}` : ''}</Text>
                      <Text style={[styles.tabRowSub, { color: c.textTertiary }]}>{a.excluded ? 'Not in your total' : a.at ? `Updated ${ago(a.at)}` : ''}</Text>
                    </View>
                    <Text style={{ color: a.excluded ? c.textTertiary : c.text, fontSize: 16, fontWeight: '700', fontVariant: ['tabular-nums'] }}>{inr(a.balance)}</Text>
                    <ChevronRight color={c.textTertiary} size={16} />
                  </Pressable>
                ))}</View>
              )}
              {cardData && <MissingBalances phone={phone} items={items} known={cardData.accounts.map(a => a.last4)} />}
            </View>
          )}
          {tab === 'statements' && (
            stmtLists == null ? (
              <View style={styles.empty}>
                <Text style={{ color: c.textSecondary, fontSize: 13, textAlign: 'center' }}>
                  {loadTimedOut ? 'Taking longer than usual to load statements.' : 'Loading statements…'}
                </Text>
                {loadTimedOut && (
                  <Pressable accessibilityRole="button" accessibilityLabel="Retry loading statements" onPress={loadStatements} hitSlop={6} style={[styles.outlineButton, { borderColor: c.accentFill }]}>
                    <Text style={{ color: c.accentFill, fontWeight: '700', fontSize: 14 }}>Retry</Text>
                  </Pressable>
                )}
              </View>
            ) : (
              stmtLists.read && stmtLists.read.length > 0 ? (
                <StatementsCard section="list" items={items} cards={cardData?.cards || []} checks={(cardData?.checks || []) as any} onCardsChanged={() => void refreshCards(phone)} />
              ) : (
                <View style={styles.empty}>
                  <Text style={{ color: c.textSecondary, fontSize: 13, textAlign: 'center' }}>No statements yet. Align reads the ones your banks email to your connected Gmail.</Text>
                  <Pressable accessibilityRole="button" accessibilityLabel="Statement settings" onPress={() => router.push('/settings/gmail')} hitSlop={6} style={[styles.outlineButton, { borderColor: c.accentFill }]}>
                    <Text style={{ color: c.accentFill, fontWeight: '700', fontSize: 14 }}>Statement settings</Text>
                  </Pressable>
                </View>
              )
            )
          )}
          <Pressable accessibilityRole="button" accessibilityLabel="Open the SMS and Gmail log" onPress={() => setMessagesOpen(true)} style={[styles.logRow, { backgroundColor: c.backgroundElement, borderColor: c.border }]}>
            <MessagesSquare color={c.accent} size={20} />
            <View style={{ flex: 1 }}>
              <Text style={[styles.tabRowTitle, { color: c.text }]}>SMS & Gmail log</Text>
              <Text style={[styles.tabRowSub, { color: unreadCount > 0 ? c.warning : c.textTertiary }]}>
                {unreadCount > 0 ? `${unreadCount} couldn’t be read` : 'What was counted, and ads that were skipped'}
              </Text>
            </View>
            <ChevronRight color={c.textTertiary} size={18} />
          </Pressable>
        </View>
      </ScrollView>

      {menuOpen && (
        <Pressable accessibilityRole="button" onPress={() => setMenuOpen(false)} hitSlop={8} style={styles.menuBackdrop}>
          <View style={[styles.menuPanel, { backgroundColor: c.backgroundElement, borderColor: c.border }]}>
            <Pressable accessibilityRole="menuitem" onPress={() => { setMenuOpen(false); setRefreshing(true); void refreshBalances(phone).then(() => { setRefreshing(false); void refreshCards(phone); }).catch(() => { setRefreshing(false); }); }} hitSlop={6} style={styles.menuItem}>
              <Text style={{ color: c.text, fontWeight: '600', fontSize: 15 }}>Refresh balances</Text>
            </Pressable>
            <Pressable accessibilityRole="menuitem" onPress={() => { setMenuOpen(false); router.push('/settings/gmail'); }} hitSlop={6} style={styles.menuItem}>
              <Text style={{ color: c.text, fontWeight: '600', fontSize: 15 }}>Gmail, banks & statement passwords</Text>
            </Pressable>
            <Pressable accessibilityRole="menuitem" accessibilityLabel={`SMS and Gmail log${unreadCount > 0 ? `, ${unreadCount} couldn’t be read` : ''}`} onPress={() => { setMenuOpen(false); setMessagesOpen(true); }} hitSlop={6} style={styles.menuItem}>
              <Text style={{ color: c.text, fontWeight: '600', fontSize: 15 }}>SMS & Gmail log</Text>
              {unreadCount > 0 && <Text style={{ color: c.accent, fontWeight: '800', fontSize: 12 }}>{unreadCount}</Text>}
            </Pressable>
          </View>
        </Pressable>
      )}

      <Modal visible={messagesOpen} onRequestClose={() => setMessagesOpen(false)}>
        <KeyboardAvoidingView behavior="padding" style={{ flex: 1, backgroundColor: c.background }}>
          <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 56, paddingBottom: 40, maxWidth: 720, alignSelf: 'center', width: '100%' }}>
            <Pressable accessibilityRole="button" accessibilityLabel="Close the log" onPress={() => setMessagesOpen(false)} hitSlop={6} style={{ alignSelf: 'flex-start', marginBottom: 12 }}>
              <Text style={{ color: c.accent, fontWeight: '700', fontSize: 15 }}>Close</Text>
            </Pressable>
            <Text style={[Type.title, { color: c.text }]}>SMS & Gmail log</Text>
            <Text style={{ color: c.textSecondary, fontSize: 14, lineHeight: 20, marginTop: 4 }}>What Align read in the last 30 days. Tap one to correct it.</Text>
            <UnreadMessages />
            <MessageLog items={items} onRemove={deleteItem} onSeparate={separateMatched} />
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>

      <TransactionSheet visible={editing !== null} item={editing} onClose={() => setEditing(null)} onSave={save} onDelete={deleteItem} onSeparate={separateMatched} />
      <AccountSheet
        phone={phone}
        account={adjusted?.accounts.find(a => a.id === openAccount) || null}
        items={items}
        onClose={() => setOpenAccount(null)}
        onEditTransaction={t => { setOpenAccount(null); setEditing(t); }}
      />
      <CardSheet
        phone={phone}
        visible={addingCard || sheetCard !== null}
        card={sheetCard}
        onClose={() => { setSheetCard(null); setAddingCard(false); }}
        onEditTransaction={t => { setSheetCard(null); setEditing(t); }}
        onSaved={async () => {
          setSheetCard(null);
          setAddingCard(false);
          await refreshCards(phone);
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  menuButton: { padding: 6 },
  menuBackdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.35)',
    zIndex: 20,
  },
  menuPanel: {
    position: 'absolute',
    top: 60,
    right: 12,
    width: 230,
    borderRadius: Radius.lg,
    paddingVertical: 6,
    zIndex: 21,
    elevation: 8,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.25,
    shadowRadius: 8,
  },
  menuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  tabRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  logRow: { flexDirection: 'row', alignItems: 'center', gap: 12, borderWidth: 1, borderRadius: Radius.lg, padding: 14, marginTop: 24 },
  group: { borderWidth: 1, borderRadius: Radius.lg, overflow: 'hidden', marginTop: 8 },
  tabRowInner: { flex: 1 },
  tabRowTitle: { fontSize: 15, fontWeight: '700' },
  tabRowSub: { fontSize: 12, marginTop: 2 },
  icon: { width: 34, height: 34, borderRadius: Radius.sm, alignItems: 'center', justifyContent: 'center' },
  rowButton: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: Radius.md, minWidth: 70, alignItems: 'center' },
  outlineButton: { borderWidth: 1, borderRadius: Radius.md, paddingHorizontal: 12, paddingVertical: 8, minWidth: 110, alignItems: 'center' },
  empty: { padding: 28, alignItems: 'center', gap: 10 },
});
