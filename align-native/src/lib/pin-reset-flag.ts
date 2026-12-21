import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'pendingPinReset';
const MODE_KEY = 'pendingPinResetMode';

export type ResetVerifyMode = 'whatsapp' | 'email';

let memPending = false;
let memMode: ResetVerifyMode | null = null;
let loaded = false;

export async function loadPendingPinReset(): Promise<boolean> {
  if (loaded) return memPending;
  try {
    const [val, mode] = await Promise.all([
      AsyncStorage.getItem(KEY),
      AsyncStorage.getItem(MODE_KEY),
    ]);
    memPending = val === 'true';
    memMode = mode === 'email' || mode === 'whatsapp' ? mode : null;
  } catch {
    memPending = false;
    memMode = null;
  }
  loaded = true;
  return memPending;
}

export function isPendingPinResetSync(): boolean {
  return memPending;
}

export function getPendingPinResetModeSync(): ResetVerifyMode | null {
  return memMode;
}

export async function setPendingPinReset(
  pending: boolean,
  mode: ResetVerifyMode | null = null,
): Promise<void> {
  memPending = pending;
  memMode = pending ? mode : null;
  loaded = true;
  try {
    if (pending) {
      await AsyncStorage.setItem(KEY, 'true');
      if (mode) await AsyncStorage.setItem(MODE_KEY, mode);
      else await AsyncStorage.removeItem(MODE_KEY);
    } else {
      await AsyncStorage.multiRemove([KEY, MODE_KEY]);
    }
  } catch {
    // keep in-memory state
  }
}