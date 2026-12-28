import { useTheme } from '@/hooks/use-theme';
import { auth } from '@/lib/firebase';
import { Sparkles, X } from 'lucide-react-native';
import { useEffect, useRef, useState } from 'react';
import { expandQuickAdd, markUndone, pinLater, showAdded, useAddedNotice, useQuickAddCollapsed } from '@/lib/quick-add-state';
import { ActivityIndicator, KeyboardAvoidingView, LayoutAnimation, Platform, StyleSheet, View } from 'react-native';
import { Text, TextInput } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { usePathname } from 'expo-router';
import { useAndroidKeyboardHeight } from '@/lib/use-keyboard-height';
import { usePhone } from '@/lib/phone-context';
import { injectParsedItemsLocally, usePlannerItems } from '@/lib/use-planner-items';
import { parseInstant, parseOffline, type ExpenseDraft } from '@/lib/quick-parse';
import { merchantKey } from '@/lib/merchant-key';
import { looksLikeBuy, parseBuyText } from '@/lib/buy';
import { forDay, todayKey } from '@/lib/dates';
import { useCategoryConfig } from '@/lib/use-category-config';
import { autoPlace, placeAfterSaving } from '@/lib/auto-place';

// Always use the explicitly configured API URL (fails fast if missing)
const API_BASE = Platform.OS === 'web' ? '' : process.env.EXPO_PUBLIC_API_URL;

