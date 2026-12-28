import NotificationsManager from '@/components/NotificationsManager';
import TaskRollover from '@/components/TaskRollover';
import SuspiciousWatcher from '@/components/SuspiciousWatcher';
import BuyWatcher from '@/components/BuyWatcher';
import MatchWatcher from '@/components/MatchWatcher';
import StatementWatcher from '@/components/StatementWatcher';
import SyncPrompt from '@/components/SyncPrompt';
import QuickAddBar from '@/components/QuickAddBar';
import { Colors, TabBarHeight, tabBarBottomPadding } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { BlurView } from 'expo-blur';
import { Tabs } from 'expo-router';
import { expandQuickAdd } from '@/lib/quick-add-state';
import { flushPendingSms } from '@/lib/sms-import';
import { startGmailAutoSync } from '@/lib/gmail-connect';
import { useShowInvest, useShowWallet } from '@/lib/display-prefs';
import { Calendar, CreditCard, ListTodo, TrendingUp, Wallet } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { Platform, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

function useWebSafeAreaBottom(): number {
  const [sab, setSab] = useState(0);
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;bottom:0;height:env(safe-area-inset-bottom,0px);pointer-events:none;visibility:hidden;';
    document.body.appendChild(el);
    const h = el.getBoundingClientRect().height;
    document.body.removeChild(el);
    setSab(h);
  }, []);
  return sab;
}

export default function TabsLayout() {
  // Android APK: resend bank SMS the background listener couldn't upload while offline
  useEffect(() => { flushPendingSms(); }, []);
  // Connected Gmail: check for new bank emails when the app is opened
  useEffect(() => startGmailAutoSync(), []);
  const { isDark } = useTheme();
  const c = isDark ? Colors.dark : Colors.light;
  const showWallet = useShowWallet();
  const showInvest = useShowInvest();
  const insets = useSafeAreaInsets();
  const webSab = useWebSafeAreaBottom();
  // On web, react-native-safe-area-context often returns bottom=0;
  // measure the real CSS env(safe-area-inset-bottom) instead
  const bottomInset = Platform.OS === 'web' ? Math.max(insets.bottom, webSab) : insets.bottom;
  const tabPad = tabBarBottomPadding(bottomInset);
  
  const TabIcon = ({ Icon, focused }: any) => (
    <View style={{ alignItems: 'center', justifyContent: 'center', height: 32 }}>
      <View style={{ paddingHorizontal: 14, paddingVertical: 4, borderRadius: 999, backgroundColor: focused ? c.accentSoft : 'transparent' }}>
        <Icon color={focused ? c.accent : c.textTertiary} size={21} strokeWidth={focused ? 2.4 : 2} />
      </View>
    </View>
  );

  return (
    <>
      <Tabs
        screenListeners={{ tabPress: () => expandQuickAdd() }}
        screenOptions={{
          headerShown: false,
          tabBarShowLabel: true,
          tabBarLabelPosition: 'below-icon',
          tabBarLabelStyle: {
            fontSize: 11,
            marginTop: 2,
            lineHeight: 13,
          },
          // Android's blur lets the list show through the labels, so the bar is solid there
          tabBarBackground: Platform.OS === 'android' ? undefined : () => (
            <BlurView tint={isDark ? 'dark' : 'light'} intensity={90} style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }} />
          ),
          tabBarStyle: {
            backgroundColor: Platform.OS === 'android' ? c.backgroundElement : 'transparent',
            elevation: 0,
            borderTopWidth: 1,
            borderTopColor: c.border,
            position: 'absolute' as const,
            bottom: 0,
            left: 0,
            right: 0,
            height: TabBarHeight + tabPad,
            paddingBottom: tabPad,
            paddingTop: 0,
            marginBottom: 0,
          },
          tabBarItemStyle: {
            height: 60,
            paddingTop: 4,
            paddingBottom: 2,
            justifyContent: 'center' as const,
            alignItems: 'center' as const,
          },
          tabBarActiveTintColor: c.accent,
          tabBarInactiveTintColor: c.textTertiary,
        }}>
        <Tabs.Screen name="index" options={{ 
          title: 'Agenda', 
          tabBarLabel: 'Agenda', 
          tabBarLabelStyle: { fontWeight: '600' },
          tabBarIcon: ({ focused }) => <TabIcon Icon={ListTodo} focused={focused} /> 
        }} />
        <Tabs.Screen name="calendar" options={{ 
          title: 'Calendar', 
          tabBarLabel: 'Calendar', 
          tabBarLabelStyle: { fontWeight: '600' },
          tabBarIcon: ({ focused }) => <TabIcon Icon={Calendar} focused={focused} /> 
        }} />
        <Tabs.Screen name="finance" options={{ 
          title: 'Money', 
          tabBarLabel: 'Money', 
          tabBarLabelStyle: { fontWeight: '600' },
          tabBarIcon: ({ focused }) => <TabIcon Icon={Wallet} focused={focused} /> 
        }} />
        <Tabs.Screen name="wallet" options={{ 
          href: showWallet ? undefined : null,
          title: 'Wallet', 
          tabBarLabel: 'Wallet', 
          tabBarLabelStyle: { fontWeight: '600' },
          tabBarIcon: ({ focused }) => <TabIcon Icon={CreditCard} focused={focused} /> 
        }} />
        <Tabs.Screen name="invest" options={{ 
          href: showInvest ? undefined : null,
          title: 'Invest', 
          tabBarLabel: 'Invest', 
          tabBarLabelStyle: { fontWeight: '600' },
          tabBarIcon: ({ focused }) => <TabIcon Icon={TrendingUp} focused={focused} /> 
        }} />
      </Tabs>
      <QuickAddBar />
      <NotificationsManager />
      <TaskRollover />
      <SuspiciousWatcher />
      <BuyWatcher />
      <MatchWatcher />
      <StatementWatcher />
      <SyncPrompt />
      {/* Lists scroll under the clock otherwise */}
      {Platform.OS !== 'web' && <View pointerEvents="none" style={{ position: 'absolute', top: 0, left: 0, right: 0, height: insets.top, backgroundColor: c.background }} />}
    </>
  );
}
