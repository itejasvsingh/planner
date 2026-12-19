import { useEffect, useMemo, useState } from 'react';
import { Modal, KeyboardAvoidingView, Platform, RefreshControl, ScrollView, StyleSheet, View } from 'react-native';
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
import { useCategoryConfig } from '@/lib/use-category-config';
import { collapseQuickAddOnScroll } from '@/lib/quick-add-state';
import { Pressable } from '@/components/ui/pressable';
import { Text } from '@/components/ui/text';
import ScreenHeader from '@/components/ScreenHeader';
import TransactionSheet from '@/components/TransactionSheet';
import CardsAccounts from '@/components/finance/CardsAccounts';
import NeedsAttention from '@/components/finance/NeedsAttention';
import WalletSummary from '@/components/finance/WalletSummary';
import StatementsCard from '@/components/finance/StatementsCard';
import UnreadMessages from '@/components/finance/UnreadMessages';

/**
 * Wallet: net worth, credit cards (dues, overdue), bank accounts with their trend and details, and the bills coming up.
 * Spending and transactions stay on the Money tab.
 */
export default function WalletScreen() {
  const { phone } = usePhone();
  const theme = useTheme();
  const c = theme.isDark ? Colors.dark : Colors.light;
  const router = useRouter();
  const { items, loading, updateItem, deleteItem, refresh } = usePlannerItems(phone);
  const { learnMerchant } = useCategoryConfig();
  const cardData = useCards(phone);
  const [refreshing, setRefreshing] = useState(false);
  if (refreshing && !loading) setRefreshing(false);
  const [editing, setEditing] = useState<any>(null);
  const [tab, setTab] = useState<'cards' | 'accounts' | 'statements'>('cards');
  const [menuOpen, setMenuOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [messagesOpen, setMessagesOpen] = useState(false);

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
        contentContainerStyle={{ paddingBottom: 150 }}
        showsVerticalScrollIndicator={false}
        onScroll={collapseQuickAddOnScroll}
        scrollEventThrottle={16}
        refreshControl={<RefreshControl refreshing={refreshing} tintColor={c.accent} onRefresh={() => { setRefreshing(true); refresh(); }} />}
      >
        <ScreenHeader
          title="Wallet"
          subtitle="Net worth, cards and bank accounts"
          actions={
            <Pressable accessibilityRole="button" accessibilityLabel="Menu" onPress={() => setMenuOpen(true)} hitSlop={8} style={styles.menuButton}>
              <Text style={{ color: c.accent, fontWeight: '700', fontSize: 20 }}>…</Text>
            </Pressable>
          }
        />
        <View style={{ paddingHorizontal: 16, width: '100%', maxWidth: 720, alignSelf: 'center' }}>
          {/* Only when a statement needs its PDF password: it needs you, so it comes first */}
          <StatementsCard section="pending" items={items} cards={cardData?.cards || []} onCardsChanged={() => void refreshCards(phone)} />
          <WalletSummary
            cards={(adjusted?.cards || []) as any}
            accounts={(adjusted?.accounts || []) as any}
            onCardPress={() => setTab('cards')}
            onAccountPress={() => setTab('accounts')}
          />
          <NeedsAttention
            items={items}
            cardDues={(adjusted?.cards || []) as any}
            onOpenCards={() => setTab('cards')}
            onOpenStatements={() => setTab('statements')}
          />
          <View style={{ height: 16 }} />
          <CardsAccounts phone={phone} items={items} onOpenSettings={() => router.push('/settings/gmail')} onEditTransaction={setEditing} />
          <StatementsCard section="list" items={items} cards={cardData?.cards || []} checks={(cardData?.checks || []) as any} onCardsChanged={() => void refreshCards(phone)} />
          <UnreadMessages />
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
            <Pressable accessibilityRole="menuitem" accessibilityLabel={`Messages${unreadCount > 0 ? ', ' + unreadCount + ' unread' : ''}`} onPress={() => { setMenuOpen(false); setMessagesOpen(true); }} hitSlop={6} style={styles.menuItem}>
              <Text style={{ color: c.text, fontWeight: '600', fontSize: 15 }}>Messages</Text>
              {unreadCount > 0 && <Text style={{ color: c.accent, fontWeight: '800', fontSize: 12 }}>{unreadCount}</Text>}
            </Pressable>
          </View>
        </Pressable>
      )}

      <Modal visible={messagesOpen} onRequestClose={() => setMessagesOpen(false)}>
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1, backgroundColor: c.background }}>
          <View style={{ paddingHorizontal: 16, paddingTop: 56, paddingBottom: 40, maxWidth: 720, alignSelf: 'center', width: '100%' }}>
            <Pressable accessibilityRole="button" accessibilityLabel="Close messages" onPress={() => setMessagesOpen(false)} hitSlop={6} style={{ alignSelf: 'flex-start', marginBottom: 12 }}>
              <Text style={{ color: c.accent, fontWeight: '700', fontSize: 15 }}>Close</Text>
            </Pressable>
            <Text style={[Type.title, { color: c.text }]}>Messages</Text>
            <UnreadMessages />
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <TransactionSheet visible={editing !== null} item={editing} onClose={() => setEditing(null)} onSave={save} onDelete={deleteItem} />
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
});
