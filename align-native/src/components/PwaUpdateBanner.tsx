import { useEffect, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { RefreshCw } from 'lucide-react-native';
import { Text } from '@/components/ui/text';
import { Pressable } from '@/components/ui/pressable';
import { useTheme } from '@/hooks/use-theme';
import { Radius } from '@/constants/theme';

/**
 * Web/PWA only: watches the service worker for a newly installed bundle and shows a one-tap
 * reload pill so users don't have to force-close the PWA to see updates.
 */
export default function PwaUpdateBanner() {
  const c = useTheme();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
    let active = true;
    const hadController = !!navigator.serviceWorker.controller;

    const onController = () => {
      if (active && hadController) setReady(true);
    };
    navigator.serviceWorker.addEventListener('controllerchange', onController);

    navigator.serviceWorker.getRegistration().then((reg) => {
      if (!reg || !active) return;
      if (reg.waiting && hadController) setReady(true);
      reg.addEventListener('updatefound', () => {
        const sw = reg.installing;
        if (!sw) return;
        sw.addEventListener('statechange', () => {
          if (sw.state === 'installed' && navigator.serviceWorker.controller && active) {
            setReady(true);
          }
        });
      });
    }).catch(() => {});

    return () => {
      active = false;
      navigator.serviceWorker.removeEventListener('controllerchange', onController);
    };
  }, []);

  if (!ready || Platform.OS !== 'web') return null;

  return (
    <View style={styles.wrap} pointerEvents="box-none">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Update available, tap to reload"
        onPress={() => window.location.reload()}
        style={[styles.pill, { backgroundColor: c.accentFill }]}
      >
        <RefreshCw color={c.onAccent} size={14} strokeWidth={2.5} />
        <Text style={{ color: c.onAccent, fontSize: 13, fontWeight: '700' }}>Update ready · Tap to reload</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', top: 12, left: 0, right: 0, alignItems: 'center', zIndex: 999 },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, paddingVertical: 8, borderRadius: Radius.pill, shadowColor: '#000', shadowOpacity: 0.2, shadowRadius: 8, shadowOffset: { width: 0, height: 2 } },
});
