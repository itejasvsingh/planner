import { useEffect, useSyncExternalStore } from 'react';
import { getItem, setItem } from '@/lib/storage';

function createTogglePref(key: string, defaultVal: boolean) {
  let value = defaultVal;
  let loaded = false;
  const listeners = new Set<() => void>();

  async function load() {
    if (loaded) return;
    loaded = true;
    try {
      const stored = await getItem(key);
      if (stored === 'on' || stored === 'off') {
        value = stored === 'on';
        listeners.forEach(l => l());
      }
    } catch { /* keep default */ }
  }

  async function set(v: boolean): Promise<void> {
    await load();
    value = v;
    listeners.forEach(l => l());
    await setItem(key, v ? 'on' : 'off');
  }

  function usePref(): boolean {
    useEffect(() => { void load(); }, []);
    return useSyncExternalStore(
      cb => { listeners.add(cb); return () => { listeners.delete(cb); }; },
      () => value,
      () => value,
    );
  }

  return { usePref, set };
}

/** "Details on transactions" (the Transfer / Left out / tag details): off by default, saved on this device. */
const labelsPref = createTogglePref('align_show_labels', false);
export const setShowLabels = labelsPref.set;
export const useShowLabels = labelsPref.usePref;

/** Show the Wallet tab (net worth, cards, bank accounts): on by default. */
const walletPref = createTogglePref('align_show_wallet', true);
export const setShowWallet = walletPref.set;
export const useShowWallet = walletPref.usePref;

/** Show the Invest tab (portfolio & mutual funds): on by default. */
const investPref = createTogglePref('align_show_invest', true);
export const setShowInvest = investPref.set;
export const useShowInvest = investPref.usePref;