export default function QuickAddBar() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { phone } = usePhone();
  const { items, addItem, updateItem, deleteItem, separateMatched } = usePlannerItems(phone);
  const { merchantRule } = useCategoryConfig();
  const added = useAddedNotice();
  const [feedback, setFeedback] = useState('');
  const [hasError, setHasError] = useState(false);
  const [text, setText] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<TextInput>(null);
  const scrolledAway = useQuickAddCollapsed();
  // Shrink to a round button while the list scrolls, unless the bar is in use
  // Wallet and Invest are for reading: only the button there, until it's tapped
  const quiet = /^\/(?:wallet|invest)/.test(usePathname());
  const [opened, setOpened] = useState(false);
  const collapsed = (scrolledAway || quiet) && !opened && !focused && !text.trim() && !isProcessing && !feedback && !added;
  const keyboard = useAndroidKeyboardHeight();
  useEffect(() => {
    if (Platform.OS !== 'web') LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
  }, [collapsed]);

  // The "Added … Undo" line goes away by itself
  useEffect(() => {
    if (!added) return;
    const timer = setTimeout(() => showAdded(null), 8000);
    return () => clearTimeout(timer);
  }, [added]);
  const undo = () => {
    for (const id of added?.ids || []) {
      markUndone(id);
      // Already joined to the bank's record: that one is a real payment, so it's listed again
      if (items.find(i => i.id === id)?.bankMatch) void separateMatched(id, true);
      else void deleteItem(id);
      // A "Buy later" item this expense had ticked off is open again
      for (const b of items) if (b.type === 'buy' && b.boughtTx === id) void updateItem(b.id, { done: false, boughtTx: null }, { quiet: true });
    }
    showAdded(null);
  };

  /** The category of a name you've used before: your own rule first, then the last expense called that. */
  const usedBefore = (title: string) => {
    const key = merchantKey(title);
    if (!key) return null;
    return merchantRule(title)?.category || items.find(i => i.type === 'expense' && i.category && merchantKey(i.title) === key)?.category || null;
  };

  const submitToAI = async (textToProcess: string) => {
    if (!textToProcess.trim() || isProcessing) return;
    setFeedback('');
    setHasError(false);
    showAdded(null);
    // "buy batteries" / "remember to buy milk": goes on the Buy later list, no need to ask the server
    if (looksLikeBuy(textToProcess)) {
      const { title, price } = parseBuyText(textToProcess);
      await addItem({ type: 'buy', title, price, done: false, createdDate: todayKey() } as any);
      setFeedback(`Added “${title}” to Buy later${price ? ` (₹${price.toLocaleString('en-IN')})` : ''}.`);
      setText('');
      return;
    }
    // Where you are, for pinning an expense: asked now, added once the phone answers, so saving never waits for it
    const here = autoPlace();
    const saveExpense = async (draft: ExpenseDraft) => {
      // A payee you've sorted before keeps its category (and stays a transfer if it's your family or your own account)
      const rule = merchantRule(draft.title);
      const type = rule?.transfer ? 'transfer' : 'expense';
      const category = rule?.category || draft.category;
      const id = await addItem({ ...draft, type, category, tags: [category] } as any);
      if (id && type === 'expense' && draft.date === todayKey()) void pinLater([id], placeAfterSaving(here), updateItem);
      return id;
    };
    // "chai 20", "lunch 250 yesterday": read on the phone and saved at once, without the AI
    const plain = parseInstant(textToProcess, todayKey(), usedBefore);
    if (plain) {
      setText('');
      const ids: string[] = [];
      for (const draft of plain) { const id = await saveExpense(draft); if (id) ids.push(id); }
      showAdded({ ids, text: `Added ${plain.map(d => `${d.title} ₹${d.amount.toLocaleString('en-IN')}`).join(', ')}${forDay(plain[0].date)}` });
      return;
    }
    // Without the server (offline, or no API URL in this build) save a simple version on the device instead.
    const saveOffline = async (reason: string) => {
      const draft = parseOffline(textToProcess, todayKey());
      const id = draft.type === 'expense' ? await saveExpense(draft) : await addItem(draft);
      showAdded({ ids: id ? [id] : [], text: `${reason} Saved “${draft.title}” as ${draft.type === 'expense' ? `an expense of ₹${draft.amount.toLocaleString('en-IN')}` : 'a task for today'}; edit it if needed.` });
      setText('');
    };
    if (Platform.OS !== 'web' && !API_BASE) {
      await saveOffline('Smart quick-add isn\'t set up in this build.');
      return;
    }

    setIsProcessing(true);
    
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };

      const user = auth.currentUser;
      if (user) {
        try {
          const token = await user.getIdToken();
          headers['Authorization'] = `Bearer ${token}`;
        } catch (tokenErr) {
          console.warn('Could not get Firebase token, sending without token:', tokenErr);
        }
      }

      const res = await fetch(`${API_BASE}/api/parse`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          text: textToProcess.trim(),
          phone: phone || undefined,
        }),
      });
      
      if (res.status === 429) {
        throw new Error('Rate limit reached (30 requests/hour). Please try again later.');
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Server responded with status ${res.status}`);
      }
      
      const result = await res.json();
      if (!result.success || !Array.isArray(result.items)) throw new Error('The item was not saved. Please try again.');

      // Immediately inject parsed items into local state and cache so they render instantly
      await injectParsedItemsLocally(phone, result.items);
      const spends = result.items.filter((it: any) => it?.type === 'expense' && it.id && (it.date || todayKey()) === todayKey()).map((it: any) => it.id);
      if (spends.length) void pinLater(spends, placeAfterSaving(here), updateItem);

      const [first] = result.items;
      const what = result.items.length > 1 ? `${result.items.length} items` : `“${first.title}”${first.amount ? ` (₹${Number(first.amount).toLocaleString('en-IN')})` : ''}`;
      showAdded({ ids: result.items.map((it: any) => it.id).filter(Boolean), text: result.ai === false ? `The AI didn’t answer, so ${what} was added as typed. Check it and edit if needed.` : `Added ${what}` });
      setText('');
    } catch (err: any) {
      // fetch rejects with a TypeError on offline, CORS, DNS, or aborted requests.
      if (err instanceof TypeError || /network|failed to fetch|load failed/i.test(String(err?.message))) {
        const detail = err?.message ? ` (${err.message})` : '';
        await saveOffline(`Couldn't reach the server${detail}, so the AI couldn't read this.`);
        return;
      }
      console.error(err);
      setHasError(true);
      setFeedback(err.message || 'Could not connect. Your text is here to retry.');
    } finally {
      setIsProcessing(false);
    }
  };

  // Position cleanly 2px above the 60px bottom tab bar (taking into account safe area on iOS/web)
  const [webSab, setWebSab] = useState(0);
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;bottom:0;height:env(safe-area-inset-bottom,0px);pointer-events:none;visibility:hidden;';
    document.body.appendChild(el);
    setWebSab(el.getBoundingClientRect().height);
    document.body.removeChild(el);
  }, []);
  const bottomInset = Platform.OS === 'web' ? Math.max(insets.bottom, webSab) : insets.bottom;
  // Sit 8px above the tab bar (see (tabs)/_layout.tsx)
  const quickAddBottom = TabBarHeight + tabBarBottomPadding(bottomInset) + 8;


  return (
    <KeyboardAvoidingView 
      behavior={Platform.OS === 'ios' ? 'padding' : undefined} 
      keyboardVerticalOffset={Platform.OS === 'ios' ? 50 : 0} 
      style={[styles.keyboardView, { bottom: keyboard ? keyboard + insets.bottom + 8 : quickAddBottom }]}
    >
      {!!feedback && <View style={[styles.feedback, { backgroundColor: theme.backgroundElement, borderColor: theme.border }]}><Text accessibilityLiveRegion="polite" style={{ color: hasError ? theme.red : theme.blue, flex: 1, fontSize: 13, lineHeight: 19 }}>{feedback}</Text><Pressable accessibilityRole="button" accessibilityLabel="Dismiss message" onPress={() => setFeedback('')}><X size={16} color={theme.textSecondary} /></Pressable></View>}
      {!!added && !feedback && (
        <View style={[styles.feedback, { backgroundColor: theme.backgroundElement, borderColor: theme.border, borderWidth: 1, width: '100%', paddingVertical: 6 }]}>
          <Text accessibilityLiveRegion="polite" style={{ color: theme.text, flex: 1, fontSize: 14, lineHeight: 19, fontWeight: '600' }}>{added.text}</Text>
          {(added.ids.length > 0 || added.action) && (
            <Pressable accessibilityRole="button" accessibilityLabel={added.action?.label || 'Undo'} onPress={added.action ? () => { added.action!.run(); showAdded(null); } : undo} style={{ minHeight: 44, minWidth: 56, alignItems: 'center', justifyContent: 'center' }}>
              <Text style={{ color: theme.accent, fontWeight: '700', fontSize: 14 }}>{added.action?.label || 'Undo'}</Text>
            </Pressable>
          )}
        </View>
      )}
      {collapsed ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Quick add"
          onPress={() => {
            setOpened(true);
            expandQuickAdd();
            setTimeout(() => inputRef.current?.focus(), 60);
          }}
          style={[styles.collapsedBtn, { backgroundColor: theme.accentFill }]}
        >
          <Sparkles color={theme.onAccent} size={22} />
        </Pressable>
      ) : (
      <View style={[styles.container, { backgroundColor: theme.backgroundElement, borderColor: theme.border, paddingLeft: 12 }]}>

        <TextInput
          ref={inputRef}
          onFocus={() => setFocused(true)}
          onBlur={() => { setFocused(false); setOpened(false); }}
          accessibilityLabel="AI quick add"
          maxLength={500}
          style={[styles.input, { color: theme.text }]}
          placeholder={isProcessing ? 'Reading that…' : 'Try “chai 20”, or a task…'}
          placeholderTextColor={theme.textSecondary}
          value={text}
          onChangeText={setText}
          onSubmitEditing={() => submitToAI(text)}
          editable={!isProcessing}
          returnKeyType="send"
        />

        <View style={styles.rightActions}>
          <Pressable accessibilityRole="button" accessibilityLabel="Add with AI"
            onPress={() => submitToAI(text)}
            disabled={!text.trim() || isProcessing}
            style={[styles.submitBtn, { backgroundColor: text.trim() || isProcessing ? theme.accentFill : theme.backgroundMuted }]}
          >
            {isProcessing ? (
              <ActivityIndicator color={theme.onAccent} size="small" />
            ) : (
              <Sparkles color={text.trim() ? theme.onAccent : theme.textSecondary} size={18} />
            )}
          </Pressable>
        </View>
      </View>
      )}
    </KeyboardAvoidingView>
  );
}

import { Radius, Shadow, TabBarHeight, tabBarBottomPadding } from '@/constants/theme';
const styles = StyleSheet.create({
  feedback: { padding: 12, borderRadius: Radius.md, marginBottom: 8, flexDirection: 'row', alignItems: 'center', gap: 10 },
  keyboardView: {
    position: 'absolute',
    bottom: 60,
    width: '92%',
    maxWidth: 820,
    alignSelf: 'center',
    zIndex: 1000,
    alignItems: 'flex-end',
  },
  collapsedBtn: {
    width: 54,
    height: 54,
    borderRadius: 27,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadow.raised,
  },
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: Radius.pill,
    borderWidth: 1,
    ...Shadow.raised,
    width: '100%',
  },
  input: {
    flex: 1,
    fontSize: 16,
    paddingHorizontal: 8,
    minHeight: 36,
  },
  rightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  submitBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fab: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadow.raised,
  }
});

